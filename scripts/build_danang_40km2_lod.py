#!/usr/bin/env python3
"""
Build the unified ~40 km2 Da Nang HD 3D LOD map by combining:
  - Set A (North HD): 9 MapSpace GLBs `Landmark_81_600_m-phan-{1..9}-9 (1).glb`
      origin = (16.075385, 108.227259)
  - Set B (South HD): 9 MapSpace GLBs `Landmark_81_600_m-phan-{1..9}-9.glb`
      origin = (16.032587, 108.233894)
  - Seam Bridge: 6 backed-up chunks `cell_{0..5}_3.glb` from previous 20 km2 map
      origin = (16.058021, 108.226705), clipped to z_unified in [-190, +190]

Outputs into `public/models/danang_map/`:
  - overview.glb (lightweight 40 km2 far-view: 256x256 terrain + skyline buildings >= 24m + featured landmarks)
  - chunks/<cell_id>.glb (merged by material, 1024x1024 aerial textures, ~10-14 draw calls/cell)
  - manifest.json
"""

from __future__ import annotations

import io
import json
import math
import struct
import sys
import time
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

EARTH_RADIUS_M = 6371008.8

UNIFIED_ORIGIN = (16.054000, 108.230500)
NORTH_ORIGIN = (16.075385, 108.227259)
SOUTH_ORIGIN = (16.032587, 108.233894)
SEAM_ORIGIN = (16.058021, 108.226705)

DOWNLOADS_DIR = Path(r"c:\Users\ASUS-PRO\Downloads")
SEAM_BACKUP_DIR = Path(
    r"C:\Users\ASUS-PRO\.gemini\antigravity\brain\8afd0284-d09c-45e5-b828-244fb9b31d51\scratch\seam_backup"
)
OUT_DIR = Path(__file__).resolve().parent.parent / "public" / "models" / "danang_map"
CHUNKS_DIR = OUT_DIR / "chunks"

SKYLINE_MIN_Y = 22.0
SEAM_Z_MIN = -140.5
SEAM_Z_MAX = 143.5
SEAM_VERT_Z_MIN = -143.0
SEAM_VERT_Z_MAX = 146.0
SEAM_TERRAIN_DROP_Y = 0.35

HD_TEX_SIZE = 2048
HD_TEX_QUALITY = 88
OV_TEX_SIZE = 512
OV_TEX_QUALITY = 74
FEAT_OV_TEX_SIZE = 512
FEAT_OV_TEX_QUALITY = 82

COMPONENT_DTYPE = {
    5120: np.int8,
    5121: np.uint8,
    5122: np.int16,
    5123: np.uint16,
    5125: np.uint32,
    5126: np.float32,
}
TYPE_COUNT = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def wgs84_offset_three(origin_latlon: Tuple[float, float], ref_latlon: Tuple[float, float]) -> Tuple[float, float]:
    """Offset (dx, dz) in Three.js meters (+x=East, -z=North) from ref_latlon to origin_latlon."""
    lat, lon = origin_latlon
    ref_lat, ref_lon = ref_latlon
    lat_rad = math.radians(ref_lat)
    east = math.radians(lon - ref_lon) * EARTH_RADIUS_M * math.cos(lat_rad)
    north = math.radians(lat - ref_lat) * EARTH_RADIUS_M
    return (east, -north)


def read_glb(path: Path) -> Tuple[Dict[str, Any], bytes]:
    with path.open("rb") as f:
        header = f.read(12)
        if len(header) != 12:
            raise ValueError(f"Invalid GLB header: {path}")
        magic, version, _ = struct.unpack("<4sII", header)
        if magic != b"glTF" or version != 2:
            raise ValueError(f"Unsupported GLB {path}: magic={magic!r}, version={version}")
        clen, ctype = struct.unpack("<I4s", f.read(8))
        if ctype != b"JSON":
            raise ValueError(f"First chunk not JSON in {path}")
        gltf = json.loads(f.read(clen).decode("utf-8"))
        bin_data = b""
        hdr2 = f.read(8)
        if len(hdr2) == 8:
            blen, btype = struct.unpack("<I4s", hdr2)
            if btype == b"BIN\x00":
                bin_data = f.read(blen)
        return gltf, bin_data


def read_accessor(gltf: Dict[str, Any], bin_data: bytes, acc_idx: int) -> np.ndarray:
    acc = gltf["accessors"][acc_idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    comp_type = acc["componentType"]
    dtype = COMPONENT_DTYPE[comp_type]
    ncomp = TYPE_COUNT[acc["type"]]
    count = acc["count"]
    byte_offset = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    item_size = np.dtype(dtype).itemsize * ncomp
    stride = bv.get("byteStride", 0)

    if stride and stride != item_size:
        raw = np.frombuffer(bin_data, dtype=np.uint8, count=stride * (count - 1) + item_size, offset=byte_offset)
        arr = np.empty((count, ncomp), dtype=dtype)
        for c in range(ncomp):
            c_sz = np.dtype(dtype).itemsize
            col_bytes = np.lib.stride_tricks.as_strided(
                raw[c * c_sz :],
                shape=(count, c_sz),
                strides=(stride, 1),
            ).copy()
            arr[:, c] = col_bytes.view(dtype).reshape(count)
    else:
        arr = np.frombuffer(bin_data, dtype=dtype, count=count * ncomp, offset=byte_offset).copy()
        if ncomp > 1:
            arr = arr.reshape(count, ncomp)
    return arr


def node_local_matrix(node: Dict[str, Any]) -> np.ndarray:
    if "matrix" in node:
        return np.array(node["matrix"], dtype=np.float64).reshape(4, 4).T
    m = np.eye(4, dtype=np.float64)
    if "scale" in node:
        sx, sy, sz = node["scale"]
        s = np.diag([sx, sy, sz, 1.0])
        m = m @ s
    if "rotation" in node:
        x, y, z, w = node["rotation"]
        rot = np.array(
            [
                [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 0],
                [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 0],
                [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), 0],
                [0, 0, 0, 1],
            ],
            dtype=np.float64,
        )
        m = rot @ m
    if "translation" in node:
        tx, ty, tz = node["translation"]
        tr = np.eye(4, dtype=np.float64)
        tr[:3, 3] = [tx, ty, tz]
        m = tr @ m
    return m


def compute_flat_normals(pos: np.ndarray, idx: np.ndarray) -> np.ndarray:
    nrm = np.zeros_like(pos, dtype=np.float32)
    tri = idx.reshape(-1, 3)
    v0 = pos[tri[:, 0]]
    v1 = pos[tri[:, 1]]
    v2 = pos[tri[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    lens = np.linalg.norm(fn, axis=1, keepdims=True)
    lens = np.where(lens < 1e-8, 1.0, lens)
    fn = (fn / lens).astype(np.float32)
    np.add.at(nrm, tri[:, 0], fn)
    np.add.at(nrm, tri[:, 1], fn)
    np.add.at(nrm, tri[:, 2], fn)
    nl = np.linalg.norm(nrm, axis=1, keepdims=True)
    nl = np.where(nl < 1e-8, 1.0, nl)
    return (nrm / nl).astype(np.float32)


def compress_image_bytes(raw: bytes, max_size: int, quality: int) -> bytes:
    im = Image.open(io.BytesIO(raw))
    if im.mode not in ("RGB", "L"):
        im = im.convert("RGB")
    elif im.mode == "L":
        im = im.convert("RGB")
    w, h = im.size
    if max(w, h) > max_size:
        scale = max_size / float(max(w, h))
        im = im.resize((max(1, int(round(w * scale))), max(1, int(round(h * scale)))), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def avg_image_color_linear(raw: bytes) -> List[float]:
    try:
        im = Image.open(io.BytesIO(raw)).convert("RGB").resize((8, 8), Image.Resampling.BILINEAR)
        arr = np.asarray(im, dtype=np.float32) / 255.0
        rgb = arr.mean(axis=(0, 1))
        # sRGB -> linear approx
        lin = np.power(np.clip(rgb, 0.0, 1.0), 2.2)
        return [float(lin[0]), float(lin[1]), float(lin[2]), 1.0]
    except Exception:
        return [0.62, 0.64, 0.62, 1.0]


def align4(b: bytearray) -> None:
    rem = len(b) % 4
    if rem:
        b.extend(b"\x00" * (4 - rem))


class GlbWriter:
    """Minimal, fast glTF 2.0 binary (.glb) writer with merged materials and embedded JPEGs."""

    def __init__(self) -> None:
        self.bin = bytearray()
        self.buffer_views: List[Dict[str, Any]] = []
        self.accessors: List[Dict[str, Any]] = []
        self.images: List[Dict[str, Any]] = []
        self.textures: List[Dict[str, Any]] = []
        self.materials: List[Dict[str, Any]] = []
        self.meshes: List[Dict[str, Any]] = []
        self.nodes: List[Dict[str, Any]] = []
        self.root_nodes: List[int] = []
        self._samplers = [
            {
                "magFilter": 9729,
                "minFilter": 9987,
                "wrapS": 33071,
                "wrapT": 33071,
            },
            {
                "magFilter": 9728,
                "minFilter": 9728,
                "wrapS": 10497,
                "wrapT": 10497,
            },
        ]
        self._img_cache: Dict[int, int] = {}

    def _add_bv(self, data: bytes, target: Optional[int] = None) -> int:
        align4(self.bin)
        offset = len(self.bin)
        self.bin.extend(data)
        bv: Dict[str, Any] = {"buffer": 0, "byteOffset": offset, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        idx = len(self.buffer_views)
        self.buffer_views.append(bv)
        return idx

    def add_texture_jpeg(self, jpeg_bytes: bytes) -> int:
        h = hash(("jpg", jpeg_bytes))
        if h in self._img_cache:
            return self._img_cache[h]
        bv_idx = self._add_bv(jpeg_bytes)
        img_idx = len(self.images)
        self.images.append({"bufferView": bv_idx, "mimeType": "image/jpeg"})
        tex_idx = len(self.textures)
        self.textures.append({"sampler": 0, "source": img_idx})
        self._img_cache[h] = tex_idx
        return tex_idx

    def add_texture_png_nearest(self, png_bytes: bytes) -> int:
        h = hash(("png", png_bytes))
        if h in self._img_cache:
            return self._img_cache[h]
        bv_idx = self._add_bv(png_bytes)
        img_idx = len(self.images)
        self.images.append({"bufferView": bv_idx, "mimeType": "image/png"})
        tex_idx = len(self.textures)
        self.textures.append({"sampler": 1, "source": img_idx})
        self._img_cache[h] = tex_idx
        return tex_idx

    def add_material(
        self,
        name: str,
        color: List[float],
        roughness: float = 0.88,
        metallic: float = 0.04,
        tex_idx: Optional[int] = None,
        double_sided: bool = False,
    ) -> int:
        pbr: Dict[str, Any] = {
            "roughnessFactor": float(roughness),
            "metallicFactor": float(metallic),
        }
        if tex_idx is not None:
            pbr["baseColorTexture"] = {"index": tex_idx}
            pbr["baseColorFactor"] = [1.0, 1.0, 1.0, 1.0]
        else:
            pbr["baseColorFactor"] = [float(c) for c in color[:4]]
        mat: Dict[str, Any] = {"name": name, "pbrMetallicRoughness": pbr}
        if double_sided:
            mat["doubleSided"] = True
        idx = len(self.materials)
        self.materials.append(mat)
        return idx

    def add_mesh_primitives(self, name: str, prims: List[Dict[str, Any]]) -> int:
        gl_prims = []
        for p in prims:
            pos: np.ndarray = p["pos"].astype(np.float32, copy=False)
            nrm: np.ndarray = p["nrm"].astype(np.float32, copy=False)
            uv: np.ndarray = p["uv"].astype(np.float32, copy=False)
            idx: np.ndarray = p["idx"].astype(np.uint32, copy=False)
            if len(pos) == 0 or len(idx) == 0:
                continue

            pos_bv = self._add_bv(pos.tobytes(), target=34962)
            pos_acc = len(self.accessors)
            self.accessors.append(
                {
                    "bufferView": pos_bv,
                    "componentType": 5126,
                    "count": int(pos.shape[0]),
                    "type": "VEC3",
                    "min": [float(v) for v in pos.min(axis=0)],
                    "max": [float(v) for v in pos.max(axis=0)],
                }
            )

            nrm_bv = self._add_bv(nrm.tobytes(), target=34962)
            nrm_acc = len(self.accessors)
            self.accessors.append(
                {
                    "bufferView": nrm_bv,
                    "componentType": 5126,
                    "count": int(nrm.shape[0]),
                    "type": "VEC3",
                }
            )

            uv_bv = self._add_bv(uv.tobytes(), target=34962)
            uv_acc = len(self.accessors)
            self.accessors.append(
                {
                    "bufferView": uv_bv,
                    "componentType": 5126,
                    "count": int(uv.shape[0]),
                    "type": "VEC2",
                }
            )

            idx_bv = self._add_bv(idx.tobytes(), target=34963)
            idx_acc = len(self.accessors)
            self.accessors.append(
                {
                    "bufferView": idx_bv,
                    "componentType": 5125,
                    "count": int(idx.shape[0]),
                    "type": "SCALAR",
                }
            )

            gl_prims.append(
                {
                    "attributes": {"POSITION": pos_acc, "NORMAL": nrm_acc, "TEXCOORD_0": uv_acc},
                    "indices": idx_acc,
                    "material": p["mat_idx"],
                }
            )
        m_idx = len(self.meshes)
        self.meshes.append({"name": name, "primitives": gl_prims})
        return m_idx

    def add_node(self, name: str, mesh_idx: Optional[int] = None, children: Optional[List[int]] = None, is_root: bool = False) -> int:
        nd: Dict[str, Any] = {"name": name}
        if mesh_idx is not None:
            nd["mesh"] = mesh_idx
        if children:
            nd["children"] = children
        n_idx = len(self.nodes)
        self.nodes.append(nd)
        if is_root:
            self.root_nodes.append(n_idx)
        return n_idx

    def write(self, out_path: Path) -> int:
        align4(self.bin)
        gltf: Dict[str, Any] = {
            "asset": {"version": "2.0", "generator": "build_danang_40km2_lod.py"},
            "scene": 0,
            "scenes": [{"nodes": self.root_nodes}],
            "nodes": self.nodes,
            "meshes": self.meshes,
            "materials": self.materials,
            "accessors": self.accessors,
            "bufferViews": self.buffer_views,
            "buffers": [{"byteLength": len(self.bin)}],
        }
        if self.images:
            gltf["images"] = self.images
            gltf["textures"] = self.textures
            gltf["samplers"] = self._samplers

        json_bytes = json.dumps(gltf, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        pad = (4 - (len(json_bytes) % 4)) % 4
        if pad:
            json_bytes += b" " * pad

        total_len = 12 + 8 + len(json_bytes) + 8 + len(self.bin)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with out_path.open("wb") as f:
            f.write(struct.pack("<4sII", b"glTF", 2, total_len))
            f.write(struct.pack("<I4s", len(json_bytes), b"JSON"))
            f.write(json_bytes)
            f.write(struct.pack("<I4s", len(self.bin), b"BIN\x00"))
            f.write(self.bin)
        return total_len


def resample_terrain_grid(
    pos: np.ndarray,
    uv: np.ndarray,
    grid_n: int,
    drop_y: float = 0.0,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """
    Downsample a dense 145x145 terrain tile (41k tris) into a clean grid_n x grid_n
    mesh while preserving exact heightfield silhouette and exact aerial UV mapping.
    """
    from scipy.spatial import cKDTree

    xs = pos[:, 0]
    ys = pos[:, 1]
    zs = pos[:, 2]
    # Exact non-overlapping bounds (pad=0.0) + vertical 4m downward edge skirt to seal cracks without Z-fighting
    xmin, xmax = float(xs.min()), float(xs.max())
    zmin, zmax = float(zs.min()), float(zs.max())

    gx = np.linspace(xmin, xmax, grid_n, dtype=np.float32)
    gz = np.linspace(zmin, zmax, grid_n, dtype=np.float32)
    xx, zz = np.meshgrid(gx, gz)  # (grid_n, grid_n)
    qpts = np.column_stack([xx.ravel(), zz.ravel()])

    tree = cKDTree(np.column_stack([xs, zs]))
    _, nn_idx = tree.query(qpts, k=1)

    qy = ys[nn_idx].astype(np.float32) - np.float32(drop_y)
    quv = uv[nn_idx].astype(np.float32)
    qpos = np.column_stack([qpts[:, 0].astype(np.float32), qy, qpts[:, 1].astype(np.float32)])

    # Build CCW upward-facing (+Y) triangle indices
    idx_list = []
    for r in range(grid_n - 1):
        row0 = r * grid_n
        row1 = (r + 1) * grid_n
        for c in range(grid_n - 1):
            a = row0 + c
            b = row0 + c + 1
            d = row1 + c
            e = row1 + c + 1
            idx_list.append((a, d, b))
            idx_list.append((b, d, e))
    idx = np.array(idx_list, dtype=np.uint32).reshape(-1)
    nrm = compute_flat_normals(qpos, idx)

    # Append 4m vertical downward edge skirt along the 4 perimeter edges (outward horizontal normals)
    skirt_drop = np.float32(4.0)
    skirt_pos_list = []
    skirt_nrm_list = []
    skirt_uv_list = []
    skirt_idx_list = []
    v_cursor = int(qpos.shape[0])

    def add_edge_skirt(border_indices: List[int], out_n: Tuple[float, float, float]) -> None:
        nonlocal v_cursor
        b_arr = np.array(border_indices, dtype=np.int32)
        top_p = qpos[b_arr]
        bot_p = top_p.copy()
        bot_p[:, 1] -= skirt_drop
        top_u = quv[b_arr]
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

    # North edge (row 0, outward -Z): traverse East -> West
    add_edge_skirt([c for c in range(grid_n - 1, -1, -1)], (0.0, 0.0, -1.0))
    # South edge (row grid_n-1, outward +Z): traverse West -> East
    add_edge_skirt([(grid_n - 1) * grid_n + c for c in range(grid_n)], (0.0, 0.0, 1.0))
    # West edge (col 0, outward -X): traverse North -> South
    add_edge_skirt([r * grid_n for r in range(grid_n)], (-1.0, 0.0, 0.0))
    # East edge (col grid_n-1, outward +X): traverse South -> North
    add_edge_skirt([r * grid_n + (grid_n - 1) for r in range(grid_n - 1, -1, -1)], (1.0, 0.0, 0.0))

    qpos = np.vstack([qpos] + skirt_pos_list).astype(np.float32)
    nrm = np.vstack([nrm] + skirt_nrm_list).astype(np.float32)
    quv = np.vstack([quv] + skirt_uv_list).astype(np.float32)
    idx = np.concatenate([idx, np.array(skirt_idx_list, dtype=np.uint32).reshape(-1)])
    return qpos, nrm, quv, idx


def merge_prim_list(items: List[Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]) -> Dict[str, np.ndarray]:
    all_pos = []
    all_nrm = []
    all_uv = []
    all_idx = []
    v_off = 0
    for pos, nrm, uv, idx in items:
        if len(pos) == 0 or len(idx) == 0:
            continue
        all_pos.append(pos)
        all_nrm.append(nrm)
        all_uv.append(uv)
        all_idx.append(idx.astype(np.uint32, copy=False) + v_off)
        v_off += int(pos.shape[0])
    if not all_pos:
        return {
            "pos": np.zeros((0, 3), dtype=np.float32),
            "nrm": np.zeros((0, 3), dtype=np.float32),
            "uv": np.zeros((0, 2), dtype=np.float32),
            "idx": np.zeros((0,), dtype=np.uint32),
        }
    return {
        "pos": np.concatenate(all_pos, axis=0),
        "nrm": np.concatenate(all_nrm, axis=0),
        "uv": np.concatenate(all_uv, axis=0),
        "idx": np.concatenate(all_idx, axis=0),
    }


def extract_prim_arrays(
    gltf: Dict[str, Any],
    bin_data: bytes,
    prim: Dict[str, Any],
    offset_xz: Tuple[float, float],
    mat_4x4: Optional[np.ndarray] = None,
) -> Optional[Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]:
    # Only process triangle primitives (mode 4 = TRIANGLES, default in glTF 2.0)
    if prim.get("mode", 4) != 4:
        return None
    attrs = prim.get("attributes", {})
    if "POSITION" not in attrs:
        return None
    pos = read_accessor(gltf, bin_data, attrs["POSITION"]).astype(np.float32)
    if pos.ndim != 2 or pos.shape[1] != 3 or len(pos) < 3:
        return None

    if "indices" in prim:
        idx = read_accessor(gltf, bin_data, prim["indices"]).astype(np.uint32).reshape(-1)
    else:
        idx = np.arange(pos.shape[0], dtype=np.uint32)

    tri_count = len(idx) // 3
    if tri_count == 0:
        return None
    idx = idx[: tri_count * 3]

    if mat_4x4 is not None and not np.allclose(mat_4x4, np.eye(4)):
        rot = mat_4x4[:3, :3].astype(np.float32)
        tr = mat_4x4[:3, 3].astype(np.float32)
        pos = (pos @ rot.T) + tr

    pos[:, 0] += offset_xz[0]
    pos[:, 2] += offset_xz[1]

    if "NORMAL" in attrs:
        nrm = read_accessor(gltf, bin_data, attrs["NORMAL"]).astype(np.float32)
        if mat_4x4 is not None and not np.allclose(mat_4x4[:3, :3], np.eye(3)):
            nrm = nrm @ mat_4x4[:3, :3].astype(np.float32).T
            lens = np.linalg.norm(nrm, axis=1, keepdims=True)
            lens = np.where(lens < 1e-8, 1.0, lens)
            nrm = nrm / lens
    else:
        nrm = compute_flat_normals(pos, idx)

    if "TEXCOORD_0" in attrs:
        uv = read_accessor(gltf, bin_data, attrs["TEXCOORD_0"]).astype(np.float32)
    else:
        uv = np.zeros((pos.shape[0], 2), dtype=np.float32)

    return pos, nrm, uv, idx


def get_image_bytes(gltf: Dict[str, Any], bin_data: bytes, tex_idx: int) -> Optional[bytes]:
    tex = gltf.get("textures", [])[tex_idx]
    img_idx = tex.get("source")
    if img_idx is None:
        ext = tex.get("extensions", {})
        webp_ext = ext.get("EXT_texture_webp", {})
        img_idx = webp_ext.get("source")
    if img_idx is None:
        return None
    img = gltf.get("images", [])[img_idx]
    if "bufferView" in img:
        bv = gltf["bufferViews"][img["bufferView"]]
        off = bv.get("byteOffset", 0)
        ln = bv["byteLength"]
        return bin_data[off : off + ln]
    uri = img.get("uri", "")
    if uri.startswith("data:") and "," in uri:
        import base64
        return base64.b64decode(uri.split(",", 1)[1])
    return None


def convert_palette_to_png_bytes(raw: bytes) -> bytes:
    im = Image.open(io.BytesIO(raw))
    if im.mode != "RGBA":
        im = im.convert("RGBA")
    buf = io.BytesIO()
    im.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def build_hd_set(
    prefix: str,
    file_paths: List[Path],
    patch_origin: Tuple[float, float],
    ov_writer: GlbWriter,
) -> Tuple[List[Dict[str, Any]], int]:
    """Process 9 MapSpace GLBs (3x3 parts x 4 sub-tiles = 36 cells)."""
    offset_xz = wgs84_offset_three(patch_origin, UNIFIED_ORIGIN)
    print(f"\n=== Processing {prefix.upper()} set (offset dx={offset_xz[0]:.2f}m, dz={offset_xz[1]:.2f}m) ===")

    cells_manifest: List[Dict[str, Any]] = []
    ov_tris_total = 0

    for part_idx, fp in enumerate(file_paths):
        t0 = time.perf_counter()
        p_row = part_idx // 3
        p_col = part_idx % 3
        gltf, bin_data = read_glb(fp)
        nodes = gltf.get("nodes", [])
        meshes = gltf.get("meshes", [])
        materials = gltf.get("materials", [])
        textures = gltf.get("textures", [])

        # Pre-compress raw images once per input file
        hd_img_cache: Dict[int, bytes] = {}
        ov_img_cache: Dict[int, bytes] = {}
        avg_color_cache: Dict[int, List[float]] = {}
        tex_is_featured: Dict[int, bool] = {}

        # Identify featured textures (e.g. PaletteMaterial001)
        for m in materials:
            pbr = m.get("pbrMetallicRoughness", {})
            mname = (m.get("name") or "").strip()
            tref = pbr.get("baseColorTexture", {})
            if "index" in tref and "palettematerial" in mname.lower():
                tex_is_featured[tref["index"]] = True

        for t_idx in range(len(textures)):
            raw = get_image_bytes(gltf, bin_data, t_idx)
            if raw is None:
                continue
            is_feat = tex_is_featured.get(t_idx, False)
            if is_feat:
                png_bytes = convert_palette_to_png_bytes(raw)
                hd_img_cache[t_idx] = png_bytes
                ov_img_cache[t_idx] = png_bytes
            else:
                hd_img_cache[t_idx] = compress_image_bytes(raw, HD_TEX_SIZE, HD_TEX_QUALITY)
                ov_img_cache[t_idx] = compress_image_bytes(raw, OV_TEX_SIZE, OV_TEX_QUALITY)
            avg_color_cache[t_idx] = avg_image_color_linear(raw)

        # Find root nodes
        roots_by_name: Dict[str, int] = {}
        for ridx in gltf["scenes"][0]["nodes"]:
            rn = nodes[ridx]
            roots_by_name[rn.get("name", "")] = ridx

        # Extract the 4 Terrain sub-meshes under DiaHinh
        terrain_subtiles: List[Dict[str, Any]] = []
        diahinh_idx = roots_by_name.get("DiaHinh")
        if diahinh_idx is not None:
            stack = [(diahinh_idx, np.eye(4, dtype=np.float64))]
            while stack:
                nidx, pmat = stack.pop()
                nd = nodes[nidx]
                cmat = pmat @ node_local_matrix(nd)
                if "mesh" in nd:
                    for prim in meshes[nd["mesh"]].get("primitives", []):
                        arrs = extract_prim_arrays(gltf, bin_data, prim, offset_xz, cmat)
                        if arrs is None:
                            continue
                        pos = arrs[0]
                        cx = float((pos[:, 0].min() + pos[:, 0].max()) * 0.5)
                        cz = float((pos[:, 2].min() + pos[:, 2].max()) * 0.5)
                        m_idx = prim.get("material", 0)
                        terrain_subtiles.append(
                            {"cx": cx, "cz": cz, "mat_idx": m_idx, "arrs": arrs}
                        )
                for ch in nd.get("children", []):
                    stack.append((ch, cmat))

        # Order 4 terrain subtiles into 2x2 grid (row 0 = min z / North, col 0 = min x / West)
        if len(terrain_subtiles) == 4:
            terrain_subtiles.sort(key=lambda t: t["cz"])
            top_pair = sorted(terrain_subtiles[:2], key=lambda t: t["cx"])
            bot_pair = sorted(terrain_subtiles[2:], key=lambda t: t["cx"])
            ordered_tiles = [
                (0, 0, top_pair[0]),
                (0, 1, top_pair[1]),
                (1, 0, bot_pair[0]),
                (1, 1, bot_pair[1]),
            ]
        else:
            ordered_tiles = [(i // 2, i % 2, t) for i, t in enumerate(terrain_subtiles)]

        centers = np.array([[t["cx"], t["cz"]] for _, _, t in ordered_tiles], dtype=np.float64)

        # Buckets per local sub-tile index
        cell_hd_prims: List[Dict[int, List[Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]]] = [
            defaultdict(list) for _ in ordered_tiles
        ]
        cell_ov_prims: List[Dict[Tuple[str, int], List[Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]]] = [
            defaultdict(list) for _ in ordered_tiles
        ]
        cell_bld_counts = [0 for _ in ordered_tiles]

        # Put resampled terrain into each cell (HD: 33x33 = 2048 tris, Overview: 11x11 = 200 tris)
        for ti, (_, _, t) in enumerate(ordered_tiles):
            m_idx = t["mat_idx"]
            t_pos, _t_nrm, t_uv, _t_idx = t["arrs"]
            hd_t = resample_terrain_grid(t_pos, t_uv, grid_n=33)
            ov_t = resample_terrain_grid(t_pos, t_uv, grid_n=11)
            cell_hd_prims[ti][m_idx].append(hd_t)
            cell_ov_prims[ti][("terrain", m_idx)].append(ov_t)

        # Traverse Nha (buildings + featured landmarks) and any non-DiaHinh roots
        for rname, ridx in roots_by_name.items():
            if rname == "DiaHinh":
                continue
            rnode = nodes[ridx]
            rmat = node_local_matrix(rnode)
            child_indices = rnode.get("children", [])
            # Each direct child of Nha is one building group
            for bidx in child_indices:
                bnode = nodes[bidx]
                bmat = rmat @ node_local_matrix(bnode)
                b_prims: List[Tuple[int, Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray], bool]] = []
                b_max_y = -1e9
                b_cx_sum = 0.0
                b_cz_sum = 0.0
                b_n = 0

                stack = [(bidx, bmat)]
                while stack:
                    nidx, pmat = stack.pop()
                    nd = nodes[nidx]
                    cmat = pmat if nidx == bidx else pmat @ node_local_matrix(nd)
                    if "mesh" in nd:
                        for prim in meshes[nd["mesh"]].get("primitives", []):
                            arrs = extract_prim_arrays(gltf, bin_data, prim, offset_xz, cmat)
                            if arrs is None:
                                continue
                            pos = arrs[0]
                            m_idx = prim.get("material", 0)
                            m_name = (materials[m_idx].get("name") or "").lower() if m_idx < len(materials) else ""
                            is_feat = "palettematerial" in m_name
                            b_max_y = max(b_max_y, float(pos[:, 1].max()))
                            b_cx_sum += float(pos[:, 0].mean())
                            b_cz_sum += float(pos[:, 2].mean())
                            b_n += 1
                            b_prims.append((m_idx, arrs, is_feat))
                    for ch in nd.get("children", []):
                        stack.append((ch, cmat))

                if not b_prims:
                    continue
                bx = b_cx_sum / b_n
                bz = b_cz_sum / b_n
                dists = (centers[:, 0] - bx) ** 2 + (centers[:, 1] - bz) ** 2
                ti = int(np.argmin(dists))
                cell_bld_counts[ti] += 1

                for m_idx, arrs, is_feat in b_prims:
                    cell_hd_prims[ti][m_idx].append(arrs)
                    if is_feat:
                        # Keep ultra-dense featured meshes in HD chunk only so far overview stays tiny & 60 FPS
                        if len(arrs[3]) // 3 <= 4000:
                            cell_ov_prims[ti][("feat", m_idx)].append(arrs)
                    elif b_max_y >= SKYLINE_MIN_Y:
                        cell_ov_prims[ti][("sky", m_idx)].append(arrs)

        # Write HD chunk GLBs + append overview nodes
        for ti, (sr, sc, _) in enumerate(ordered_tiles):
            row = p_row * 2 + sr
            col = p_col * 2 + sc
            cell_id = f"{prefix}_{row}_{col}"

            # 1. HD Chunk GLB
            writer = GlbWriter()
            mat_map_hd: Dict[int, int] = {}
            gl_prims_hd = []
            tris_hd = 0
            bmin = np.array([1e9, 1e9, 1e9], dtype=np.float32)
            bmax = np.array([-1e9, -1e9, -1e9], dtype=np.float32)

            for orig_m_idx, plist in cell_hd_prims[ti].items():
                merged = merge_prim_list(plist)
                if len(merged["pos"]) == 0:
                    continue
                if orig_m_idx not in mat_map_hd:
                    m_meta = materials[orig_m_idx] if orig_m_idx < len(materials) else {}
                    pbr = m_meta.get("pbrMetallicRoughness", {})
                    m_name = m_meta.get("name") or f"mat_{orig_m_idx}"
                    tex_ref = pbr.get("baseColorTexture", {})
                    if "index" in tex_ref and tex_ref["index"] in hd_img_cache:
                        t_idx = tex_ref["index"]
                        is_feat = tex_is_featured.get(t_idx, False)
                        new_tex = (
                            writer.add_texture_png_nearest(hd_img_cache[t_idx])
                            if is_feat
                            else writer.add_texture_jpeg(hd_img_cache[t_idx])
                        )
                        safe_name = m_name if is_feat else f"aerial_{prefix}_{orig_m_idx}"
                        mat_map_hd[orig_m_idx] = writer.add_material(
                            safe_name,
                            [1.0, 1.0, 1.0, 1.0],
                            roughness=pbr.get("roughnessFactor", 0.85 if is_feat else 0.92),
                            metallic=pbr.get("metallicFactor", 0.04 if is_feat else 0.01),
                            tex_idx=new_tex,
                            double_sided=is_feat,
                        )
                    else:
                        col_f = pbr.get("baseColorFactor", [0.72, 0.74, 0.72, 1.0])
                        mat_map_hd[orig_m_idx] = writer.add_material(
                            m_name,
                            col_f,
                            roughness=pbr.get("roughnessFactor", 0.85),
                            metallic=pbr.get("metallicFactor", 0.05),
                        )

                bmin = np.minimum(bmin, merged["pos"].min(axis=0))
                bmax = np.maximum(bmax, merged["pos"].max(axis=0))
                tris_hd += int(merged["idx"].shape[0] // 3)
                gl_prims_hd.append({**merged, "mat_idx": mat_map_hd[orig_m_idx]})

            mesh_idx = writer.add_mesh_primitives(cell_id, gl_prims_hd)
            writer.add_node(cell_id, mesh_idx=mesh_idx, is_root=True)
            chunk_rel = f"chunks/{cell_id}.glb"
            chunk_bytes = writer.write(OUT_DIR / chunk_rel)

            # 2. Overview cell node
            ov_prims_gl = []
            ov_mat_cache: Dict[Tuple[str, int], int] = {}
            for key, plist in cell_ov_prims[ti].items():
                kind, orig_m_idx = key
                merged = merge_prim_list(plist)
                if len(merged["pos"]) == 0:
                    continue
                if key not in ov_mat_cache:
                    m_meta = materials[orig_m_idx] if orig_m_idx < len(materials) else {}
                    pbr = m_meta.get("pbrMetallicRoughness", {})
                    m_name = m_meta.get("name") or f"mat_{orig_m_idx}"
                    tex_ref = pbr.get("baseColorTexture", {})
                    if kind in ("terrain", "feat") and "index" in tex_ref and tex_ref["index"] in ov_img_cache:
                        t_idx = tex_ref["index"]
                        is_feat = kind == "feat"
                        new_tex = (
                            ov_writer.add_texture_png_nearest(ov_img_cache[t_idx])
                            if is_feat
                            else ov_writer.add_texture_jpeg(ov_img_cache[t_idx])
                        )
                        safe_name = m_name if is_feat else f"aerial_ov_{cell_id}_{orig_m_idx}"
                        ov_mat_cache[key] = ov_writer.add_material(
                            safe_name,
                            [1.0, 1.0, 1.0, 1.0],
                            roughness=0.85 if is_feat else 0.92,
                            metallic=0.04 if is_feat else 0.01,
                            tex_idx=new_tex,
                            double_sided=is_feat,
                        )
                    else:
                        if "index" in tex_ref and tex_ref["index"] in avg_color_cache:
                            col_f = avg_color_cache[tex_ref["index"]]
                        else:
                            col_f = pbr.get("baseColorFactor", [0.68, 0.70, 0.68, 1.0])
                        ov_mat_cache[key] = ov_writer.add_material(
                            f"sky_{m_name}",
                            col_f,
                            roughness=0.85,
                            metallic=0.05,
                        )
                ov_tris_total += int(merged["idx"].shape[0] // 3)
                ov_prims_gl.append({**merged, "mat_idx": ov_mat_cache[key]})

            ov_mesh_idx = ov_writer.add_mesh_primitives(f"ov_{cell_id}", ov_prims_gl)
            ov_writer.add_node(cell_id, mesh_idx=ov_mesh_idx, is_root=True)

            center_local = ((bmin + bmax) * 0.5).tolist()
            cells_manifest.append(
                {
                    "id": cell_id,
                    "col": col,
                    "row": row,
                    "file": chunk_rel,
                    "sizeBytes": chunk_bytes,
                    "triangles": tris_hd,
                    "buildings": cell_bld_counts[ti],
                    "centerLocal": [round(v, 2) for v in center_local],
                    "boundsMin": [round(float(v), 2) for v in bmin],
                    "boundsMax": [round(float(v), 2) for v in bmax],
                }
            )

        print(
            f"  [{prefix}] part {part_idx+1}/9 ({fp.name}) -> 4 cells in {time.perf_counter()-t0:.2f}s"
        )

    return cells_manifest, ov_tris_total


def build_seam_bridge(
    ov_writer: GlbWriter,
    existing_seam_glbs: Optional[Dict[int, bytes]] = None,
) -> Tuple[List[Dict[str, Any]], int]:
    """Clip old row-3 seam chunks OR reuse already-unified m_*.glb blobs to bridge North and South."""
    use_existing = bool(existing_seam_glbs)
    offset_xz = (0.0, 0.0) if use_existing else wgs84_offset_three(SEAM_ORIGIN, UNIFIED_ORIGIN)
    print(f"\n=== Processing SEAM bridge (reuse_existing={use_existing}, offset dx={offset_xz[0]:.2f}m, dz={offset_xz[1]:.2f}m) ===")
    cells_manifest: List[Dict[str, Any]] = []
    ov_tris_total = 0

    for col in range(6):
        if use_existing and col in (existing_seam_glbs or {}):
            raw_glb = existing_seam_glbs[col]
            hdr = raw_glb[:12]
            clen, _ = struct.unpack("<I4s", raw_glb[12:20])
            gltf = json.loads(raw_glb[20 : 20 + clen].decode("utf-8"))
            bin_off = 20 + clen + 8
            bin_data = raw_glb[bin_off:]
        else:
            fp = SEAM_BACKUP_DIR / f"cell_{col}_3.glb"
            if not fp.exists():
                continue
            gltf, bin_data = read_glb(fp)
        nodes = gltf.get("nodes", [])
        meshes = gltf.get("meshes", [])
        materials = gltf.get("materials", [])
        textures = gltf.get("textures", [])

        hd_img_cache: Dict[int, bytes] = {}
        ov_img_cache: Dict[int, bytes] = {}
        for t_idx in range(len(textures)):
            raw = get_image_bytes(gltf, bin_data, t_idx)
            if raw is None:
                continue
            hd_img_cache[t_idx] = compress_image_bytes(raw, HD_TEX_SIZE, HD_TEX_QUALITY)
            ov_img_cache[t_idx] = compress_image_bytes(raw, OV_TEX_SIZE, OV_TEX_QUALITY)

        cell_id = f"m_{col}"
        prims_hd: Dict[int, List[Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]] = defaultdict(list)
        prims_ov: Dict[int, List[Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]] = defaultdict(list)

        for nd in nodes:
            if "mesh" not in nd:
                continue
            for prim in meshes[nd["mesh"]].get("primitives", []):
                arrs = extract_prim_arrays(gltf, bin_data, prim, offset_xz, None)
                if arrs is None:
                    continue
                pos, nrm, uv, idx = arrs
                tri = idx.reshape(-1, 3)
                z0 = pos[tri[:, 0], 2]
                z1 = pos[tri[:, 1], 2]
                z2 = pos[tri[:, 2], 2]
                cz = (z0 + z1 + z2) / 3.0
                verts_ok = (
                    (z0 >= SEAM_VERT_Z_MIN) & (z0 <= SEAM_VERT_Z_MAX)
                    & (z1 >= SEAM_VERT_Z_MIN) & (z1 <= SEAM_VERT_Z_MAX)
                    & (z2 >= SEAM_VERT_Z_MIN) & (z2 <= SEAM_VERT_Z_MAX)
                )
                mask = verts_ok & (cz >= SEAM_Z_MIN) & (cz <= SEAM_Z_MAX)
                if not np.any(mask):
                    continue
                kept_tri = tri[mask]
                uniq, inv = np.unique(kept_tri.reshape(-1), return_inverse=True)
                p2 = pos[uniq].copy()
                n2 = nrm[uniq].copy()
                u2 = uv[uniq].copy()
                i2 = inv.astype(np.uint32)

                m_idx = prim.get("material", 0)
                m_meta = materials[m_idx] if m_idx < len(materials) else {}
                m_name = (m_meta.get("name") or "").lower()
                is_aerial = m_name.startswith("aerial_") or ("baseColorTexture" in m_meta.get("pbrMetallicRoughness", {}))
                if is_aerial and not use_existing:
                    # Drop terrain slightly once (only from raw un-dropped backup) so zero Z-fighting
                    p2[:, 1] -= SEAM_TERRAIN_DROP_Y

                prims_hd[m_idx].append((p2, n2, u2, i2))
                if is_aerial or float(p2[:, 1].max()) >= SKYLINE_MIN_Y:
                    prims_ov[m_idx].append((p2, n2, u2, i2))

        if not prims_hd:
            continue

        writer = GlbWriter()
        mat_map_hd: Dict[int, int] = {}
        gl_prims_hd = []
        tris_hd = 0
        bmin = np.array([1e9, 1e9, 1e9], dtype=np.float32)
        bmax = np.array([-1e9, -1e9, -1e9], dtype=np.float32)

        for orig_m_idx, plist in prims_hd.items():
            merged = merge_prim_list(plist)
            if len(merged["pos"]) == 0:
                continue
            if orig_m_idx not in mat_map_hd:
                m_meta = materials[orig_m_idx] if orig_m_idx < len(materials) else {}
                pbr = m_meta.get("pbrMetallicRoughness", {})
                m_name = m_meta.get("name") or f"seam_mat_{orig_m_idx}"
                tex_ref = pbr.get("baseColorTexture", {})
                if "index" in tex_ref and tex_ref["index"] in hd_img_cache:
                    new_tex = writer.add_texture_jpeg(hd_img_cache[tex_ref["index"]])
                    mat_map_hd[orig_m_idx] = writer.add_material(
                        f"aerial_seam_{col}_{orig_m_idx}", [1.0, 1.0, 1.0, 1.0], roughness=0.9, metallic=0.02, tex_idx=new_tex
                    )
                else:
                    col_f = pbr.get("baseColorFactor", [0.72, 0.74, 0.72, 1.0])
                    mat_map_hd[orig_m_idx] = writer.add_material(m_name, col_f, roughness=0.85, metallic=0.05)

            bmin = np.minimum(bmin, merged["pos"].min(axis=0))
            bmax = np.maximum(bmax, merged["pos"].max(axis=0))
            tris_hd += int(merged["idx"].shape[0] // 3)
            gl_prims_hd.append({**merged, "mat_idx": mat_map_hd[orig_m_idx]})

        mesh_idx = writer.add_mesh_primitives(cell_id, gl_prims_hd)
        writer.add_node(cell_id, mesh_idx=mesh_idx, is_root=True)
        chunk_rel = f"chunks/{cell_id}.glb"
        chunk_bytes = writer.write(OUT_DIR / chunk_rel)

        # Overview seam node
        ov_prims_gl = []
        ov_mat_map: Dict[int, int] = {}
        for orig_m_idx, plist in prims_ov.items():
            merged = merge_prim_list(plist)
            if len(merged["pos"]) == 0:
                continue
            if orig_m_idx not in ov_mat_map:
                m_meta = materials[orig_m_idx] if orig_m_idx < len(materials) else {}
                pbr = m_meta.get("pbrMetallicRoughness", {})
                tex_ref = pbr.get("baseColorTexture", {})
                if "index" in tex_ref and tex_ref["index"] in ov_img_cache:
                    new_tex = ov_writer.add_texture_jpeg(ov_img_cache[tex_ref["index"]])
                    ov_mat_map[orig_m_idx] = ov_writer.add_material(
                        f"aerial_ov_seam_{col}_{orig_m_idx}", [1.0, 1.0, 1.0, 1.0], roughness=0.9, metallic=0.02, tex_idx=new_tex
                    )
                else:
                    col_f = pbr.get("baseColorFactor", [0.7, 0.72, 0.7, 1.0])
                    ov_mat_map[orig_m_idx] = ov_writer.add_material(f"sky_seam_{orig_m_idx}", col_f, roughness=0.85, metallic=0.05)
            ov_tris_total += int(merged["idx"].shape[0] // 3)
            ov_prims_gl.append({**merged, "mat_idx": ov_mat_map[orig_m_idx]})

        if ov_prims_gl:
            ov_mesh_idx = ov_writer.add_mesh_primitives(f"ov_{cell_id}", ov_prims_gl)
            ov_writer.add_node(cell_id, mesh_idx=ov_mesh_idx, is_root=True)

        center_local = ((bmin + bmax) * 0.5).tolist()
        cells_manifest.append(
            {
                "id": cell_id,
                "col": col,
                "row": 6,
                "file": chunk_rel,
                "sizeBytes": chunk_bytes,
                "triangles": tris_hd,
                "buildings": 0,
                "centerLocal": [round(v, 2) for v in center_local],
                "boundsMin": [round(float(v), 2) for v in bmin],
                "boundsMax": [round(float(v), 2) for v in bmax],
            }
        )
        print(f"  [seam] {cell_id}: {tris_hd:,} tris, {chunk_bytes/1024:.1f} KB")

    return cells_manifest, ov_tris_total


def main() -> int:
    t_start = time.perf_counter()
    north_files = [DOWNLOADS_DIR / f"Landmark_81_600_m-phan-{i}-9 (1).glb" for i in range(1, 10)]
    south_files = [DOWNLOADS_DIR / f"Landmark_81_600_m-phan-{i}-9.glb" for i in range(1, 10)]

    for fp in north_files + south_files:
        if not fp.exists():
            print(f"ERROR: Missing input GLB: {fp}", file=sys.stderr)
            return 1

    # If backup dir no longer exists, preserve existing unified m_*.glb seam chunks in memory
    existing_seam_glbs: Dict[int, bytes] = {}
    if not SEAM_BACKUP_DIR.exists():
        for col in range(6):
            mp = CHUNKS_DIR / f"m_{col}.glb"
            if mp.exists():
                existing_seam_glbs[col] = mp.read_bytes()
        if existing_seam_glbs:
            print(f"Buffered {len(existing_seam_glbs)} existing m_*.glb seam bridge chunks in memory")

    # Remove old stale chunk files while keeping addresses.json untouched
    CHUNKS_DIR.mkdir(parents=True, exist_ok=True)
    removed = 0
    for old_glb in CHUNKS_DIR.glob("*.glb"):
        old_glb.unlink()
        removed += 1
    print(f"Cleaned {removed} old chunk GLBs from {CHUNKS_DIR}")

    ov_writer = GlbWriter()
    north_cells, ov_t_n = build_hd_set("n", north_files, NORTH_ORIGIN, ov_writer)
    south_cells, ov_t_s = build_hd_set("s", south_files, SOUTH_ORIGIN, ov_writer)
    seam_cells, ov_t_m = build_seam_bridge(ov_writer, existing_seam_glbs=existing_seam_glbs or None)

    all_cells = north_cells + south_cells + seam_cells
    ov_path = OUT_DIR / "overview.glb"
    ov_bytes = ov_writer.write(ov_path)
    ov_tris = ov_t_n + ov_t_s + ov_t_m

    min_x = min(c["boundsMin"][0] for c in all_cells)
    max_x = max(c["boundsMax"][0] for c in all_cells)
    min_z = min(c["boundsMin"][2] for c in all_cells)
    max_z = max(c["boundsMax"][2] for c in all_cells)

    manifest = {
        "name": "DaNang_40km2_HD_Combined_LOD",
        "originWgs84": {
            "latitude": UNIFIED_ORIGIN[0],
            "longitude": UNIFIED_ORIGIN[1],
            "altitude_m": 0,
        },
        "groundOffsetY": 0.0,
        "boundsLocal": {
            "minX": round(min_x, 2),
            "maxX": round(max_x, 2),
            "minZ": round(min_z, 2),
            "maxZ": round(max_z, 2),
        },
        "boundsWgs84": {
            "latMin": 16.0125,
            "latMax": 16.0955,
            "lonMin": 108.2063,
            "lonMax": 108.2548,
        },
        "overviewFile": "overview.glb",
        "overviewSizeBytes": ov_bytes,
        "overviewTriangles": ov_tris,
        "cells": all_cells,
    }

    manifest_path = OUT_DIR / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    total_chunk_bytes = sum(c["sizeBytes"] for c in all_cells)
    total_chunk_tris = sum(c["triangles"] for c in all_cells)
    total_buildings = sum(c["buildings"] for c in all_cells)
    elapsed = time.perf_counter() - t_start

    print("\n================ BUILD SUMMARY ================")
    print(f"Elapsed:       {elapsed:.1f}s")
    print(f"Cells total:   {len(all_cells)} (North={len(north_cells)}, South={len(south_cells)}, Seam={len(seam_cells)})")
    print(f"Buildings:     {total_buildings:,}")
    print(f"HD tris:       {total_chunk_tris:,}")
    print(f"HD chunks sz:  {total_chunk_bytes/1048576:.2f} MB")
    print(f"overview.glb:  {ov_bytes/1048576:.2f} MB | {ov_tris:,} tris")
    print(f"boundsLocal:   X=[{min_x:.1f}, {max_x:.1f}] ({max_x-min_x:.0f}m), Z=[{min_z:.1f}, {max_z:.1f}] ({max_z-min_z:.0f}m)")
    print(f"Wrote:         {manifest_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
