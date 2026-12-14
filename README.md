# Bản đồ 3D Đà Nẵng 20 km² — Tối ưu Streaming LOD (36 ô)

Nhánh độc lập lưu bộ dữ liệu **bản đồ đô thị 3D Đà Nẵng `4,472 m × 4,472 m` (`20 km²`)** đã tối ưu theo cơ chế **LOD (Level of Detail)** để tải mượt trên web (Three.js / WebGL) và dùng chung cho các khối trong dự án NCKH.

## 1. Cấu trúc dữ liệu
- `danang_map/manifest.json`: Tọa độ gốc WGS84 (`16.058021, 108.226705`, `altitude_m: 0`), danh sách 36 ô (`cell_0_0` → `cell_5_5`), bounding box từng ô.
- `danang_map/overview.glb` (`2.72 MB`, `39,427` tam giác): Lớp toàn cảnh nhẹ hiển thị khi camera ở xa (địa hình giảm lưới + Cầu Rồng `landmark_cau_rong` + tòa nhà cao tầng `>= 24m` + công trình nổi bật).
- `danang_map/chunks/cell_*.glb` (36 ô, tổng `53.82 MB`): Lớp chi tiết cận cảnh (100% nhà dân & công trình, địa hình mịn, Cầu Rồng chi tiết `0.45 m`). Chỉ nạp tối đa 6 ô gần camera/tiêu điểm và giữ tối đa 12 ô trong cache VRAM (LRU).
- `danang_map/textures_low/` (36 WebP `256×256`, `0.74 MB`) & `danang_map/textures_high/` (36 WebP `1024×1024`, `12.00 MB`).
- `scripts/convert_multi_zip_to_lod.py`: Script Python gộp 9 file `.zip` MapSpace OBJ (`1..9`) thành bộ GLB LOD chia ô + texture WebP chia sẻ.
- `preview_lod.html`: Trình xem nhanh độc lập bằng trình duyệt.

## 2. Cách chạy xem nhanh (Preview)
```bash
python -m http.server 8090
```
Sau đó mở `http://127.0.0.1:8090/preview_lod.html`.

## 3. Lưu ý nếu nhúng vào Gazebo (Khối 2 PX4 SITL)
1. **Tách `<visual>` và `<collision>`:** Chỉ dùng `overview.glb` (hoặc 1–4 ô quanh tuyến bay) làm `<visual>`, còn `<collision>` giữ mặt phẳng/DEM đơn giản + `<box>` cho nhà cao tầng để không kéo tụt `real_time_factor` làm PX4 mất lock EKF2.
2. **Đổi trục Y-up → Z-up ENU:** `overview.glb` và `chunks/*.glb` đang theo chuẩn **Y-up** (glTF/Three.js); khi đưa vào SDF Gazebo cần xoay `+90°` quanh trục X hoặc xuất lại sang `.glb`/`.dae` Z-up, đồng thời chỉnh `<spherical_coordinates>` về đúng `(16.058021, 108.226705, 0)`.
3. **Texture:** Nên chuyển texture `.webp` sang `.png`/`.jpg` nhúng trực tiếp trong `.glb`/`.dae` để OGRE2 trong Gazebo trên Ubuntu Linux nạp ổn định.
