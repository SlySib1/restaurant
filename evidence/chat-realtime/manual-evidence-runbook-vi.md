# Hướng dẫn quay và đối chiếu bằng chứng Chat Realtime

Runbook này tạo một bộ dữ liệu demo có thể nạp lại an toàn, sau đó hướng dẫn quay video và kiểm tra UI, PostgreSQL, kho ảnh. Script không xóa hoặc sửa tin nhắn hiện có; có thể chạy lại mà không tạo bản ghi trùng.

## 1. Nạp bộ dữ liệu demo

Từ thư mục gốc repository, chạy:

```powershell
npm run chat:demo-seed
```

Script thêm 4 tin nhắn có khóa idempotency cố định:

| Marker | Phòng | Nội dung kiểm chứng |
|---|---|---|
| `EVIDENCE-DEMO-01` | `general` | Đậm, nghiêng, danh sách và link HTTPS |
| `EVIDENCE-DEMO-02` | `general` | Chuỗi `<script>` dạng văn bản và link `javascript:` cần bị loại |
| `EVIDENCE-DEMO-03` | `general` | Ảnh PNG được xác thực và chuẩn hóa thành WebP |
| `EVIDENCE-DEMO-04` | `kitchen` | Tin chỉ xuất hiện trong phòng kitchen |

Kết quả lệnh hiển thị sequence, `clientMessageId`, URL ảnh, đường dẫn file và kích thước DB/file. Không đưa thông tin kết nối hoặc credentials vào ảnh/video.

## 2. Chuẩn bị trình duyệt và video

1. Chạy ứng dụng trên cổng 3999. Nếu đang có server cũ, dừng bằng `Ctrl+C`, sau đó:

   ```powershell
   $env:PORT='3999'
   npm start
   ```

2. Mở `http://127.0.0.1:3999/chat` trong ba tab:
   - Tab A: tên `Demo A`, phòng `general`.
   - Tab B: tên `Demo B`, phòng `general`.
   - Tab C: tên `Demo C`, phòng `kitchen`.
3. Mở DevTools bằng `F12` ở tab A, chọn **Network**, bật **Preserve log**. Kiểm tra request lịch sử `/api/chat/rooms/.../messages` và kết nối `WS` `/ws/chat`; chọn WebSocket để xem Frames.
4. Bắt đầu quay màn hình trước khi chạy các bước dưới đây. Giữ Network panel mở và không quay credentials, `.env`, hay dữ liệu cá nhân.

## 3. Kịch bản video nhiều tab

1. Trong tab A gửi một tin mới với marker dễ nhận diện, ví dụ `VIDEO-RUN-2026-12-04-01`.
2. Xác nhận tin hiện ngay ở tab B; tab C không nhận tin đó.
3. Reload tab B, nhập lại tên/chọn `general`, vào phòng và xác nhận lịch sử tải lại có marker trên.
4. Thử đồng bộ khi ngắt mạng:
   - Trong DevTools tab B, đặt Network conditions thành **Offline**.
   - Khi tab A vẫn online, gửi `VIDEO-RUN-...-OFFLINE`.
   - Đặt tab B về **Online**, chờ trạng thái kết nối lại và xác nhận tin xuất hiện đúng một lần.
   - Nếu chế độ Offline không làm WebSocket đóng, ghi nhận đúng giới hạn đó trong video/báo cáo; không tuyên bố reconnect đã được kiểm chứng.
5. Khởi động lại máy chủ:
   - Dừng terminal đang chạy bằng `Ctrl+C`.
   - Chạy lại `$env:PORT='3999'; npm start`.
   - Chờ WebSocket reconnect; xác nhận history vẫn còn và tab khác phòng không nhận tin.
6. Dừng quay, lưu file vào `evidence/chat-realtime/video-chat-demo.mp4`.

Các tin gửi trong kịch bản video sẽ được lưu vĩnh viễn trong DB. Dùng marker duy nhất và ghi lại marker trong báo cáo để đối chiếu.

## 4. Đối chiếu database và tệp ảnh

Lấy các UUID `clientMessageId` trong output `chat:demo-seed`, rồi chạy truy vấn chỉ đọc trong psql/Supabase SQL Editor:

```sql
SELECT
  r.slug,
  m.sequence,
  m."clientMessageId",
  m."senderName",
  m.content,
  m."imageUploadId",
  u."storageKey",
  u."mimeType",
  u."byteSize",
  u."attachedAt"
FROM "ChatRoom" AS r
JOIN "ChatMessage" AS m ON m."roomId" = r.id
LEFT JOIN "ChatUpload" AS u ON u.id = m."imageUploadId"
WHERE m."clientMessageId" IN (
  'a0000000-0000-4000-8000-000000000001',
  'a0000000-0000-4000-8000-000000000002',
  'a0000000-0000-4000-8000-000000000003',
  'a0000000-0000-4000-8000-000000000004'
)
ORDER BY r.slug, m.sequence;
```

Với ảnh, dùng đường dẫn `filePath` từ output seed để kiểm tra kích thước trên Windows:

```powershell
Get-Item '<filePath từ output>' | Select-Object FullName, Length
```

Đối chiếu `Length` với `u."byteSize"`; `mimeType` phải là `image/webp`, và `storageKey` nằm dưới `chat/`.

## 5. Kiểm tra dữ liệu lỗi/mã độc và bug report

Chạy các test tập trung:

```powershell
node --test test/chat-content.test.js test/chat-router.test.js test/chat-storage.test.js test/chat-messages.test.js test/chat-websocket.test.js
```

Các test xác nhận link `javascript:` không được giữ, Delta embed không hợp lệ bị từ chối, chữ ký PNG giả không qua xác thực, retry idempotency không tạo bản ghi mới, và lỗi DB không broadcast. Tin `EVIDENCE-DEMO-02` chỉ chứa script như văn bản; khi xem UI, xác nhận không thực thi script và link nguy hiểm không thành liên kết.

Bug report schema drift đã phát hiện và sửa: [bug-report-001-db-schema-drift.md](./bug-report-001-db-schema-drift.md). Các lỗi DB trong test WebSocket hiện được mô phỏng bằng Prisma mock; không làm hỏng DB live để tạo lỗi.
