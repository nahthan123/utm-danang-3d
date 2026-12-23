#!/usr/bin/env python3
"""
Synthesize seamless X-aligned satellite bridge textures for the `m_0..m_5` seam strip
in both `chunks/m_*.glb` and `overview.glb`.

Root cause fixed:
  The older 20 km² seam strip (`m_0..m_5`) has its column X-boundaries offset from `s_0_*`
  (e.g. `m_3` covers X in [-405.4, 339.6], `n_5_3` covers [-346.2, 398.8], while `s_0_2`
  covers [-382.5, 362.5]). Simple per-column averaging mixed Han River water with east-bank
  buildings, producing a bright grey/beige horizontal band across the river south of Cầu Rồng.

Fix:
  1. Sample two continuous 1D world-X satellite edge strips across the entire map width:
       - North edge strip from `n_5_0..n_5_5.glb` (10 px deep along south border `z = maxZ`)
       - South edge strip from `s_0_0..s_0_5.glb` (10 px deep along north border `z = minZ`)
  2. For each `m_{col}` terrain primitive (in `chunks/m_{col}.glb` and `overview.glb`), fit the
     exact linear UV -> world (x, z) mapping, synthesize a smoothstep-blended bridge JPEG matching
     the exact world X at every pixel (river meets river, streets meet streets, buildings meet buildings),
     and embed/bind it as a glTF `baseColorTexture` with LINEAR + CLAMP_TO_EDGE filtering.
"""

from __future__ import annotations

import io
import json
import os
import struct
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import build_danang_40km2_lod as base  # noqa: E402

OUT_DIR = base.OUT_DIR
CHUNKS_DIR = OUT_DIR / "chunks"

X_MIN = -2700
X_MAX = 2700
STRIP_LEN = X_MAX - X_MIN + 1
Z_NORTH_REF = -142.7
Z_SOUTH_REF = 145.9
EDGE_DEPTH_PX = 10

CLAMP_TO_EDGE = 33071
LINEAR_FILTER = 9729


def fit_linear(a: np.ndarray, b: np.ndarray) -> Tuple[float, float]:
    """Fit b = slope * a + intercept via least squares."""
    a64 = a.astype(np.float64)
    b64 = b.astype(np.float64)
    if np.ptp(a64) < 1e-6:
        return 0.0, float(np.mean(b64))
    slope, intercept = np.polyfit(a64, b64, 1)
    return float(slope), float(intercept)


def decode_material_image(gltf: Dict[str, Any], bin_data: bytes, mat_idx: int) -> Optional[np.ndarray]:
    mats = gltf.get("materials", [])
    if mat_idx < 0 or mat_idx >= len(mats):
        return None
    pbr = mats[mat_idx].get("pbrMetallicRoughness", {})
    tref = pbr.get("baseColorTexture")
    if not tref or "index" not in tref:
        return None
    tex = gltf.get("textures", [])[tref["index"]]
    img_idx = tex.get("source")
    if img_idx is None:
        return None
    img = gltf["images"][img_idx]
    bv = gltf["bufferViews"][img["bufferView"]]
    raw = bin_data[bv.get("byteOffset", 0) : bv.get("byteOffset", 0) + bv["byteLength"]]
    im = Image.open(io.BytesIO(raw)).convert("RGB")
    return np.asarray(im, dtype=np.float32)


def sample_edge_strip(tile_names: List[str], edge: str) -> np.ndarray:
    """
    Build a continuous (STRIP_LEN, 3) float32 RGB array across world X in [X_MIN, X_MAX].
    edge == 'south' samples inside z = maxZ (for north neighbor row n_5_*).
    edge == 'north' samples inside z = minZ (for south neighbor row s_0_*).
    """
    acc = np.zeros((STRIP_LEN, 3), dtype=np.float64)
    cnt = np.zeros(STRIP_LEN, dtype=np.float64)

    for fn in tile_names:
        fp = CHUNKS_DIR / fn
        if not fp.exists():
            continue
        gltf, bin_data = base.read_glb(fp)
        mats = gltf.get("materials", [])
        for mesh in gltf.get("meshes", []):
            for prim in mesh.get("primitives", []):
                mi = prim.get("material")
                if mi is None or mi >= len(mats):
                    continue
                mname = (mats[mi].get("name") or "").lower()
                if not mname.startswith("aerial_"):
                    continue
                if "POSITION" not in prim.get("attributes", {}) or "TEXCOORD_0" not in prim["attributes"]:
                    continue
                arr = decode_material_image(gltf, bin_data, mi)
                if arr is None:
                    continue
                pos = base.read_accessor(gltf, bin_data, prim["attributes"]["POSITION"])
                uv = base.read_accessor(gltf, bin_data, prim["attributes"]["TEXCOORD_0"])
                if len(pos) < 3:
                    continue

                h, w, _ = arr.shape
                xs = pos[:, 0]
                zs = pos[:, 2]
                us = uv[:, 0]
                vs = uv[:, 1]

                # Fit u = au*x + bu, v = av*z + bv
                au, bu = fit_linear(xs, us)
                av, bv = fit_linear(zs, vs)
                if abs(au) < 1e-8 or abs(av) < 1e-8:
                    continue

                z_edge = float(zs.max()) if edge == "south" else float(zs.min())
                v_edge = av * z_edge + bv
                py_center = int(np.clip(round(v_edge * (h - 1)), 0, h - 1))

                # Step inward away from the border
                if py_center >= h // 2:
                    py0 = max(0, py_center - EDGE_DEPTH_PX + 1)
                    py1 = py_center + 1
                else:
                    py0 = py_center
                    py1 = min(h, py_center + EDGE_DEPTH_PX)

                x0 = max(X_MIN, int(np.ceil(float(xs.min()))))
                x1 = min(X_MAX, int(np.floor(float(xs.max()))))
                if x1 < x0:
                    continue

                world_x = np.arange(x0, x1 + 1, dtype=np.float64)
                u_vals = au * world_x + bu
                px_vals = np.clip(np.rint(u_vals * (w - 1)).astype(np.int32), 0, w - 1)
                cols_rgb = arr[py0:py1, px_vals, :].mean(axis=0)  # (N, 3)

                idx = (x0 - X_MIN)
                n = len(world_x)
                acc[idx : idx + n] += cols_rgb
                cnt[idx : idx + n] += 1.0
                # Use only the primary aerial terrain primitive per tile
                break
            else:
                continue
            break

    valid = cnt > 0
    if not np.any(valid):
        raise RuntimeError(f"No valid aerial pixels sampled for {edge} edge strip")

    strip = np.zeros((STRIP_LEN, 3), dtype=np.float32)
    strip[valid] = (acc[valid] / cnt[valid, None]).astype(np.float32)

    # Nearest-neighbor fill for any small gaps across X
    valid_idx = np.flatnonzero(valid)
    missing_idx = np.flatnonzero(~valid)
    if len(missing_idx) > 0:
        for ch in range(3):
            strip[missing_idx, ch] = np.interp(missing_idx, valid_idx, strip[valid_idx, ch])

    # Mild horizontal smoothing (radius 2 px ~ 5 m) to suppress single-pixel roof spikes
    kernel = np.array([1.0, 2.0, 3.0, 2.0, 1.0], dtype=np.float32)
    kernel /= kernel.sum()
    for ch in range(3):
        padded = np.pad(strip[:, ch], 2, mode="edge")
        strip[:, ch] = np.convolve(padded, kernel, mode="valid")

    return np.clip(strip, 0.0, 255.0)


def synthesize_bridge_jpeg(
    north_strip: np.ndarray,
    south_strip: np.ndarray,
    pos: np.ndarray,
    uv: np.ndarray,
    size: int = 256,
    quality: int = 88,
) -> bytes:
    """Create a (size x size) JPEG seamlessly blending north_strip -> south_strip across exact (x, z)."""
    xs = pos[:, 0]
    zs = pos[:, 2]
    us = uv[:, 0]
    vs = uv[:, 1]

    ax, bx = fit_linear(us, xs)
    az, bz = fit_linear(vs, zs)

    u_grid = np.linspace(0.0, 1.0, size, dtype=np.float64)[None, :]  # (1, W)
    v_grid = np.linspace(0.0, 1.0, size, dtype=np.float64)[:, None]  # (H, 1)

    wx = ax * u_grid + bx  # (1, W)
    wz = az * v_grid + bz  # (H, 1)

    xi = np.clip(np.rint(wx - X_MIN).astype(np.int32), 0, STRIP_LEN - 1)[0]  # (W,)
    n_row = north_strip[xi][None, :, :]  # (1, W, 3)
    s_row = south_strip[xi][None, :, :]  # (1, W, 3)

    t = np.clip((wz - Z_NORTH_REF) / (Z_SOUTH_REF - Z_NORTH_REF), 0.0, 1.0)
    ts = (t * t * (3.0 - 2.0 * t))[:, :, None].astype(np.float32)  # (H, 1, 1)

    rgb = np.clip((1.0 - ts) * n_row + ts * s_row, 0.0, 255.0).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def embed_texture_in_glb(
    gltf: Dict[str, Any],
    bin_buf: bytearray,
    mat_idx: int,
    jpeg_bytes: bytes,
    tag: str,
) -> None:
    """Append JPEG bytes into bin_buf and bind as baseColorTexture on materials[mat_idx]."""
    # Ensure 4-byte alignment
    pad = (4 - (len(bin_buf) % 4)) % 4
    if pad:
        bin_buf.extend(b"\x00" * pad)

    byte_offset = len(bin_buf)
    bin_buf.extend(jpeg_bytes)

    bvs = gltf.setdefault("bufferViews", [])
    bv_idx = len(bvs)
    bvs.append(
        {
            "buffer": 0,
            "byteOffset": byte_offset,
            "byteLength": len(jpeg_bytes),
        }
    )

    imgs = gltf.setdefault("images", [])
    img_idx = len(imgs)
    imgs.append(
        {
            "bufferView": bv_idx,
            "mimeType": "image/jpeg",
            "name": tag,
        }
    )

    samplers = gltf.setdefault("samplers", [])
    sampler_idx = None
    for si, sp in enumerate(samplers):
        if (
            sp.get("magFilter") == LINEAR_FILTER
            and sp.get("minFilter") == LINEAR_FILTER
            and sp.get("wrapS") == CLAMP_TO_EDGE
            and sp.get("wrapT") == CLAMP_TO_EDGE
        ):
            sampler_idx = si
            break
    if sampler_idx is None:
        sampler_idx = len(samplers)
        samplers.append(
            {
                "magFilter": LINEAR_FILTER,
                "minFilter": LINEAR_FILTER,
                "wrapS": CLAMP_TO_EDGE,
                "wrapT": CLAMP_TO_EDGE,
            }
        )

    texs = gltf.setdefault("textures", [])
    tex_idx = len(texs)
    texs.append(
        {
            "sampler": sampler_idx,
            "source": img_idx,
            "name": tag,
        }
    )

    mat = gltf["materials"][mat_idx]
    mat["pbrMetallicRoughness"] = {
        "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
        "baseColorTexture": {"index": tex_idx},
        "roughnessFactor": 0.92,
        "metallicFactor": 0.0,
    }
    mat.setdefault("extras", {})["seam_bridge"] = tag


def write_glb_update(path: Path, gltf: Dict[str, Any], bin_buf: bytearray) -> None:
    if gltf.get("buffers"):
        gltf["buffers"][0]["byteLength"] = len(bin_buf)
    bin_bytes = bytes(bin_buf)
    pad_bin = (4 - (len(bin_bytes) % 4)) % 4
    if pad_bin:
        bin_bytes += b"\x00" * pad_bin
        if gltf.get("buffers"):
            gltf["buffers"][0]["byteLength"] = len(bin_bytes)

    json_bytes = json.dumps(gltf, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    pad_json = (4 - (len(json_bytes) % 4)) % 4
    if pad_json:
        json_bytes += b" " * pad_json

    tmp = path.with_suffix(".glb.tmp")
    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_bytes)
    with tmp.open("wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total_len))
        f.write(struct.pack("<I4s", len(json_bytes), b"JSON"))
        f.write(json_bytes)
        f.write(struct.pack("<I4s", len(bin_bytes), b"BIN\x00"))
        f.write(bin_bytes)
    os.replace(tmp, path)


def patch_chunk(col: int, north_strip: np.ndarray, south_strip: np.ndarray) -> int:
    fp = CHUNKS_DIR / f"m_{col}.glb"
    if not fp.exists():
        return 0
    gltf, bin_data = base.read_glb(fp)
    bin_buf = bytearray(bin_data)
    mats = gltf.get("materials", [])
    updated = 0

    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            mi = prim.get("material")
            if mi is None or mi >= len(mats):
                continue
            mat = mats[mi]
            mname = (mat.get("name") or "").lower()
            if not mname.startswith("aerial_"):
                continue
            if "POSITION" not in prim.get("attributes", {}) or "TEXCOORD_0" not in prim["attributes"]:
                continue
            if mat.get("extras", {}).get("seam_bridge"):
                # Already synthesized; avoid duplicating bytes in BIN on re-runs
                continue
            pos = base.read_accessor(gltf, bin_data, prim["attributes"]["POSITION"])
            uv = base.read_accessor(gltf, bin_data, prim["attributes"]["TEXCOORD_0"])
            jpeg = synthesize_bridge_jpeg(north_strip, south_strip, pos, uv, size=256, quality=88)
            embed_texture_in_glb(gltf, bin_buf, mi, jpeg, f"seam_bridge_m_{col}")
            print(f"  [chunk] m_{col}.glb mat={mi} ({mat.get('name')}): +{len(jpeg)/1024:.1f} KB bridge JPEG")
            updated += 1

    if updated:
        write_glb_update(fp, gltf, bin_buf)
    return updated


def patch_overview(north_strip: np.ndarray, south_strip: np.ndarray) -> int:
    ov_path = OUT_DIR / "overview.glb"
    gltf, bin_data = base.read_glb(ov_path)
    bin_buf = bytearray(bin_data)
    nodes = gltf.get("nodes", [])
    meshes = gltf.get("meshes", [])
    mats = gltf.get("materials", [])
    updated = 0

    for nd in nodes:
        nm = nd.get("name", "")
        if not nm.startswith("m_") or "mesh" not in nd:
            continue
        try:
            col = int(nm.split("_", 1)[1])
        except ValueError:
            continue
        for prim in meshes[nd["mesh"]].get("primitives", []):
            mi = prim.get("material")
            if mi is None or mi >= len(mats):
                continue
            mat = mats[mi]
            mname = (mat.get("name") or "").lower()
            if not (mname.startswith("aerial_") or mname == "sky_seam_0"):
                continue
            if "POSITION" not in prim.get("attributes", {}) or "TEXCOORD_0" not in prim["attributes"]:
                continue
            if mat.get("extras", {}).get("seam_bridge"):
                continue
            pos = base.read_accessor(gltf, bin_data, prim["attributes"]["POSITION"])
            uv = base.read_accessor(gltf, bin_data, prim["attributes"]["TEXCOORD_0"])
            jpeg = synthesize_bridge_jpeg(north_strip, south_strip, pos, uv, size=128, quality=85)
            embed_texture_in_glb(gltf, bin_buf, mi, jpeg, f"seam_bridge_ov_m_{col}")
            print(f"  [overview] {nm} mat={mi} ({mat.get('name')}): +{len(jpeg)/1024:.1f} KB bridge JPEG")
            updated += 1

    if updated:
        write_glb_update(ov_path, gltf, bin_buf)
    return updated


def main() -> int:
    print("Sampling continuous North edge (n_5_0..n_5_5, z=maxZ)...")
    north_strip = sample_edge_strip([f"n_5_{c}.glb" for c in range(6)], edge="south")
    print("Sampling continuous South edge (s_0_0..s_0_5, z=minZ)...")
    south_strip = sample_edge_strip([f"s_0_{c}.glb" for c in range(6)], edge="north")

    # Sanity print over Han River band (~ X in [-250, 200])
    r0, r1 = (-200 - X_MIN), (150 - X_MIN)
    print(f"  Han River avg RGB: north={north_strip[r0:r1].mean(axis=0).round(1)} south={south_strip[r0:r1].mean(axis=0).round(1)}")

    c_upd = 0
    for col in range(6):
        c_upd += patch_chunk(col, north_strip, south_strip)

    ov_upd = patch_overview(north_strip, south_strip)
    ov_mb = (OUT_DIR / "overview.glb").stat().st_size / 1048576
    print(f"Done! Embedded {c_upd} chunk bridge textures + {ov_upd} overview bridge textures (overview.glb = {ov_mb:.2f} MB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
