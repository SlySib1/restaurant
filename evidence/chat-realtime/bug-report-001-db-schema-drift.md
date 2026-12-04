# Bug report 001 — Chat API không tương thích schema database

- **Mức độ:** P1 — chức năng chat không dùng được với database hiện hữu.
- **Trạng thái:** Đã sửa và kiểm chứng live.

## Mô tả

Code trước khi sửa truy vấn bảng snake_case (`chat_rooms`, `chat_messages`, `chat_uploads`) và dùng HTML/field `status`. Database đang lưu lịch sử trong các bảng Prisma legacy `ChatRoom`, `ChatMessage`, `ChatUpload`, với `roomId`, `sequence`, `content` (Quill Delta), `attachedAt`, `cleanupStartedAt`.

## Các bước tái hiện ban đầu

1. Chạy ứng dụng với database đang cấu hình.
2. Mở `/chat` hoặc gọi `GET /api/chat/rooms`.

## Kết quả trước sửa

- API trả HTTP 500, giao diện báo không tải được phòng.
- Database có hai phòng, bốn tin nhắn và một ảnh liên kết; code không đọc được schema đó.
- Không chạy `db push` vì có nguy cơ phá cấu trúc/dữ liệu legacy.

## Sửa đã thực hiện

- Đồng bộ Prisma chat models với bảng/field hiện hữu.
- Đưa API, WebSocket, client và seed về `roomId` + Delta JSON + sequence theo phòng.
- Đổi upload lifecycle sang `attachedAt`/`cleanupStartedAt`; giữ nguyên xác thực ảnh và storage persistent.
- Bảo đảm gửi retry cùng key trả về bản ghi đã commit; broadcast chỉ khi có bản ghi mới.

## Kết quả sau sửa

- `GET /api/chat/rooms`: HTTP 200; trả `general` và `kitchen`.
- `/chat`: HTTP 200; tải được lịch sử.
- `npm test`: 22/22 đạt.
- Live demo: hai tab cùng phòng nhận tin mới, tab phòng khác không nhận.
- Không chạy migration/`db push`; lịch sử và ảnh cũ vẫn còn.

## Bằng chứng và giới hạn

Chi tiết kiểm chứng ở [verification-report-vi.md](./verification-report-vi.md). Restart server và dữ liệu persistence đã kiểm tra qua API/DB; test lỗi DB vẫn chạy bằng mock, reconnect trình duyệt khi mất mạng và video Network panel chưa được xác minh.
