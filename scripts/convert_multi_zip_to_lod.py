"""
Convert multi-part MapSpace Wavefront OBJ ZIP archives (e.g. 9 parts = 36 tiles, 20 km²)
into a single unified 6x6 spatial-chunked 2-tier LOD glTF Binary (.glb) package:

  - overview.glb: 36 named nodes (cell_c_r) containing resampled Terrain (8x8/tile),
    voxel-decimated Cầu_Rồng (2.0m), and major buildings (>= 24m or named landmarks)
    with 256x256 WebP aerial textures.
  - chunks/cell_c_r.glb: 36 HD chunks containing resampled Terrain (24x24/tile),
    detailed Cầu_Rồng (0.45m voxel), and 100% of buildings (including Building_obp-*)
    with shared 1024x1024 WebP aerial textures.
  - manifest.json: georeference origin + spatial bounds for all 36 cells.
"""

from __future__ import annotations

import argparse
import glob
import io
import json
import math
import re
import struct
import zipfile
from collections import defaultdict
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np
from PIL import Image


def parse_origin_from_info(txt: str) -> Tuple[float, float]:
    m = re.search(r"vĩ độ\s+([0-9.\-]+),\s*kinh độ\s+([0-9.\-]+)", txt)
    if m:
        return float(m.group(1)), float(m.group(2))
    return 16.058021, 108.226705


def parse_mtl_text(mtl_txt: str) -> Dict[str, dict]:
    materials: Dict[str, dict] = {}
    current: str | None = None
    for raw in mtl_txt.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 1)
        key = parts[0]
        val = parts[1].strip() if len(parts) > 1 else ""
        if key == "newmtl":
            current = val
            materials[current] = {"kd": [0.8, 0.8, 0.8], "map_kd": None}
        elif current is not None:
            if key == "Kd":
                materials[current]["kd"] = [float(x) for x in val.split()[:3]]
            elif key == "map_Kd":
                materials[current]["map_kd"] = val
    return materials


def parse_obj_from_bytes(raw_bytes: bytes):
    """
    Fast OBJ parser from zip stream bytes: returns verts (Nx3 float32),
    uvs (Mx2 float32), and objects list of {name, tris: [(mtl, v0,v1,v2, vt0,vt1,vt2)]}.
    """
    verts: List[Tuple[float, float, float]] = []
    uvs: List[Tuple[float, float]] = []
    objects: List[dict] = []
    cur_obj = {"name": "default", "tris": []}
    cur_mtl = "default"

    text = raw_bytes.decode("utf-8", errors="ignore")
    for raw in text.splitlines():
        if not raw:
            continue
        c = raw[0]
        if c == "v":
            if raw.startswith("v "):
                p = raw.split()
                verts.append((float(p[1]), float(p[2]), float(p[3])))
            elif raw.startswith("vt "):
                p = raw.split()
                uvs.append((float(p[1]), float(p[2])))
        elif c == "o" and raw.startswith("o "):
            if cur_obj["tris"]:
                objects.append(cur_obj)
            cur_obj = {"name": raw[2:].strip(), "tris": []}
        elif c == "u" and raw.startswith("usemtl "):
            cur_mtl = raw[7:].strip()
        elif c == "f" and raw.startswith("f "):
            tokens = raw.split()[1:]
            if len(tokens) < 3:
                continue
            fv = []
            fvt = []
            n_v = len(verts)
            n_vt = len(uvs)
            for tok in tokens:
                comps = tok.split("/")
                vi = int(comps[0])
                vi = vi - 1 if vi > 0 else n_v + vi
                vti = -1
                if len(comps) > 1 and comps[1]:
                    vti_raw = int(comps[1])
                    vti = vti_raw - 1 if vti_raw > 0 else n_vt + vti_raw
                fv.append(vi)
                fvt.append(vti)
            for k in range(1, len(fv) - 1):
                cur_obj["tris"].append((cur_mtl, fv[0], fv[k], fv[k + 1], fvt[0], fvt[k], fvt[k + 1]))

    if cur_obj["tris"]:
        objects.append(cur_obj)

    verts_np = np.array(verts, dtype=np.float32)
    uvs_np = np.array(uvs, dtype=np.float32) if uvs else np.zeros((0, 2), dtype=np.float32)
    return verts_np, uvs_np, objects


def save_webp_from_bytes(img_bytes: bytes, out_path: Path, max_size: int, quality: int):
    if out_path.exists():
        return
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(io.BytesIO(img_bytes)) as im:
        im = im.convert("RGB")
        if max(im.size) > max_size:
            im.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)
        im.save(out_path, format="WEBP", quality=quality, method=4)


def compute_triangle_normals(p0: np.ndarray, p1: np.ndarray, p2: np.ndarray) -> np.ndarray:
    n = np.cross(p1 - p0, p2 - p0)
    lens = np.linalg.norm(n, axis=1, keepdims=True)
    lens = np.where(lens < 1e-12, 1.0, lens)
    n = n / lens
    bad = np.linalg.norm(n, axis=1) < 0.5
    if np.any(bad):
        n[bad] = np.array([0.0, 1.0, 0.0], dtype=np.float32)
    return n.astype(np.float32)


def resample_terrain_tile(
    verts_np: np.ndarray,
    uvs_np: np.ndarray,
    tris: List[tuple],
    grid_n: int,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
    """
    Resample a dense MapSpace Terrain tile (41,472 tris) onto a clean (N+1)x(N+1)
    indexed quad-triangulated grid with smooth vertex normals.
    """
    if not tris:
        return None
    v_arr = np.array([[t[1], t[2], t[3]] for t in tris], dtype=np.int32).ravel()
    vt_arr = np.array([[t[4], t[5], t[6]] for t in tris], dtype=np.int32).ravel()

    pts = verts_np[v_arr]
    xmin, zmin = float(pts[:, 0].min()), float(pts[:, 2].min())
    xmax, zmax = float(pts[:, 0].max()), float(pts[:, 2].max())
    dx = max(1e-3, xmax - xmin)
    dz = max(1e-3, zmax - zmin)

    if len(uvs_np) > 0:
        valid = vt_arr >= 0
        uv_pts = np.zeros((len(vt_arr), 2), dtype=np.float32)
        uv_pts[valid] = uvs_np[vt_arr[valid]]
        uv_pts[:, 1] = 1.0 - uv_pts[:, 1]
    else:
        uv_pts = np.zeros((len(vt_arr), 2), dtype=np.float32)

    ix = np.clip(np.rint(((pts[:, 0] - xmin) / dx) * grid_n).astype(np.int32), 0, grid_n)
    iz = np.clip(np.rint(((pts[:, 2] - zmin) / dz) * grid_n).astype(np.int32), 0, grid_n)

    size = grid_n + 1
    y_sum = np.zeros((size, size), dtype=np.float64)
    u_sum = np.zeros((size, size), dtype=np.float64)
    v_sum = np.zeros((size, size), dtype=np.float64)
    cnt = np.zeros((size, size), dtype=np.int32)

    np.add.at(y_sum, (iz, ix), pts[:, 1])
    np.add.at(u_sum, (iz, ix), uv_pts[:, 0])
    np.add.at(v_sum, (iz, ix), uv_pts[:, 1])
    np.add.at(cnt, (iz, ix), 1)

    has = cnt > 0
    y_grid = np.where(has, y_sum / np.maximum(cnt, 1), 0.0)
    u_grid = np.where(has, u_sum / np.maximum(cnt, 1), 0.0)
    v_grid = np.where(has, v_sum / np.maximum(cnt, 1), 0.0)

    # Fill any empty cells cleanly from neighbors
    for _ in range(4):
        if np.all(has):
            break
        missing = np.argwhere(~has)
        for rz, cx in missing:
            vals_y = []
            vals_u = []
            vals_v = []
            for dz_o, dx_o in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                nz, nx = rz + dz_o, cx + dx_o
                if 0 <= nz < size and 0 <= nx < size and has[nz, nx]:
                    vals_y.append(y_grid[nz, nx])
                    vals_u.append(u_grid[nz, nx])
                    vals_v.append(v_grid[nz, nx])
            if vals_y:
                y_grid[rz, cx] = sum(vals_y) / len(vals_y)
                u_grid[rz, cx] = sum(vals_u) / len(vals_u)
                v_grid[rz, cx] = sum(vals_v) / len(vals_v)
                has[rz, cx] = True

    xs = np.linspace(xmin, xmax, size, dtype=np.float32)
    zs = np.linspace(zmin, zmax, size, dtype=np.float32)
    gx, gz = np.meshgrid(xs, zs)

    pos_out = np.stack([gx, y_grid.astype(np.float32), gz], axis=-1).reshape(-1, 3).astype(np.float32)
    uv_out = np.stack([u_grid.astype(np.float32), v_grid.astype(np.float32)], axis=-1).reshape(-1, 2).astype(np.float32)

    indices = []
    for rz in range(grid_n):
        row0 = rz * size
        row1 = (rz + 1) * size
        for cx in range(grid_n):
            a = row0 + cx
            b = row0 + cx + 1
            c = row1 + cx
            d = row1 + cx + 1
            indices.extend([a, c, b, b, c, d])
    idx_out = np.array(indices, dtype=np.uint16)

    # Compute smooth vertex normals
    tri_i = idx_out.reshape(-1, 3)
    fn = compute_triangle_normals(pos_out[tri_i[:, 0]], pos_out[tri_i[:, 1]], pos_out[tri_i[:, 2]])
    v_norm = np.zeros_like(pos_out, dtype=np.float32)
    for k in range(3):
        np.add.at(v_norm, tri_i[:, k], fn)
    lens = np.linalg.norm(v_norm, axis=1, keepdims=True)
    lens = np.where(lens < 1e-12, 1.0, lens)
    norm_out = (v_norm / lens).astype(np.float32)

    return pos_out, norm_out, uv_out, idx_out


def decimate_mesh_voxel(
    verts_np: np.ndarray,
    tris: List[tuple],
    voxel_size: float,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
    """
    Voxel vertex-clustering decimation for high-poly landmark meshes like Cầu_Rồng.
    Returns flat-shaded indexed buffers (pos, norm, uv, idx).
    """
    if not tris:
        return None
    tri_v = np.array([[t[1], t[2], t[3]] for t in tris], dtype=np.int32)
    used_v, inv_tri = np.unique(tri_v.ravel(), return_inverse=True)
    pts = verts_np[used_v]

    q = np.floor(pts / voxel_size).astype(np.int64)
    dtype_q = np.dtype((np.void, q.dtype.itemsize * 3))
    q_view = np.ascontiguousarray(q).view(dtype_q).ravel()
    _, first_idx, cluster_inv = np.unique(q_view, return_index=True, return_inverse=True)

    n_clusters = len(first_idx)
    c_sum = np.zeros((n_clusters, 3), dtype=np.float64)
    c_cnt = np.zeros(n_clusters, dtype=np.int32)
    np.add.at(c_sum, cluster_inv, pts)
    np.add.at(c_cnt, cluster_inv, 1)
    cluster_pos = (c_sum / c_cnt[:, None]).astype(np.float32)

    remapped_tris = cluster_inv[inv_tri].reshape(-1, 3)
    valid = (
        (remapped_tris[:, 0] != remapped_tris[:, 1])
        & (remapped_tris[:, 1] != remapped_tris[:, 2])
        & (remapped_tris[:, 0] != remapped_tris[:, 2])
    )
    remapped_tris = remapped_tris[valid]
    if len(remapped_tris) == 0:
        return None

    # Deduplicate identical vertex triangles
    sorted_t = np.sort(remapped_tris, axis=1)
    dtype_t = np.dtype((np.void, sorted_t.dtype.itemsize * 3))
    _, uniq_t_idx = np.unique(np.ascontiguousarray(sorted_t).view(dtype_t).ravel(), return_index=True)
    remapped_tris = remapped_tris[uniq_t_idx]

    p0 = cluster_pos[remapped_tris[:, 0]]
    p1 = cluster_pos[remapped_tris[:, 1]]
    p2 = cluster_pos[remapped_tris[:, 2]]
    fn = compute_triangle_normals(p0, p1, p2)

    flat_v = remapped_tris.ravel()
    pos_exp = cluster_pos[flat_v]
    norm_exp = np.repeat(fn, 3, axis=0)
    q_norm = np.round(norm_exp * 80.0).astype(np.int32)
    keys = np.column_stack([flat_v, q_norm])
    dtype_k = np.dtype((np.void, keys.dtype.itemsize * keys.shape[1]))
    _, uniq_k, inv_k = np.unique(np.ascontiguousarray(keys).view(dtype_k).ravel(), return_index=True, return_inverse=True)

    pos_out = pos_exp[uniq_k].astype(np.float32)
    norm_out = norm_exp[uniq_k].astype(np.float32)
    uv_out = np.zeros((len(pos_out), 2), dtype=np.float32)
    idx_out = inv_k.astype(np.uint32 if len(pos_out) > 65535 else np.uint16)
    return pos_out, norm_out, uv_out, idx_out


def build_flat_buffers(
    pos_list: List[np.ndarray],
    uv_list: List[np.ndarray],
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
    """
    Merge arrays of unindexed triangle vertices (each shape (3*K, 3)) with sharp flat normals
    and vertex deduplication by quantized (pos, uv, normal).
    """
    if not pos_list:
        return None
    pos_exp = np.concatenate(pos_list, axis=0).astype(np.float32)
    uv_exp = np.concatenate(uv_list, axis=0).astype(np.float32)
    if len(pos_exp) == 0:
        return None

    tri_p = pos_exp.reshape(-1, 3, 3)
    fn = compute_triangle_normals(tri_p[:, 0], tri_p[:, 1], tri_p[:, 2])
    norm_exp = np.repeat(fn, 3, axis=0)

    q_pos = np.round(pos_exp * 100.0).astype(np.int64)
    q_uv = np.round(uv_exp * 4096.0).astype(np.int64)
    q_norm = np.round(norm_exp * 100.0).astype(np.int64)
    keys = np.column_stack([q_pos, q_uv, q_norm])
    dtype_k = np.dtype((np.void, keys.dtype.itemsize * keys.shape[1]))
    _, uniq_idx, inv_idx = np.unique(
        np.ascontiguousarray(keys).view(dtype_k).ravel(),
        return_index=True,
        return_inverse=True,
    )

    pos_out = pos_exp[uniq_idx].astype(np.float32)
    norm_out = norm_exp[uniq_idx].astype(np.float32)
    uv_out = uv_exp[uniq_idx].astype(np.float32)
    idx_out = inv_idx.astype(np.uint32 if len(pos_out) > 65535 else np.uint16)
    return pos_out, norm_out, uv_out, idx_out


def merge_primitive_buffers(
    buf_a: Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray],
    buf_b: Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray],
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    pos_a, norm_a, uv_a, idx_a = buf_a
    pos_b, norm_b, uv_b, idx_b = buf_b
    pos_out = np.concatenate([pos_a, pos_b], axis=0)
    norm_out = np.concatenate([norm_a, norm_b], axis=0)
    uv_out = np.concatenate([uv_a, uv_b], axis=0)
    idx_b_shifted = idx_b.astype(np.uint32) + len(pos_a)
    combined_idx = np.concatenate([idx_a.astype(np.uint32), idx_b_shifted], axis=0)
    idx_out = combined_idx.astype(np.uint32 if len(pos_out) > 65535 else np.uint16)
    return pos_out, norm_out, uv_out, idx_out


def export_glb(
    out_path: Path,
    nodes_primitives: List[Tuple[str, Dict[str, tuple]]],
    canon_materials: Dict[str, dict],
    tex_uri_prefix: str,
):
    bin_chunks: List[bytes] = []
    bin_offset = 0

    def append_bin(data: bytes) -> Tuple[int, int]:
        nonlocal bin_offset
        pad = (4 - (len(data) % 4)) % 4
        padded = data + (b"\x00" * pad)
        start = bin_offset
        bin_chunks.append(padded)
        bin_offset += len(padded)
        return start, len(data)

    buffer_views = []
    accessors = []
    images = []
    textures = []
    gltf_materials = []
    meshes = []
    nodes = []

    used_mtls = []
    seen = set()
    for _, mat_map in nodes_primitives:
        for m_name in mat_map:
            if m_name not in seen:
                seen.add(m_name)
                used_mtls.append(m_name)

    mtl_idx_map: Dict[str, int] = {}
    tex_idx_map: Dict[str, int] = {}

    for m_name in used_mtls:
        info = canon_materials[m_name]
        pbr: dict = {"metallicFactor": 0.05, "roughnessFactor": 0.85}
        if info["tex_stem"]:
            stem = info["tex_stem"]
            if stem not in tex_idx_map:
                img_idx = len(images)
                images.append({
                    "uri": f"{tex_uri_prefix}/{stem}.webp",
                    "mimeType": "image/webp",
                    "name": stem,
                })
                tex_idx = len(textures)
                textures.append({"sampler": 0, "source": img_idx})
                tex_idx_map[stem] = tex_idx
            pbr["baseColorTexture"] = {"index": tex_idx_map[stem]}
            pbr["baseColorFactor"] = [1.0, 1.0, 1.0, 1.0]
        else:
            kd = info["kd"]
            pbr["baseColorFactor"] = [float(kd[0]), float(kd[1]), float(kd[2]), 1.0]

        mtl_idx_map[m_name] = len(gltf_materials)
        gltf_materials.append({
            "name": m_name,
            "pbrMetallicRoughness": pbr,
            "doubleSided": True,
        })

    for node_name, mat_map in nodes_primitives:
        primitives = []
        for m_name, (pos, norm, uv, idx) in mat_map.items():
            p_off, p_len = append_bin(pos.tobytes())
            p_bv = len(buffer_views)
            buffer_views.append({"buffer": 0, "byteOffset": p_off, "byteLength": p_len, "target": 34962})
            p_acc = len(accessors)
            accessors.append({
                "bufferView": p_bv,
                "componentType": 5126,
                "count": int(len(pos)),
                "type": "VEC3",
                "min": [float(x) for x in pos.min(axis=0)],
                "max": [float(x) for x in pos.max(axis=0)],
            })

            n_off, n_len = append_bin(norm.tobytes())
            n_bv = len(buffer_views)
            buffer_views.append({"buffer": 0, "byteOffset": n_off, "byteLength": n_len, "target": 34962})
            n_acc = len(accessors)
            accessors.append({
                "bufferView": n_bv,
                "componentType": 5126,
                "count": int(len(norm)),
                "type": "VEC3",
            })

            u_off, u_len = append_bin(uv.tobytes())
            u_bv = len(buffer_views)
            buffer_views.append({"buffer": 0, "byteOffset": u_off, "byteLength": u_len, "target": 34962})
            u_acc = len(accessors)
            accessors.append({
                "bufferView": u_bv,
                "componentType": 5126,
                "count": int(len(uv)),
                "type": "VEC2",
            })

            i_off, i_len = append_bin(idx.tobytes())
            i_bv = len(buffer_views)
            buffer_views.append({"buffer": 0, "byteOffset": i_off, "byteLength": i_len, "target": 34963})
            i_acc = len(accessors)
            accessors.append({
                "bufferView": i_bv,
                "componentType": 5125 if idx.dtype == np.uint32 else 5123,
                "count": int(len(idx)),
                "type": "SCALAR",
            })

            primitives.append({
                "attributes": {"POSITION": p_acc, "NORMAL": n_acc, "TEXCOORD_0": u_acc},
                "indices": i_acc,
                "material": mtl_idx_map[m_name],
                "mode": 4,
            })

        mesh_idx = len(meshes)
        meshes.append({"name": node_name, "primitives": primitives})
        nodes.append({"name": node_name, "mesh": mesh_idx})

    gltf: dict = {
        "asset": {"version": "2.0", "generator": "utm-khoi4-36tile-lod-converter"},
        "scene": 0,
        "scenes": [{"nodes": list(range(len(nodes)))}],
        "nodes": nodes,
        "meshes": meshes,
        "materials": gltf_materials,
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": bin_offset}],
    }
    if textures:
        gltf["samplers"] = [{
            "magFilter": 9729,
            "minFilter": 9987,
            "wrapS": 33071,
            "wrapT": 33071,
        }]
        gltf["images"] = images
        gltf["textures"] = textures

    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    json_pad = (4 - (len(json_bytes) % 4)) % 4
    json_chunk = json_bytes + (b" " * json_pad)
    bin_body = b"".join(bin_chunks)

    total_len = 12 + 8 + len(json_chunk) + 8 + len(bin_body)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total_len))
        f.write(struct.pack("<II", len(json_chunk), 0x4E4F534A))
        f.write(json_chunk)
        f.write(struct.pack("<II", len(bin_body), 0x004E4942))
        f.write(bin_body)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--zip-glob", required=True)
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--overview-min-height", type=float, default=24.0)
    parser.add_argument("--overview-tex-size", type=int, default=256)
    parser.add_argument("--chunk-tex-size", type=int, default=1024)
    args = parser.parse_args()

    zip_paths = sorted(glob.glob(args.zip_glob))
    if not zip_paths:
        raise FileNotFoundError(f"No zip files matched: {args.zip_glob}")

    out_dir = Path(args.out_dir)
    tex_low_dir = out_dir / "textures_low"
    tex_high_dir = out_dir / "textures_high"
    chunks_dir = out_dir / "chunks"

    for d in (tex_low_dir, tex_high_dir, chunks_dir):
        d.mkdir(parents=True, exist_ok=True)
    for old_f in chunks_dir.glob("*.glb"):
        old_f.unlink()
    for old_f in tex_low_dir.glob("*.webp"):
        old_f.unlink()
    for old_f in tex_high_dir.glob("*.webp"):
        old_f.unlink()

    # 6x6 spatial grid covering [-2236, 2236] x [-2236, 2236]
    grid_min = -2236.0
    grid_step = 4472.0 / 6.0

    def get_cell(cx: float, cz: float) -> Tuple[int, int]:
        col = max(0, min(5, int((cx - grid_min) / grid_step)))
        row = max(0, min(5, int((cz - grid_min) / grid_step)))
        return col, row

    canon_materials: Dict[str, dict] = {}
    # Per-cell pre-built buffers (Terrain & Cầu_Rồng) + raw flat building arrays
    cell_prebuilt_over: Dict[Tuple[int, int], Dict[str, tuple]] = defaultdict(dict)
    cell_prebuilt_hd: Dict[Tuple[int, int], Dict[str, tuple]] = defaultdict(dict)
    cell_bld_over_pos: Dict[Tuple[int, int], Dict[str, List[np.ndarray]]] = defaultdict(lambda: defaultdict(list))
    cell_bld_over_uv: Dict[Tuple[int, int], Dict[str, List[np.ndarray]]] = defaultdict(lambda: defaultdict(list))
    cell_bld_hd_pos: Dict[Tuple[int, int], Dict[str, List[np.ndarray]]] = defaultdict(lambda: defaultdict(list))
    cell_bld_hd_uv: Dict[Tuple[int, int], Dict[str, List[np.ndarray]]] = defaultdict(lambda: defaultdict(list))

    cell_building_counts: Dict[Tuple[int, int], int] = defaultdict(int)
    cell_bounds: Dict[Tuple[int, int], List[float]] = {}

    def expand_bounds(cell: Tuple[int, int], pts: np.ndarray):
        bmin = pts.min(axis=0)
        bmax = pts.max(axis=0)
        if cell not in cell_bounds:
            cell_bounds[cell] = [
                float(bmin[0]), float(bmin[1]), float(bmin[2]),
                float(bmax[0]), float(bmax[1]), float(bmax[2]),
            ]
        else:
            b = cell_bounds[cell]
            b[0] = min(b[0], float(bmin[0])); b[1] = min(b[1], float(bmin[1])); b[2] = min(b[2], float(bmin[2]))
            b[3] = max(b[3], float(bmax[0])); b[4] = max(b[4], float(bmax[1])); b[5] = max(b[5], float(bmax[2]))

    origin_lat, origin_lon = 16.058021, 108.226705

    for idx_z, zp in enumerate(zip_paths, 1):
        print(f"[{idx_z}/{len(zip_paths)}] Processing {Path(zp).name}...")
        with zipfile.ZipFile(zp) as z:
            names = z.namelist()
            if idx_z == 1 and "THONG_TIN.txt" in names:
                origin_lat, origin_lon = parse_origin_from_info(
                    z.read("THONG_TIN.txt").decode("utf-8", errors="ignore")
                )

            mtl_name = [n for n in names if n.endswith(".mtl")][0]
            obj_name = [n for n in names if n.endswith(".obj")][0]
            local_mtls = parse_mtl_text(z.read(mtl_name).decode("utf-8", errors="ignore"))

            # Map local mtl -> canonical mtl and export WebP textures once
            local_to_canon: Dict[str, str] = {}
            for m_name, m_info in local_mtls.items():
                if m_info["map_kd"]:
                    stem = Path(m_info["map_kd"]).stem
                    canon = stem
                    if canon not in canon_materials:
                        tex_bytes = z.read(m_info["map_kd"])
                        save_webp_from_bytes(tex_bytes, tex_low_dir / f"{stem}.webp", args.overview_tex_size, 72)
                        save_webp_from_bytes(tex_bytes, tex_high_dir / f"{stem}.webp", args.chunk_tex_size, 80)
                        canon_materials[canon] = {"tex_stem": stem, "kd": [1.0, 1.0, 1.0]}
                elif "PaletteMaterial" in m_name:
                    canon = "landmark_cau_rong"
                    if canon not in canon_materials:
                        canon_materials[canon] = {"tex_stem": None, "kd": m_info["kd"]}
                else:
                    r, g, b = [int(round(c * 255)) for c in m_info["kd"]]
                    canon = f"wall_{r}_{g}_{b}"
                    if canon not in canon_materials:
                        canon_materials[canon] = {"tex_stem": None, "kd": m_info["kd"]}
                local_to_canon[m_name] = canon

            verts_np, uvs_np, objects = parse_obj_from_bytes(z.read(obj_name))

            for obj in objects:
                name = obj["name"]
                tris = obj["tris"]

                if name.startswith("Terrain"):
                    by_mtl: Dict[str, list] = defaultdict(list)
                    for t in tris:
                        by_mtl[local_to_canon.get(t[0], "wall_200_200_200")].append(t)
                    for canon, m_tris in by_mtl.items():
                        v_idx = np.array([[t[1], t[2], t[3]] for t in m_tris], dtype=np.int32).ravel()
                        pts = verts_np[v_idx]
                        cx = float((pts[:, 0].min() + pts[:, 0].max()) * 0.5)
                        cz = float((pts[:, 2].min() + pts[:, 2].max()) * 0.5)
                        cell = get_cell(cx, cz)
                        expand_bounds(cell, pts)

                        ov_buf = resample_terrain_tile(verts_np, uvs_np, m_tris, 8)
                        hd_buf = resample_terrain_tile(verts_np, uvs_np, m_tris, 24)
                        if ov_buf:
                            cell_prebuilt_over[cell][canon] = (
                                merge_primitive_buffers(cell_prebuilt_over[cell][canon], ov_buf)
                                if canon in cell_prebuilt_over[cell]
                                else ov_buf
                            )
                        if hd_buf:
                            cell_prebuilt_hd[cell][canon] = (
                                merge_primitive_buffers(cell_prebuilt_hd[cell][canon], hd_buf)
                                if canon in cell_prebuilt_hd[cell]
                                else hd_buf
                            )
                    continue

                if name == "Cầu_Rồng":
                    canon = "landmark_cau_rong"
                    if canon not in canon_materials:
                        canon_materials[canon] = {"tex_stem": None, "kd": [0.85, 0.65, 0.25]}
                    v_idx = np.array([[t[1], t[2], t[3]] for t in tris], dtype=np.int32).ravel()
                    pts = verts_np[v_idx]
                    cx = float((pts[:, 0].min() + pts[:, 0].max()) * 0.5)
                    cz = float((pts[:, 2].min() + pts[:, 2].max()) * 0.5)
                    cell = get_cell(cx, cz)
                    cell_building_counts[cell] += 1
                    expand_bounds(cell, pts)

                    ov_buf = decimate_mesh_voxel(verts_np, tris, 2.0)
                    hd_buf = decimate_mesh_voxel(verts_np, tris, 0.45)
                    if ov_buf:
                        cell_prebuilt_over[cell][canon] = ov_buf
                    if hd_buf:
                        cell_prebuilt_hd[cell][canon] = hd_buf
                    continue

                if name.startswith("Building_obp-"):
                    # Batched Open Buildings tile -> assign triangles by centroid to HD chunks only
                    by_cell_mtl: Dict[Tuple[int, int], Dict[str, list]] = defaultdict(lambda: defaultdict(list))
                    for t in tris:
                        pts_t = verts_np[[t[1], t[2], t[3]]]
                        cx = float(pts_t[:, 0].mean())
                        cz = float(pts_t[:, 2].mean())
                        cell = get_cell(cx, cz)
                        canon = local_to_canon.get(t[0], "wall_200_200_200")
                        by_cell_mtl[cell][canon].append(t)
                    for cell, m_dict in by_cell_mtl.items():
                        for canon, m_tris in m_dict.items():
                            v_i = np.array([[t[1], t[2], t[3]] for t in m_tris], dtype=np.int32).ravel()
                            vt_i = np.array([[t[4], t[5], t[6]] for t in m_tris], dtype=np.int32).ravel()
                            p_arr = verts_np[v_i]
                            u_arr = np.zeros((len(vt_i), 2), dtype=np.float32)
                            if len(uvs_np) > 0:
                                val = vt_i >= 0
                                u_arr[val] = uvs_np[vt_i[val]]
                                u_arr[:, 1] = 1.0 - u_arr[:, 1]
                            cell_bld_hd_pos[cell][canon].append(p_arr)
                            cell_bld_hd_uv[cell][canon].append(u_arr)
                            expand_bounds(cell, p_arr)
                    continue

                # Individual building or named landmark
                v_uniq = list({idx for t in tris for idx in (t[1], t[2], t[3])})
                pts_obj = verts_np[v_uniq]
                cx = float((pts_obj[:, 0].min() + pts_obj[:, 0].max()) * 0.5)
                cz = float((pts_obj[:, 2].min() + pts_obj[:, 2].max()) * 0.5)
                height = float(pts_obj[:, 1].max() - pts_obj[:, 1].min())
                cell = get_cell(cx, cz)
                cell_building_counts[cell] += 1
                expand_bounds(cell, pts_obj)

                is_named_landmark = not name.startswith("Building_")
                include_overview = height >= args.overview_min_height or is_named_landmark

                by_mtl: Dict[str, list] = defaultdict(list)
                for t in tris:
                    canon = local_to_canon.get(t[0], "wall_200_200_200")
                    by_mtl[canon].append(t)

                for canon, m_tris in by_mtl.items():
                    v_i = np.array([[t[1], t[2], t[3]] for t in m_tris], dtype=np.int32).ravel()
                    vt_i = np.array([[t[4], t[5], t[6]] for t in m_tris], dtype=np.int32).ravel()
                    p_arr = verts_np[v_i]
                    u_arr = np.zeros((len(vt_i), 2), dtype=np.float32)
                    if len(uvs_np) > 0:
                        val = vt_i >= 0
                        u_arr[val] = uvs_np[vt_i[val]]
                        u_arr[:, 1] = 1.0 - u_arr[:, 1]
                    cell_bld_hd_pos[cell][canon].append(p_arr)
                    cell_bld_hd_uv[cell][canon].append(u_arr)
                    if include_overview:
                        cell_bld_over_pos[cell][canon].append(p_arr)
                        cell_bld_over_uv[cell][canon].append(u_arr)

    all_cells = sorted(cell_bounds.keys())
    print(f"Building overview.glb across {len(all_cells)} cells...")

    # 1. Export overview.glb
    overview_nodes: List[Tuple[str, Dict[str, tuple]]] = []
    overview_tri_total = 0
    for cell in all_cells:
        node_name = f"cell_{cell[0]}_{cell[1]}"
        mat_map: Dict[str, tuple] = dict(cell_prebuilt_over[cell])
        for canon, p_list in cell_bld_over_pos[cell].items():
            built = build_flat_buffers(p_list, cell_bld_over_uv[cell][canon])
            if built:
                mat_map[canon] = (
                    merge_primitive_buffers(mat_map[canon], built)
                    if canon in mat_map
                    else built
                )
        if mat_map:
            for buf in mat_map.values():
                overview_tri_total += len(buf[3]) // 3
            overview_nodes.append((node_name, mat_map))

    overview_path = out_dir / "overview.glb"
    export_glb(overview_path, overview_nodes, canon_materials, "textures_low")
    print(f"Wrote {overview_path} ({overview_path.stat().st_size / 1024:.1f} KB, {overview_tri_total} tris)")

    # 2. Export 36 HD chunks
    manifest_cells = []
    for cell in all_cells:
        cell_id = f"cell_{cell[0]}_{cell[1]}"
        mat_map: Dict[str, tuple] = dict(cell_prebuilt_hd[cell])
        for canon, p_list in cell_bld_hd_pos[cell].items():
            built = build_flat_buffers(p_list, cell_bld_hd_uv[cell][canon])
            if built:
                mat_map[canon] = (
                    merge_primitive_buffers(mat_map[canon], built)
                    if canon in mat_map
                    else built
                )

        tri_count = sum(len(buf[3]) // 3 for buf in mat_map.values())
        chunk_rel = f"chunks/{cell_id}.glb"
        chunk_path = out_dir / chunk_rel
        export_glb(chunk_path, [(cell_id, mat_map)], canon_materials, "../textures_high")

        b = cell_bounds[cell]
        center_local = [
            round((b[0] + b[3]) * 0.5, 2),
            round((b[1] + b[4]) * 0.5, 2),
            round((b[2] + b[5]) * 0.5, 2),
        ]
        manifest_cells.append({
            "id": cell_id,
            "col": cell[0],
            "row": cell[1],
            "file": chunk_rel,
            "sizeBytes": chunk_path.stat().st_size,
            "triangles": tri_count,
            "buildings": cell_building_counts[cell],
            "centerLocal": center_local,
            "boundsMin": [round(x, 2) for x in b[:3]],
            "boundsMax": [round(x, 2) for x in b[3:]],
        })
        print(f"  {chunk_rel}: {chunk_path.stat().st_size / 1024:.1f} KB, {tri_count} tris, {cell_building_counts[cell]} objs")

    manifest = {
        "name": "DaNang_20km2_36Tile_LOD",
        "originWgs84": {
            "latitude": origin_lat,
            "longitude": origin_lon,
            "altitude_m": 0,
        },
        "groundOffsetY": 0.0,
        "overviewFile": "overview.glb",
        "overviewSizeBytes": overview_path.stat().st_size,
        "overviewTriangles": overview_tri_total,
        "cells": manifest_cells,
    }
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Wrote {manifest_path}")


if __name__ == "__main__":
    main()
