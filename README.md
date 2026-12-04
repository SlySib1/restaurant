# Bếp Nhà — Restaurant SPA and REST API

Ứng dụng quản lý thực đơn nhà hàng gồm REST API xây dựng bằng Express/Prisma và SPA chạy trực tiếp trong browser. Khách có thể xem/tìm kiếm món ăn; quản trị viên có thể quản lý món ăn, đầu bếp, nguyên liệu và ảnh.

## Tính năng

- REST CRUD API cho món ăn, đầu bếp và nguyên liệu.
- Đăng ký/đăng nhập CSR bằng JWT, kích hoạt tài khoản và đặt lại mật khẩu qua email.
- MFA TOTP, vai trò RBAC (`admin`, `editor`, `viewer`) và ABAC theo người tạo nội dung.
- Bản đăng nhập SSR dùng session lưu trong PostgreSQL, cookie HttpOnly/SameSite và CSRF token.
- SPA dùng History API; điều hướng và gửi biểu mẫu không tải lại tài liệu.
- Tìm món ăn theo tên, xem chi tiết món và trạng thái phục vụ.
- Tìm kiếm basic/advanced/full-text/fuzzy, lọc và sắp xếp danh sách món ở backend.
- Phân trang server-side: món ăn dùng số trang, đầu bếp dùng Load more, nguyên liệu dùng infinite scroll.
- URL khôi phục từ khóa, bộ lọc, thứ tự sắp xếp, chế độ phân trang và vị trí đã xem.
- Tải ảnh JPEG, PNG, WebP hoặc GIF (tối đa 5 MB), xem trước ảnh trước khi lưu.
- Chat realtime tại `/chat` với hai phòng seed sẵn `bep-phuc-vu` và `thu-ngan-quan-ly`; lịch sử từng phòng lưu trong PostgreSQL.
- Chat dùng WebSocket theo `room_slug`, `client_msg_id` UUID và đồng bộ tin nhắn `id > lastSeenId` khi đổi phòng hoặc kết nối lại.
- Trình soạn thảo Quill gửi HTML; server làm sạch bằng whitelist trước khi lưu `body_sanitized`; ảnh chat giới hạn 5 MB, xác thực magic bytes bằng Sharp và lưu trên persistent storage.
- Photo Gallery nhận 1–5 ảnh mỗi request, trả kết quả riêng cho từng tệp và tạo tối đa ba variant WebP.
- Ảnh gallery được chuẩn hóa hướng EXIF, bỏ metadata, giới hạn 10 MB/40 triệu pixel và lưu trên local filesystem.
- Gallery responsive dùng `srcset`/`sizes`; trang chi tiết hỗ trợ crop, xoay, lật ngang, khôi phục từ bản gốc và xóa ảnh.
- Quan hệ nhiều-nhiều giữa món ăn với đầu bếp và nguyên liệu.
- Xóa nguyên liệu sẽ xóa các món đang sử dụng nguyên liệu đó.
- Xóa đầu bếp chỉ xóa các món không còn đầu bếp thay thế; món còn đầu bếp khác vẫn được giữ.
- Danh sách xác nhận xóa hiển thị trước các món sẽ bị ảnh hưởng.

## Công nghệ

- Node.js, Express 5, Prisma ORM, PostgreSQL (hỗ trợ Supabase)
- Multer, Sharp, `ws@8.23.1` (MIT), Quill `2.0.2` (BSD-3-Clause) và `sanitize-html@2.18.2` (MIT) cho upload ảnh, xử lý ảnh, làm sạch nội dung và chat realtime
- HTML, CSS và JavaScript thuần cho SPA

## Cài đặt và chạy

### 1. Yêu cầu

- Node.js 20.9 trở lên (khuyến nghị bản LTS) và npm
- PostgreSQL hoặc dự án Supabase

### 2. Cài dependencies và cấu hình

```powershell
npm install
Copy-Item .env.example .env.local
```

Điền URL cơ sở dữ liệu vào `.env.local`:

```env
DATABASE_URL="postgresql://<USER>:<PASSWORD>@<POOLER-HOST>:6543/postgres?pgbouncer=true"
DIRECT_URL="postgresql://<USER>:<PASSWORD>@<POOLER-HOST>:5432/postgres"
PORT=3000
APP_BASE_URL="http://localhost:3000"
SPA_ORIGINS="http://localhost:5173,http://127.0.0.1:5173"
AUTH_JWT_SECRET="<random secret at least 32 bytes>"
AUTH_ENCRYPTION_KEY="<base64-encoded random 32-byte key>"
SMTP_HOST="<smtp host>"
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER="<smtp username>"
SMTP_PASSWORD="<smtp password>"
SMTP_FROM="Bếp Nhà <no-reply@example.com>"
```

- `DATABASE_URL`: kết nối ứng dụng tới PostgreSQL, thường dùng transaction pooler.
- `DIRECT_URL`: kết nối dùng cho thao tác schema và migration.
- `SPA_ORIGINS`: danh sách origin chính xác, phân tách bằng dấu phẩy, được phép gọi API khác origin. Origin gồm giao thức, hostname và cổng; ví dụ `http://localhost:5173` khác `http://localhost:3000` và `http://127.0.0.1:5173`. Không dùng `*`. Khi SPA được Express phục vụ cùng origin, có thể bỏ trống.
- `APP_BASE_URL`: URL công khai của ứng dụng, dùng tạo liên kết kích hoạt và đặt lại mật khẩu.
- `AUTH_JWT_SECRET`: khóa bí mật JWT, tối thiểu 32 byte. Tạo bằng `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`.
- `AUTH_ENCRYPTION_KEY`: khóa AES-256-GCM mã hóa secret TOTP trong database; phải là base64 của đúng 32 byte. Tạo bằng `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Giữ khóa này ổn định và sao lưu an toàn; mất khóa sẽ khiến secret MFA hiện có không giải mã được.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`: cấu hình SMTP để gửi email kích hoạt và đặt lại mật khẩu. Username/password có thể để trống nếu SMTP cho phép relay không xác thực.
- `PHOTO_STORAGE_DIR` (tuỳ chọn): thư mục local filesystem bền vững cho ảnh gallery. Mặc định là `var/photo-storage` trong project và được Git bỏ qua; khi deploy, cấu hình đường dẫn trên ổ đĩa persistent bên ngoài source code.
- Nếu mật khẩu có ký tự đặc biệt, hãy URL-encode chúng.
- **Không commit `.env`, `.env.local`, mật khẩu hoặc chuỗi kết nối thật lên GitHub.**

### 3. Đồng bộ schema và tạo Prisma Client

```powershell
npm run prisma -- db push
npm run prisma -- generate
```

Với database mới, dùng `db push` để tạo schema rồi generate Prisma Client. Luôn đọc cảnh báo trước khi xác nhận thay đổi.

Database legacy đã có các bảng tài khoản/token được đồng bộ bằng script bổ sung `prisma/manual-migrations/20261204_preserve_legacy_schema.sql`. Script này giữ nguyên cột và bảng legacy, thêm schema hiện tại, đồng thời chuyển trạng thái xác minh và role cũ sang mô hình mới. Đây là script một lần, không chạy lại.

Trên database legacy này, không chạy `db push`: Prisma có thể đề xuất xóa các bảng/cột legacy còn được giữ lại. Tính năng chat dùng bảng riêng `chat_rooms`, `chat_messages`, `chat_uploads` với khóa `room_slug` và `id` tự tăng; database legacy cần chạy `db push` hoặc SQL tương ứng một lần cho các bảng chat này. Hai phòng `bep-phuc-vu` và `thu-ngan-quan-ly` được seed idempotent khi API liệt kê phòng hoặc khi chạy `npm run seed`.

### 4. Dữ liệu mẫu (tuỳ chọn)

```powershell
npm run seed
npm run catalog:images
```

`npm run seed` nạp/cập nhật 1.000 món ăn mẫu, 100 đầu bếp, 155 nguyên liệu cùng các liên kết hợp lệ. Script có tính lặp an toàn, cập nhật các bản ghi mẫu cùng tên và không xóa dữ liệu người dùng khác; do đó các bản ghi tạo thêm qua CRUD vẫn được giữ nguyên. Có thể chạy lại để tái tạo/đồng bộ bộ dữ liệu mẫu. Script ảnh tải ảnh mẫu còn thiếu vào `public/uploads`.

### 5. Tạo quản trị viên đầu tiên

Sau khi đồng bộ schema, chạy lệnh trong terminal tương tác:

```powershell
npm run auth:bootstrap-admin
```

Lệnh hỏi email và mật khẩu (mật khẩu được ẩn khi nhập), chỉ chạy khi chưa có admin đang hoạt động, rồi tạo admin đã bật MFA. Hãy thêm secret TOTP được in ra vào ứng dụng authenticator ngay lúc đó; secret chỉ hiện một lần. Lệnh này cần `AUTH_JWT_SECRET`, `AUTH_ENCRYPTION_KEY` và kết nối database hợp lệ.

### 6. Cấu hình tìm kiếm PostgreSQL

Trước khi dùng chế độ fuzzy/full-text lần đầu, cài extension và các index cần thiết:

```powershell
npm run db:search-setup
```

Lệnh chạy [prisma/search.sql](prisma/search.sql) trên database được cấu hình trong schema. SQL bật `pg_trgm`, tạo GIN index cho full-text với cấu hình `simple`, GIN trigram index cho tên món và các index phục vụ lọc/sắp xếp. Có thể chạy nội dung file này trong Supabase SQL Editor nếu tài khoản ứng dụng không được phép cài extension. Chỉ cần áp dụng một lần cho mỗi database; các lệnh dùng `IF NOT EXISTS`.

### 7. Khởi động server

```powershell
npm run dev
# hoặc
npm start
```

Mở <http://localhost:3000>. Các đường dẫn SPA truy cập trực tiếp được hỗ trợ, ví dụ `/dishes`, `/dishes/1`, `/gallery`, `/gallery/<photo-id>`, `/admin/dishes`, `/admin/chefs` và `/admin/ingredients`.

## REST API

Mọi endpoint API bắt đầu bằng `/api`. Thành công trả về HTTP 200 và JSON `{ "ok": true, "data": ... }`. Lỗi trả về `{ "ok": false, "error": { "code": "...", "message": "...", "fields": {} } }`; `fields` chỉ có khi lỗi xác thực dữ liệu.

| Method | Endpoint | Chức năng |
|---|---|---|
| GET | `/api/dishes` | Danh sách món có server pagination, search, filters và sorting |
| GET | `/api/dishes/:id` | Chi tiết món |
| POST | `/api/dishes` | Tạo món |
| PATCH | `/api/dishes/:id` | Cập nhật món |
| DELETE | `/api/dishes/:id` | Xóa món |
| GET | `/api/chefs` | Danh sách đầu bếp |
| GET | `/api/chefs/:id` | Chi tiết đầu bếp và món bị ảnh hưởng nếu xóa |
| POST | `/api/chefs` | Tạo đầu bếp |
| PATCH | `/api/chefs/:id` | Cập nhật đầu bếp |
| DELETE | `/api/chefs/:id` | Xóa đầu bếp và món không còn đầu bếp thay thế |
| GET | `/api/ingredients` | Danh sách nguyên liệu |
| GET | `/api/ingredients/:id` | Chi tiết nguyên liệu và món đang sử dụng |
| POST | `/api/ingredients` | Tạo nguyên liệu |
| PATCH | `/api/ingredients/:id` | Cập nhật nguyên liệu |
| DELETE | `/api/ingredients/:id` | Xóa nguyên liệu và các món liên quan |
| POST | `/api/auth/register` | Đăng ký editor và gửi liên kết kích hoạt |
| POST | `/api/auth/login` | Đăng nhập CSR; trả JWT hoặc yêu cầu bước MFA |
| POST | `/api/auth/mfa/verify` | Hoàn tất login bằng mã TOTP |
| POST | `/api/auth/activate` | Kích hoạt tài khoản bằng token email |
| POST | `/api/auth/resend-activation` | Gửi lại email kích hoạt nếu tài khoản chưa active |
| POST | `/api/auth/password-reset/request` | Gửi email đặt lại mật khẩu |
| POST | `/api/auth/password-reset/confirm` | Đặt mật khẩu mới bằng token email |
| GET | `/api/auth/me` | Đọc tài khoản hiện tại từ Bearer JWT |
| POST | `/api/auth/mfa/setup` | Tạo secret/URI để thêm vào ứng dụng authenticator |
| POST | `/api/auth/mfa/enable` | Xác minh TOTP và bật MFA |
| POST | `/api/auth/mfa/disable` | Tắt MFA sau khi xác minh mật khẩu + TOTP (không áp dụng admin) |
| POST | `/api/auth/logout` | Vô hiệu hóa các JWT hiện hành của tài khoản |
| GET | `/api/photos` | Gallery có phân trang |
| GET | `/api/photos/:id` | Chi tiết ảnh và các variant hiện hành |
| POST | `/api/photos` | Upload 1–5 ảnh bằng multipart field `images`; response có kết quả từng tệp |
| PATCH | `/api/photos/:id` | Cập nhật tiêu đề/alt hoặc tạo phiên bản ảnh đã crop, xoay, lật/khôi phục |
| DELETE | `/api/photos/:id` | Gỡ ảnh, metadata và xếp các key file vào hàng đợi dọn |
| GET | `/api/chat/rooms` | Danh sách phòng seed sẵn (`slug`, `name`) |
| GET | `/api/chat/rooms/:roomSlug/messages` | Lịch sử theo `before_id`/`after_id` (id tự tăng) và `limit` |
| POST | `/api/chat/uploads` | Tải một ảnh chat tạm bằng multipart field `image`; trả `attachment_id` và `image_url` |

WebSocket dùng endpoint `/ws/chat` với JSON event `room:join` (`room_slug`), `room:leave` và `message:send` (`room_slug`, `client_msg_id`, `sender_name`, `body`, `attachment_id`); máy chủ trả `room:joined`, `message:ack`, `message:new` hoặc `error`. Mỗi kết nối chỉ tham gia một phòng tại một thời điểm; tin nhắn chỉ được phát tới các kết nối đang ở đúng `room_slug`. Server ghi tin nhắn vào PostgreSQL thành công rồi mới phát cho cả phòng; `client_msg_id` và `attachment_id` có ràng buộc `UNIQUE` nên gửi lại không tạo bản ghi trùng. Client lưu `lastSeenId` theo từng phòng và gọi `after_id` để bù tin bị bỏ lỡ sau reconnect, đồng thời khử trùng theo `id` và `client_msg_id`.

Nội dung tin nhắn là HTML do Quill tạo; server luôn làm sạch lại bằng whitelist `sanitize-html` (chỉ đoạn văn, đậm, nghiêng, danh sách và liên kết `http(s)` kèm `rel="noopener noreferrer"`), loại `<script>`, thuộc tính `on*`, `javascript:` và giới hạn 10.000 ký tự rồi lưu vào `body_sanitized`. Giao diện dựng lại nội dung bằng DOM whitelist, không chèn HTML thô. Chat không yêu cầu đăng nhập theo phạm vi đề bài.

Ảnh chat được kiểm tra magic bytes (JPEG/PNG/WebP) và giải mã bằng Sharp, chuẩn hóa WebP, giới hạn 5 MB/20 triệu pixel; mỗi tin nhắn tối đa một ảnh. Ảnh mới ở trạng thái `PENDING` (hết hạn sau 20 phút) và chỉ chuyển `ATTACHED` khi tin nhắn gửi thành công; ảnh pending quá hạn được dọn định kỳ mỗi 5 phút cả trong CSDL lẫn kho lưu trữ. Ảnh nằm trong `PHOTO_STORAGE_DIR/chat` (mặc định `var/photo-storage/chat`), do đó khi deploy cần cấu hình ổ đĩa persistent giống ảnh gallery.

Media được phục vụ tại `/media/photos/:id/source.webp` và `/media/photos/:id/v<version>/<width>.webp`. Mỗi ảnh được chuẩn hóa thành bản gốc WebP đã bỏ metadata, sau đó server tạo các variant tối đa rộng 480, 960 và 1600 pixel (không phóng to ảnh nhỏ). Database chỉ lưu storage key tương đối; endpoint media tra metadata trước khi đọc file. Variant có URL versioned và `Cache-Control: public, max-age=31536000, immutable`.

Các thao tác ghi menu/gallery yêu cầu `Authorization: Bearer <JWT>`; đăng ký, kích hoạt, login, reset mật khẩu và MFA có các endpoint công khai/được bảo vệ riêng. Access token sống 15 phút và SPA giữ token trong bộ nhớ của tab, không lưu vào `localStorage`. JWT dùng `authVersion` để vô hiệu hóa sau khi đổi mật khẩu hoặc đăng xuất. Khi người dùng bật MFA, login trả challenge 5 phút và chỉ phát access token sau khi xác minh TOTP. Secret MFA được mã hóa AES-256-GCM trong database. TOTP tương thích ứng dụng authenticator theo chuẩn 6 chữ số/30 giây.

Các trang SSR độc lập ở `/ssr/login`, `/ssr/mfa`, `/ssr/dashboard` và `/ssr/admin`. Session opaque được lưu dưới dạng hash trong PostgreSQL; cookie `HttpOnly`, `SameSite=Lax`, `Secure` khi chạy production. Biểu mẫu SSR có CSRF token. SSR dùng cùng tài khoản và mật khẩu với CSR nhưng quản lý session riêng.

RBAC cấp role `admin`, `editor`, `viewer` và permissions. Đăng ký mới nhận role `editor`; editor chỉ tạo/sửa/xóa bản ghi do mình tạo và chỉ quản lý ảnh gallery do mình tải lên (ABAC theo `createdById`). Xóa đầu bếp/nguyên liệu chỉ dành cho admin vì có thể xóa các món liên quan. Admin quản lý toàn bộ nội dung và bắt buộc bật MFA. Role `viewer` chỉ có quyền đọc API công khai.

Gallery nhận JPEG, PNG và WebP, tối đa 10 MB và 40 triệu pixel cho mỗi ảnh. Một request chứa tối đa 5 ảnh; ảnh sai định dạng, hỏng, quá dung lượng hoặc quá số pixel bị từ chối riêng, các ảnh hợp lệ khác vẫn được lưu. Giới hạn parser multipart cứng là 20 MB/tệp để bảo vệ server. Mỗi ảnh được ghi file trước, sau đó mới commit metadata; nếu ghi DB lỗi, server xóa file mới hoặc lưu key vào `PhotoCleanup`. Khi xóa/chỉnh sửa, key cũ được đưa vào hàng đợi trước khi dọn; lỗi dọn được báo rõ và có thể thử lại bằng `npm run photos:cleanup`.

Ảnh gốc chuẩn hóa được giữ riêng với variant. Mỗi lần chỉnh sửa tạo version mới từ bản gốc, kiểm tra crop nằm trong bounds và chỉ nhận góc 0/90/180/270 độ; khi version mới đã commit, variant cũ được xếp hàng dọn. Trình chỉnh sửa có xem trước trên browser; các file công bố vẫn được xử lý lại ở server và không chứa EXIF.

Endpoint danh sách nhận `page`, `pageSize` (mặc định 24, tối đa 1008), `q`, `sort`; endpoint món còn nhận `mode`, `category`, `minPrice`, `maxPrice`, `available`. Kết quả danh sách có dạng `data: { items, total, page, pageSize, totalPages, hasNextPage }`; danh sách món bổ sung `categories`.

### Chế độ tìm kiếm, filter và sort

- Từ khóa được chuẩn hóa không dấu ở API và PostgreSQL: ví dụ `pho bo` khớp `Phở Bò`, `dac san` khớp `Đặc sản`.
- `basic`: tìm chuỗi con trong tên, không phân biệt hoa/thường hoặc dấu.
- `advanced`: tìm tên không dấu và AND với các điều kiện được chọn.
- `fulltext`: PostgreSQL full-text tìm trên tên + mô tả đã chuẩn hóa dấu, cùng cấu hình `simple` cho document và query; trong nhóm ảnh tương ứng, xếp `ts_rank` giảm dần rồi `id` tăng dần.
- `fuzzy`: tìm tên không dấu với `pg_trgm`, ngưỡng similarity `0.3`; trong nhóm ảnh tương ứng, xếp similarity giảm dần rồi `id` tăng dần.
- Món ăn: lọc `category`, `minPrice`, `maxPrice`, `available`; có thể kết hợp với từ khóa.
- Sort món: tên A–Z/Z–A, giá tăng/giảm; đầu bếp và nguyên liệu hỗ trợ sort theo tên.
- Bản ghi có ảnh được ưu tiên lên trước trong kết quả phù hợp; thứ tự liên quan/sort được giữ trong từng nhóm có ảnh và không ảnh.
- Tìm kiếm, lọc và sắp xếp được áp dụng phía server trên toàn bộ tập dữ liệu phù hợp **trước** khi phân trang. Giao diện khách chỉ áp dụng search/filter cho catalog món; ba trang quản trị áp dụng lên toàn bộ resource tương ứng.
- Ví dụ link có thể chia sẻ: `/dishes?mode=advanced&q=ga&category=M%C3%B3n+ch%C3%ADnh&minPrice=30000&available=true&sort=price_asc&page=2`.

### Phân trang và URL

Ba danh sách dùng server pagination riêng, mỗi danh sách có một cách hiển thị: **món ăn dùng số trang**, **đầu bếp dùng nút Tải thêm**, **nguyên liệu dùng cuộn vô hạn**. Browser tải tối đa 24 bản ghi mỗi request. Số trang lưu trang đang xem trong `page`; Tải thêm/cuộn vô hạn lưu số phần đã tải trong `page`. Sao chép hoặc reload URL sẽ tải lại đúng trang/phần đã xem từ đầu; đây là khôi phục bằng cách gọi API lại, không giữ state trong bộ nhớ. Đổi từ khóa, filter hoặc sort sẽ bắt đầu từ phần đầu. Back/Forward khôi phục URL tương ứng.

Tạo/cập nhật món yêu cầu `name`, `price`, `chefIds` và `ingredientIds`; `description`, `category` và `available` có mặc định khi tạo. Đầu bếp cần `name`, `specialty`; nguyên liệu cần `name`, `unit`. Các thao tác có ảnh gửi dưới dạng `multipart/form-data`, trường tệp là `image`; có thể gửi `removeImage=true` khi cập nhật để bỏ ảnh hiện tại. Không gửi ảnh thì ảnh đang lưu được giữ nguyên.

Lỗi dữ liệu có HTTP 400 và mã `VALIDATION_FAILED`; bản ghi không tồn tại có HTTP 404 và mã `NOT_FOUND`. Endpoint API không tồn tại trả HTTP 404. Những request từ browser khác origin chỉ được phép nếu origin khớp chính xác một phần tử trong `SPA_ORIGINS`.

### Cross-origin và chạy SPA trên origin riêng

**Origin** là bộ ba giao thức, hostname và cổng. Vì vậy `http://localhost:5173` (frontend) và `http://localhost:3000` (backend) là hai origin khác nhau. CORS là quy tắc do browser thực thi: backend phải trả header cho phép thì JavaScript mới được đọc response khác origin. CORS không phải cơ chế đăng nhập hoặc phân quyền.

Theo mặc định, Express phục vụ SPA và API cùng origin nên CORS không cần cấu hình thêm. Nếu host SPA riêng:

1. Thêm chính xác origin frontend vào `SPA_ORIGINS` trong `.env.local`, ví dụ `SPA_ORIGINS="http://localhost:5173"`.
2. Đặt `apiBaseUrl` trong `public/runtime-config.js` thành origin backend, ví dụ `apiBaseUrl: 'http://localhost:3000'` (không thêm `/api`).
3. Khởi động lại backend sau khi đổi `.env.local`.

Với các request không đơn giản (ví dụ JSON `POST`, `PATCH` hoặc `DELETE`), browser tự gửi request kiểm tra trước `OPTIONS` (preflight). Middleware trong `app.js` kiểm tra origin, HTTP method được yêu cầu và các header; nếu được phép, trả `204` cùng `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods` và `Access-Control-Allow-Headers`. Nếu preflight bị từ chối, browser không gửi request chính. Các request đơn giản có thể được gửi trước, nhưng browser vẫn chặn JavaScript đọc response nếu CORS không cho phép.

Khi CORS lỗi, chi tiết thường xuất hiện trong **Developer Tools → Console**; `fetch` phía ứng dụng thường chỉ nhận lỗi mạng chung và không đọc được response bị chặn. Có thể xem request `OPTIONS` và response header trong tab **Network**. Gọi bằng `curl` hoặc một công cụ server không mô phỏng chính sách CORS của browser. Không đặt URL database hay bí mật nào trong `runtime-config.js`; file này được gửi công khai tới browser.

## Mô hình dữ liệu

- `Dish`, `Chef`, `Ingredient`, `Photo`: các trường nội dung hiện có, cùng `createdById` để áp dụng ABAC.
- `User`, `Role`, `Permission`, `UserRole`, `RolePermission`: tài khoản và quyền truy cập RBAC.
- `AuthToken`: token một lần cho kích hoạt tài khoản/đặt lại mật khẩu.
- `AuthSession`: session SSR và CSRF token.
- `User.lastTotpStep`: chặn phát lại cùng một mã TOTP trong một time step.
- `Photo`: title, alt text, storage key bản gốc chuẩn hóa, kích thước gốc và version chỉnh sửa hiện hành.
- `PhotoVariant`: version, kích thước, MIME, byte size và storage key cho từng file WebP.
- `PhotoCleanup`: các storage key cần xóa lại khi filesystem tạm thời không sẵn sàng.
- `ChatRoom`: phòng chat với khóa chính `slug` (`bep-phuc-vu`, `thu-ngan-quan-ly`).
- `ChatMessage`: `id` tự tăng, `room_slug`, `client_msg_id` (UNIQUE), `sender_name`, `body_sanitized`, `attachment_id` (UNIQUE, nullable) và `created_at`.
- `ChatUpload`: ảnh chat với `status` (`PENDING`/`ATTACHED`), `expires_at`, `attached_at` và storage key tương đối.
- Món ăn ↔ đầu bếp: nhiều-nhiều; quan hệ biểu thị đầu bếp có thể chế biến món.
- Món ăn ↔ nguyên liệu: nhiều-nhiều.

## Ảnh

- Ảnh mẫu và ảnh tải lên được lưu trong `public/uploads`; database lưu URL tương đối, ví dụ `/uploads/dish-01.jpg`.
- Ảnh của Photo Gallery nằm trong `PHOTO_STORAGE_DIR`, tách khỏi thư mục public và mã nguồn; database chỉ lưu key tương đối như `photos/<id>/v1/480.webp`.
- Ảnh mẫu được commit cùng project để hoạt động sau khi clone; nguồn tham khảo nằm ở `public/uploads/attribution.json`.
- Ảnh tải lên qua quản trị không được commit mặc định. Gallery hiện dùng local filesystem cho một web server; cấu hình volume bền vững để giữ dữ liệu sau redeploy. Với nhiều server, cần thay adapter filesystem bằng object storage dùng chung.

## Scripts

| Lệnh | Công dụng |
|---|---|
| `npm run dev` | Chạy Express bằng Nodemon |
| `npm start` | Chạy Express |
| `npm run prisma -- <lệnh>` | Chạy Prisma CLI với biến môi trường project |
| `npm run seed` | Nạp/cập nhật dữ liệu mẫu |
| `npm run db:search-setup` | Cài extension và index tìm kiếm PostgreSQL |
| `npm run catalog:images` | Tải và gán ảnh mẫu còn thiếu |
| `npm run photos:cleanup` | Thử dọn lại storage key còn trong `PhotoCleanup` |
| `npm run auth:bootstrap-admin` | Tạo admin đầu tiên tương tác, MFA bắt buộc |
| `npm test` | Chạy kiểm thử auth, MFA và xử lý ảnh/storage |

## Bảo mật và giới hạn

- Cấu hình đủ secret và SMTP trước khi dùng activation/password reset. Không commit `.env.local`, SMTP password, JWT key hoặc encryption key.
- SPA giữ JWT trong memory của tab; rate limiter đăng nhập hiện dùng memory cục bộ. Triển khai nhiều instance cần bổ sung rate-limit store dùng chung và kế hoạch vận hành token/session phù hợp.
- Các endpoint đọc menu/gallery và media hiện công khai; các thao tác ghi/xóa đã được bảo vệ bởi JWT, RBAC và ABAC. Bảo vệ admin dashboard SSR bằng session riêng.
- Ảnh tải lên được lưu trên ổ đĩa cục bộ; cần thay bằng object storage khi triển khai theo kiểu nhiều server hoặc ổ đĩa ephemeral.
- Chưa có giỏ hàng, đơn hàng, thanh toán, tồn kho thực tế hoặc lịch sử phân công đầu bếp theo từng lần chế biến.
