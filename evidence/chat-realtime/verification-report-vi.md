# Báo cáo kiểm chứng Chat Realtime

Ngày kiểm tra: 2026-12-04. Phạm vi: code, test, database PostgreSQL đang cấu hình, kho ảnh persistent và giao diện chạy local.

## Kết luận

Đã đồng bộ ứng dụng theo phương án được chọn: `ws` + Quill Delta + PostgreSQL/Prisma + ảnh trong persistent storage hiện có + cursor `sequence` theo phòng và idempotency key. Code tương thích với schema đang lưu lịch sử chat; API live trả HTTP 200 và giao diện hoạt động. Không chạy migration, `db push` hoặc xóa dữ liệu.

## Quyết định và đối chiếu phương án

| Hạng mục | Quyết định triển khai | Đối chiếu |
|---|---|---|
| Realtime | `ws@8.23.1`, join/leave và broadcast theo `roomId` | Giữ `ws` đã có trong dự án; không thêm Socket.IO |
| Nội dung | Quill `2.0.2` (BSD-3-Clause), lưu Delta JSON | Khớp dữ liệu Delta đang có; server chỉ giữ text, `bold`, `italic`, danh sách và link HTTP(S) |
| Database | PostgreSQL/Prisma; `ChatRoom.lastSequence` và `ChatMessage.sequence` là sequence riêng từng phòng | Dùng nguyên các bảng legacy `ChatRoom`, `ChatMessage`, `ChatUpload`; không phá lịch sử |
| Idempotency | UUID `clientMessageId`, unique theo `(roomId, clientMessageId)` | Retry nội dung giống trả lại bản ghi cũ; cùng key nhưng nội dung khác bị từ chối |
| Ảnh | JPEG/PNG/WebP được giải mã bằng Sharp, chuẩn hóa thành WebP trong `PHOTO_STORAGE_DIR/chat` | Giới hạn 5 MB và 20 triệu pixel; DB giữ metadata/storage key |
| Upload pending | `attachedAt` / `cleanupStartedAt`, hết hạn sau 20 phút, dọn mỗi 5 phút | Tương thích schema DB; kiểm tra ảnh trong transaction trước khi tạo tin |
| Đồng bộ | API phân trang `after`/`before`/`through`; client lưu cursor theo room ID | Khi join/reconnect, bù sequence và khử trùng theo sequence + client key |

Seed giữ hai phòng đã tồn tại là `general` và `kitchen`, để bảo toàn lịch sử hiện có.

## Kiểm tra yêu cầu và kết quả

| Yêu cầu | Kết quả |
|---|---|
| Ít nhất hai phòng, lịch sử độc lập, bền qua reload/restart | DB có 2 phòng. UI reload và join lại đọc được lịch sử; restart máy chủ rồi API/DB vẫn giữ `general` 4 tin, `kitchen` 1 tin |
| Nhiều tab cùng phòng nhận tin, phòng khác không nhận | Kiểm tra live bằng 3 tab: 2 tab `general`, 1 tab `kitchen`; tin live xuất hiện ở cả hai tab `general`, không xuất hiện ở `kitchen` |
| Đoạn văn, đậm, nghiêng, danh sách, liên kết | Quill cấu hình đúng các format; Delta sanitizer có test cho format và loại link `javascript:` |
| Hiển thị nội dung an toàn | Nội dung dựng bằng DOM/text node, không chèn HTML do người dùng cung cấp; test Delta và UI cũ có chuỗi `<script>` hiển thị như văn bản, không thực thi |
| Tối đa một ảnh; giữ nháp khi upload lỗi | API nhận một file/request; UI chỉ xóa draft sau ACK. Có unit test giả ảnh; kiểm thử giữ nháp trong browser khi upload lỗi chưa hoàn tất |
| Lưu DB trước khi broadcast; retry không tạo bản ghi trùng | Transaction ghi tin + cập nhật sequence trước broadcast; test mock bao gồm DB lỗi và retry. Duplicate retry không broadcast lại |
| Chỉ gửi/nhận trong phòng đã join | WebSocket kiểm tra membership và `roomId`; test cùng/khác phòng, leave và gửi chéo phòng |
| Server xác thực ảnh và làm sạch nội dung | Magic bytes + giải mã/chuẩn hóa Sharp; test PNG giả, payload lỗi, Delta embeds và link không an toàn |

## Bằng chứng quan sát được

- `npm run prisma -- generate`: thành công.
- `npm test`: **22/22 test đạt**.
- `npm run chat:demo-seed`: tạo 4 tin demo cùng 1 ảnh; chạy lần hai trả `created=false` cho cả bốn tin, không nhân bản dữ liệu.
- Live `GET /api/chat/rooms`: HTTP 200, trả `general` và `kitchen`; trang `/chat`: HTTP 200.
- UI: hai tab cùng phòng nhận `LIVE-DEMO 2026-12-04T10:40:49.900Z same-room realtime`; tab `kitchen` không nhận. Sau reload và join lại, lịch sử được tải lại.
- Database sau khi nạp bộ dữ liệu bằng chứng: `general` có 7 tin / `lastSequence=7`, `kitchen` có 2 tin / `lastSequence=2`; gồm một tin `LIVE-DEMO` đã gửi từ giao diện.
- Dataset seed dùng 4 idempotency key cố định: ba tin ở `general`, một tin ở `kitchen`. API lịch sử trả đủ 3 marker cho `general`, 1 marker cho `kitchen`.
- Nội dung mẫu chứa chuỗi `<script>` dưới dạng text; `javascript:` không còn trong Delta đã lưu. Test UI renderer dùng text node, không thực thi chuỗi HTML.
- Có hai ảnh attached; ảnh cũ **76 byte** và ảnh seed **84 byte**, đều khớp giữa database và file WebP trên đĩa. Media endpoint ảnh seed trả HTTP 200.
- Đã restart server sau khi nạp dataset: API trả HTTP 200; số tin/sequence giữ nguyên; cả hai ảnh vẫn tồn tại và kích thước khớp.
- Không có migration hoặc `db push`. Hướng dẫn quay/đối chiếu nằm ở [manual-evidence-runbook-vi.md](./manual-evidence-runbook-vi.md).

## Sự cố và giới hạn còn lại

- Bug schema drift ban đầu (API tìm bảng snake_case thay vì `ChatRoom`/`ChatMessage`/`ChatUpload`) đã được sửa; chi tiết ở [bug-report-001-db-schema-drift.md](./bug-report-001-db-schema-drift.md).
- Test DB lỗi là test mock; chưa cố ý gây lỗi ghi trên database live.
- Thử `setOffline(true)` trên browser automation không làm WebSocket hiện có chuyển sang trạng thái mất kết nối; vì vậy tình huống mất mạng thật và đồng bộ phần bỏ lỡ chưa được xác nhận E2E.
- Persistence sau restart đã được xác nhận qua API/database/storage; trình duyệt tự reconnect qua lần restart chưa được xác minh.
- Chưa có video đạt yêu cầu hoặc bản quay có Network panel. Browser automation không cung cấp file video; cửa sổ recorder không xuất hiện trong cửa sổ desktop có thể điều khiển, nên không thể tạo bản ghi trung thực trong lượt này. Live browser/API/DB checks không thay thế video và Network panel được yêu cầu.
- Upload ảnh mới và lỗi upload chưa được chạy end-to-end trên browser. Ảnh live hiện có đã được đối chiếu DB/kho lưu trữ; xác thực ảnh giả được kiểm ở unit/API test.
- Không có đăng nhập/phân quyền, quản lý phòng động, presence, sửa/xóa tin hoặc nhiều ảnh mỗi tin — ngoài phạm vi đề bài.
- File lưu trên local persistent storage; nhiều instance cần object storage dùng chung.
