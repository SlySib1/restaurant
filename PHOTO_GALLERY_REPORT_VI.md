# BÁO CÁO KIỂM THỬ NGHIỆM THU
## Photo Gallery end-to-end

**Ngày kiểm thử:** 27/11/2026  
**Kết quả:** ĐẠT  
**Phạm vi:** Upload nhiều ảnh, kiểm tra file ảnh, metadata và variant, GET media, restart server, chỉnh sửa phiên bản, xóa và dọn file.

## 1. Tóm tắt kết quả

- Unit test: **3/3 đạt**, không có test thất bại.
- Upload multipart 5 file: **2 ảnh được lưu, 3 file bị từ chối đúng theo từng file**.
- Kiểm tra giới hạn pixel: ảnh 50 megapixel bị từ chối.
- Ảnh JPEG có EXIF orientation/GPS được chuẩn hóa đúng hướng; file đầu ra không còn EXIF.
- Media có `Content-Type` và `Cache-Control` phù hợp; dữ liệu và URL media hoạt động sau khi restart server.
- Chỉnh sửa tạo version mới; xóa ảnh dọn metadata và file.
- Mô phỏng lỗi ghi DB sau khi lưu file xác nhận file mới được dọn.

## 2. Môi trường và an toàn dữ liệu

Kiểm thử HTTP được chạy trên schema PostgreSQL cô lập `restaurant_gallery_test_20261127_233742` và thư mục lưu ảnh tạm. Không chạy `db push` trên schema `public`. Sau khi thu thập kết quả, schema kiểm thử và thư mục tạm được xóa. Số dòng dữ liệu trong schema `public` trước và sau kiểm thử không thay đổi.

Ảnh kiểm thử được sinh tổng hợp trong lúc chạy, gồm JPEG có orientation 6 và GPS EXIF, PNG, file giả đổi đuôi, JPEG bị cắt bytes, ảnh vượt giới hạn 10 MiB và ảnh 50 megapixel. Không có thông tin xác thực thật trong báo cáo.

## 3. Bằng chứng upload multipart và kết quả từng file

**Request:** `POST /api/photos`  
**Content-Type:** `multipart/form-data`  
**Số file:** 5  
**HTTP status:** `200`

**Ảnh minh chứng 1 — multipart và kết quả riêng từng file**  
*Hình tổng hợp từ log E2E đã chạy; không phải ảnh chụp trực tiếp từ DevTools.*

![Bằng chứng multipart và kết quả cho từng ảnh](evidence/photo-gallery/01-multipart-response.png)

| Tên file | Kết quả | Mã kết quả | Variant được tạo |
|---|---|---|---|
| `gps-orientation.jpg` | Chấp nhận | `SAVED` | 480, 900 px |
| `wide.png` | Chấp nhận | `SAVED` | 480, 960, 1600 px |
| `fake.jpg` | Từ chối | `INVALID_IMAGE` | Không có |
| `truncated.jpg` | Từ chối | `PHOTO_SAVE_FAILED` | Không có |
| `over-10mb.jpg` | Từ chối | `FILE_TOO_LARGE` | Không có |

Ảnh vượt ngưỡng pixel được gửi trong request riêng: `over-40mp.png` (10000 × 5000). Server trả HTTP `200` với kết quả cho file là `IMAGE_PIXEL_LIMIT`; không lưu ảnh này.

## 4. Bằng chứng truy vấn Photo và PhotoVariant

Ngay sau upload, cơ sở dữ liệu kiểm thử chỉ có hai ảnh hợp lệ. Các giá trị lưu trong cột storage key là đường dẫn tương đối, không phải đường dẫn tuyệt đối của máy.

**Ảnh minh chứng 2 — dữ liệu Photo, PhotoVariant và storage key**

![Bằng chứng truy vấn Photo và PhotoVariant](evidence/photo-gallery/02-photo-db-keys.png)

### Photo

| Photo ID | Tiêu đề | Version hiện tại | Kích thước | Source key |
|---|---|---:|---|---|
| `62f7811c-d3ee-4b64-8f65-7ce606b86018` | `gps-orientation` | 1 | 900 × 1700 | `photos/62f7811c-d3ee-4b64-8f65-7ce606b86018/source.webp` |
| `a9343802-7fd1-4cc8-8d1f-dcadf856ed48` | `wide` | 1 | 1700 × 900 | `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/source.webp` |

### PhotoVariant

| Photo ID | Version | Kích thước | Storage key |
|---|---:|---:|---|
| `62f7811c-d3ee-4b64-8f65-7ce606b86018` | 1 | 480 × 907 | `photos/62f7811c-d3ee-4b64-8f65-7ce606b86018/v1/480.webp` |
| `62f7811c-d3ee-4b64-8f65-7ce606b86018` | 1 | 900 × 1700 | `photos/62f7811c-d3ee-4b64-8f65-7ce606b86018/v1/900.webp` |
| `a9343802-7fd1-4cc8-8d1f-dcadf856ed48` | 1 | 480 × 254 | `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/480.webp` |
| `a9343802-7fd1-4cc8-8d1f-dcadf856ed48` | 1 | 960 × 508 | `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/960.webp` |
| `a9343802-7fd1-4cc8-8d1f-dcadf856ed48` | 1 | 1600 × 847 | `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/1600.webp` |

## 5. Bằng chứng GET media và restart

| Request | HTTP | Content-Type | Cache-Control |
|---|---:|---|---|
| `GET /media/photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/480.webp` | 200 | `image/webp` | `public, max-age=31536000, immutable` |
| `GET /media/photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/1600.webp` | 200 | `image/webp` | `public, max-age=31536000, immutable` |

**Ảnh minh chứng 3 — GET media, restart và thuộc tính ảnh responsive**

![Bằng chứng media, restart và responsive markup](evidence/photo-gallery/03-media-restart-responsive.png)

Sau khi dừng và khởi động lại web server:

- `GET /api/photos` trả HTTP `200`, gallery còn đủ 2 ảnh.
- `GET /media/photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v1/960.webp` trả HTTP `200`.

Ảnh JPEG đầu vào có orientation 6 và EXIF. Ảnh nguồn sau xử lý là WebP kích thước 900 × 1700, đã áp dụng đúng hướng và không còn EXIF/GPS.

## 6. Bằng chứng hiển thị responsive

Đã kiểm tra markup gallery trong `public/js/spa.js`: ảnh có `srcset`, `sizes`, `width`, `height`, `alt`, `loading="lazy"` và `decoding="async"`. Ảnh PNG kiểm thử có các variant 480, 960 và 1600 px để trình duyệt chọn kích thước phù hợp.

## 7. Bằng chứng chỉnh sửa, xóa và xử lý lỗi

- Chỉnh sửa PNG từ ảnh nguồn đã chuẩn hóa, crop `[0, 0, 1600, 800]`, xoay 90 độ và lật ngang; server công bố `currentVersion = 2`.
- Variant version 2 được lưu dưới tiền tố `photos/a9343802-7fd1-4cc8-8d1f-dcadf856ed48/v2/`: 480 × 960 và 800 × 1600.
- Cả 3 file variant version 1 cũ được xóa sau khi version 2 được công bố.
- Xóa ảnh JPEG trả HTTP `200`, xóa bản ghi Photo, file source và 2 variant; hàng đợi cleanup rỗng.
- Mô phỏng lỗi DB bằng constraint từ chối ghi trong schema cô lập sau bước tạo file. Upload trả `PHOTO_SAVE_FAILED`; số file trong storage là 3 trước và sau lỗi; hàng đợi cleanup rỗng.

**Ảnh minh chứng 4 — file giả, ảnh thiếu bytes, giới hạn và trạng thái cleanup**

![Bằng chứng từ chối file lỗi và kết quả cleanup](evidence/photo-gallery/04-negative-cleanup.png)

**Ảnh minh chứng 5 — version chỉnh sửa và cấu hình storage mẫu**

![Bằng chứng chỉnh sửa version và PHOTO_STORAGE_DIR](evidence/photo-gallery/05-edit-storage-config.png)

### Trạng thái sau dọn dẹp

| Hạng mục | Kết quả |
|---|---:|
| Photo trong schema kiểm thử | 0 |
| PhotoVariant trong schema kiểm thử | 0 |
| Bản ghi cleanup đang chờ | 0 |
| File còn trong storage tạm | 0 |
| Schema kiểm thử | Đã xóa |
| Constraint mô phỏng lỗi | Đã xóa |

## 8. Cấu hình mẫu storage

Cấu hình mẫu không chứa credential thật, nằm trong `.env.example`:

```dotenv
# Example local storage path; use a persistent volume path in deployments.
PHOTO_STORAGE_DIR=./var/photo-storage
```

Khi triển khai, cần trỏ `PHOTO_STORAGE_DIR` tới thư mục hoặc persistent volume có quyền ghi và tồn tại xuyên suốt các lần restart.

## 9. Lệnh kiểm thử

```powershell
npm.cmd test
```

Kết quả: 3 test đạt, 0 thất bại. Đã chạy thêm `node --check` cho các file JavaScript liên quan.

## 10. Repository

Mã nguồn dự án: https://github.com/SlySib1/restaurant
