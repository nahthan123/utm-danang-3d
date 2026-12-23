#!/usr/bin/env python3
"""
In-place non-destructive seam & overlap fixer for `public/models/danang_map/`:
  1. Strictly clips seam bridge cells `m_0..m_5` (chunks + overview) to
     cz in [-140.5, 143.5] and all 3 vertices in [-143.0, 146.0]
     (ZERO overlap with n_5_* z <= -141.2 or s_0_* z >= 144.3).
  2. Undoes the 0.85m coplanar edge pad on `n_*` and `s_*` terrain grids
     (33x33 in HD chunks, 11x11 in overview) and adds a 4m downward vertical
     edge skirt to seal sub-pixel cracks with ZERO coplanar Z-fighting.
  3. Preserves EVERY image (JPEG & lossless PNG palette), sampler (incl. NEAREST),
     and doubleSided flag verbatim without re-encoding.
  4. Updates `manifest.json` bounds, sizes, and triangle counts.
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

# Reuse tested helpers from build_danang_40km2_lod.py
SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import build_danang_40km2_lod as base  # noqa: E402

OUT_DIR = base.OUT_DIR
CHUNKS_DIR = OUT_DIR / "chunks"

SEAM_Z_MIN = -140.5
SEAM_Z_MAX = 143.5
SEAM_VERT_Z_MIN = -143.0
SEAM_VERT_Z_MAX = 146.0
PAD_UNDO = 0.85
SKIRT_DROP = 4.0


def unpad_and_add_skirt(
    pos: np.ndarray,
    nrm: np.ndarray,
    uv: np.ndarray,
    idx: np.ndarray,
    grid_n: int,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Undo 0.85m coplanar pad on a regular grid_n x grid_n terrain mesh and append a 4m downward skirt."""
    p = pos.astype(np.float32).copy()
    u = uv.astype(np.float32).copy()
    xmin, xmax = float(p[:, 0].min()), float(p[:, 0].max())
    zmin, zmax = float(p[:, 2].min()), float(p[:, 2].max())
    old_w = xmax - xmin
    old_d = zmax - zmin
    if old_w > PAD_UNDO * 4 and old_d > PAD_UNDO * 4:
        tx = (p[:, 0] - xmin) / old_w
        tz = (p[:, 2] - zmin) / old_d
        p[:, 0] = (xmin + PAD_UNDO) + tx * (old_w - 2.0 * PAD_UNDO)
        p[:, 2] = (zmin + PAD_UNDO) + tz * (old_d - 2.0 * PAD_UNDO)

    n = base.compute_flat_normals(p, idx) if len(nrm) != len(p) else nrm.astype(np.float32).copy()

    # Check if vertex order matches standard row-major meshgrid (row 0 = minZ, col 0 = minX)
    row_z_ok = abs(float(p[0, 2]) - float(p[grid_n - 1, 2])) < 0.05
    col_x_ok = abs(float(p[0, 0]) - float(p[(grid_n - 1) * grid_n, 0])) < 0.05
    if not (row_z_ok and col_x_ok):
        return p, n, u, idx.astype(np.uint32)

    skirt_pos_list: List[np.ndarray] = []
    skirt_nrm_list: List[np.ndarray] = []
    skirt_uv_list: List[np.ndarray] = []
    skirt_idx_list: List[Tuple[int, int, int]] = []
    v_cursor = int(p.shape[0])

    def add_edge_skirt(border_indices: List[int], out_n: Tuple[float, float, float]) -> None:
        nonlocal v_cursor
        b_arr = np.array(border_indices, dtype=np.int32)
        top_p = p[b_arr]
        bot_p = top_p.copy()
        bot_p[:, 1] -= np.float32(SKIRT_DROP)
        top_u = u[b_arr]
        n_vec = np.tile(np.array(out_n, dtype=np.float32), (len(b_arr) * 2, 1))
        skirt_pos_list.append(np.vstack([top_p, bot_p]))
        skirt_uv_list.append(np.vstack([top_u, top_u]))
        skirt_nrm_list.append(n_vec)
        m = len(b_arr)
        for i in range(m - 1):
            t0 = v_cursor + i
            t1 = v_cursor + i + 1
            b0 = v_cursor + m + i
            b1 = v_cursor + m + i + 1
            skirt_idx_list.append((t0, b0, t1))
            skirt_idx_list.append((t1, b0, b1))
        v_cursor += m * 2

    # North edge (row 0, outward -Z): East -> West
    add_edge_skirt([c for c in range(grid_n - 1, -1, -1)], (0.0, 0.0, -1.0))
    # South edge (row grid_n-1, outward +Z): West -> East
    add_edge_skirt([(grid_n - 1) * grid_n + c for c in range(grid_n)], (0.0, 0.0, 1.0))
    # West edge (col 0, outward -X): North -> South
    add_edge_skirt([r * grid_n for r in range(grid_n)], (-1.0, 0.0, 0.0))
    # East edge (col grid_n-1, outward +X): South -> North
    add_edge_skirt([r * grid_n + (grid_n - 1) for r in range(grid_n - 1, -1, -1)], (1.0, 0.0, 0.0))

    p_out = np.vstack([p] + skirt_pos_list).astype(np.float32)
    n_out = np.vstack([n] + skirt_nrm_list).astype(np.float32)
    u_out = np.vstack([u] + skirt_uv_list).astype(np.float32)
    i_out = np.concatenate([idx.astype(np.uint32), np.array(skirt_idx_list, dtype=np.uint32).reshape(-1)])
    return p_out, n_out, u_out, i_out


def clip_seam_prim(
    pos: np.ndarray, nrm: np.ndarray, uv: np.ndarray, idx: np.ndarray
) -> Optional[Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]:
    tri = idx.reshape(-1, 3)
    z0 = pos[tri[:, 0], 2]
    z1 = pos[tri[:, 1], 2]
    z2 = pos[tri[:, 2], 2]
    cz = (z0 + z1 + z2) / 3.0
    mask = (
        (z0 >= SEAM_VERT_Z_MIN)
        & (z0 <= SEAM_VERT_Z_MAX)
        & (z1 >= SEAM_VERT_Z_MIN)
        & (z1 <= SEAM_VERT_Z_MAX)
        & (z2 >= SEAM_VERT_Z_MIN)
        & (z2 <= SEAM_VERT_Z_MAX)
        & (cz >= SEAM_Z_MIN)
        & (cz <= SEAM_Z_MAX)
    )
    if not np.any(mask):
        return None
    kept = tri[mask]
    uniq, inv = np.unique(kept.reshape(-1), return_inverse=True)
    return pos[uniq].copy(), nrm[uniq].copy(), uv[uniq].copy(), inv.astype(np.uint32)


class LosslessGlbWriter(base.GlbWriter):
    """Preserves original image mimeType + sampler verbatim (JPEG linear, PNG nearest, etc.)."""

    def __init__(self, samplers: List[Dict[str, Any]]) -> None:
        super().__init__()
        self._samplers = samplers if samplers else self._samplers
        self._tex_cache: Dict[Tuple[int, int, str], int] = {}

    def add_raw_texture(self, raw_bytes: bytes, mime_type: str, sampler_idx: int) -> int:
        key = (hash(raw_bytes), sampler_idx, mime_type)
        if key in self._tex_cache:
            return self._tex_cache[key]
        bv_idx = self._add_bv(raw_bytes)
        img_idx = len(self.images)
        self.images.append({"bufferView": bv_idx, "mimeType": mime_type})
        tex_idx = len(self.textures)
        self.textures.append({"sampler": sampler_idx, "source": img_idx})
        self._tex_cache[key] = tex_idx
        return tex_idx


def copy_material(
    src_gltf: Dict[str, Any],
    src_bin: bytes,
    mat_idx: int,
    writer: LosslessGlbWriter,
    mat_cache: Dict[int, int],
) -> int:
    if mat_idx in mat_cache:
        return mat_cache[mat_idx]
    m_meta = src_gltf.get("materials", [])[mat_idx]
    pbr = m_meta.get("pbrMetallicRoughness", {})
    m_name = m_meta.get("name") or f"mat_{mat_idx}"
    tex_ref = pbr.get("baseColorTexture", {})
    new_tex_idx: Optional[int] = None
    if "index" in tex_ref:
        src_t_idx = tex_ref["index"]
        src_tex = src_gltf.get("textures", [])[src_t_idx]
        src_sampler = int(src_tex.get("sampler", 0))
        img_idx = src_tex.get("source")
        if img_idx is not None:
            img_meta = src_gltf.get("images", [])[img_idx]
            mime = img_meta.get("mimeType", "image/jpeg")
            bv = src_gltf["bufferViews"][img_meta["bufferView"]]
            off = bv.get("byteOffset", 0)
            raw = src_bin[off : off + bv["byteLength"]]
            new_tex_idx = writer.add_raw_texture(raw, mime, src_sampler)

    color = pbr.get("baseColorFactor", [1.0, 1.0, 1.0, 1.0])
    new_m_idx = writer.add_material(
        m_name,
        color,
        roughness=pbr.get("roughnessFactor", 0.88),
        metallic=pbr.get("metallicFactor", 0.04),
        tex_idx=new_tex_idx,
        double_sided=bool(m_meta.get("doubleSided", False)),
    )
    mat_cache[mat_idx] = new_m_idx
    return new_m_idx


def rewrite_glb_file(path: Path, is_overview: bool) -> Tuple[int, int, Dict[str, Tuple[List[float], List[float], int]]]:
    """Rewrite a single chunk GLB or overview.glb in place via atomic temp replace."""
    gltf, bin_data = base.read_glb(path)
    writer = LosslessGlbWriter(gltf.get("samplers", []))
    mat_cache: Dict[int, int] = {}
    node_stats: Dict[str, Tuple[List[float], List[float], int]] = {}
    total_tris = 0

    nodes = gltf.get("nodes", [])
    meshes = gltf.get("meshes", [])
    materials = gltf.get("materials", [])
    target_grid_n = 11 if is_overview else 33
    target_vert_cnt = target_grid_n * target_grid_n

    skirt_applied = 0
    seam_clipped = 0

    for nd in nodes:
        if "mesh" not in nd:
            continue
        nd_name = nd.get("name", "")
        is_seam = nd_name.startswith("m_")
        mesh = meshes[nd["mesh"]]
        out_prims = []
        bmin = np.array([1e9, 1e9, 1e9], dtype=np.float32)
        bmax = np.array([-1e9, -1e9, -1e9], dtype=np.float32)
        nd_tris = 0

        for prim in mesh.get("primitives", []):
            arrs = base.extract_prim_arrays(gltf, bin_data, prim, (0.0, 0.0), None)
            if arrs is None:
                continue
            pos, nrm, uv, idx = arrs
            orig_m_idx = prim.get("material", 0)
            m_name = (materials[orig_m_idx].get("name") or "").lower() if orig_m_idx < len(materials) else ""

            if is_seam:
                clipped = clip_seam_prim(pos, nrm, uv, idx)
                if clipped is None:
                    seam_clipped += 1
                    continue
                pos, nrm, uv, idx = clipped
                seam_clipped += 1
            elif m_name.startswith("aerial_") and pos.shape[0] == target_vert_cnt:
                pos, nrm, uv, idx = unpad_and_add_skirt(pos, nrm, uv, idx, target_grid_n)
                skirt_applied += 1

            if len(pos) == 0 or len(idx) == 0:
                continue
            new_m_idx = copy_material(gltf, bin_data, orig_m_idx, writer, mat_cache)
            out_prims.append({"pos": pos, "nrm": nrm, "uv": uv, "idx": idx, "mat_idx": new_m_idx})
            bmin = np.minimum(bmin, pos.min(axis=0))
            bmax = np.maximum(bmax, pos.max(axis=0))
            nd_tris += int(idx.shape[0] // 3)

        if not out_prims:
            # Keep empty named node so overview lookup never warns
            writer.add_node(nd_name, is_root=True)
            continue

        m_idx = writer.add_mesh_primitives(mesh.get("name", nd_name), out_prims)
        writer.add_node(nd_name, mesh_idx=m_idx, is_root=True)
        total_tris += nd_tris
        node_stats[nd_name] = ([round(float(v), 2) for v in bmin], [round(float(v), 2) for v in bmax], nd_tris)

    tmp_path = path.with_suffix(".glb.tmp")
    new_bytes = writer.write(tmp_path)
    os.replace(tmp_path, path)
    if is_overview:
        print(f"  overview.glb: {new_bytes/1048576:.2f} MB | {total_tris:,} tris | skirts={skirt_applied} | seam_ops={seam_clipped}")
    return new_bytes, total_tris, node_stats


def main() -> int:
    t0 = time.perf_counter()
    manifest_path = OUT_DIR / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    print("1. Patching 78 chunk GLBs in place...")
    updated_cells = []
    for cell in manifest["cells"]:
        cid = cell["id"]
        fp = OUT_DIR / cell["file"]
        sz, tris, stats = rewrite_glb_file(fp, is_overview=False)
        if cid in stats:
            bmin, bmax, _ = stats[cid]
            cell["boundsMin"] = bmin
            cell["boundsMax"] = bmax
            cell["centerLocal"] = [round((bmin[k] + bmax[k]) * 0.5, 2) for k in range(3)]
        cell["sizeBytes"] = sz
        cell["triangles"] = tris
        updated_cells.append(cell)
        if cid.startswith("m_"):
            print(f"  [seam] {cid}: z=[{cell['boundsMin'][2]}, {cell['boundsMax'][2]}] | {tris:,} tris | {sz/1024:.1f} KB")

    print("2. Patching overview.glb in place...")
    ov_bytes, ov_tris, _ = rewrite_glb_file(OUT_DIR / manifest["overviewFile"], is_overview=True)

    manifest["cells"] = updated_cells
    manifest["overviewSizeBytes"] = ov_bytes
    manifest["overviewTriangles"] = ov_tris
    manifest["boundsLocal"] = {
        "minX": round(min(c["boundsMin"][0] for c in updated_cells), 2),
        "maxX": round(max(c["boundsMax"][0] for c in updated_cells), 2),
        "minZ": round(min(c["boundsMin"][2] for c in updated_cells), 2),
        "maxZ": round(max(c["boundsMax"][2] for c in updated_cells), 2),
    }
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Done in {time.perf_counter()-t0:.1f}s! Updated {manifest_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
