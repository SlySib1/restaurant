# Bảo mật — Bài 1: Xác thực API (JWT) cho Restaurant App

Tài liệu này công bố các lựa chọn kỹ thuật của nhóm theo yêu cầu Bài 1:
nơi lưu token, lý do và rủi ro XSS, cách xử lý JWT đã cấp khi đổi/đặt lại mật khẩu,
hợp đồng lỗi API và các mô-đun chuyển từ Block 8 sang lớp API.

## 1. Kiến trúc

| Thành phần | Đường dẫn | Xác thực |
| --- | --- | --- |
| Web SSR (Block 8, giữ nguyên) | `/auth/*`, `/dishes`, `/admin/*` | Cookie phiên `bepnha.sid` (httpOnly, lưu trong Postgres) + CSRF token |
| REST API (Bài 1) | `/api/*` | Access JWT trong header `Authorization: Bearer <token>` |
| Web CSR (Bài 1) | `/spa/*` | Gọi API bằng `fetch` + Bearer; route guard phía client cho `/spa/admin/*` |

- API được gắn **trước** session/CSRF vì dùng Bearer token, không dùng cookie phiên.
- Quy tắc nghiệp vụ dùng chung (`lib/authService.js`): OTP lưu hash, hạn dùng, giới hạn thử sai,
  liên kết đặt lại mật khẩu một lần, thu hồi phiên/token khi đổi mật khẩu.
- Bộ đếm đăng nhập sai dùng chung (`lib/loginThrottle.js` + bảng `LoginAttempt`) cho cả SSR và API:
  - Từ 3 lần sai liên tiếp: bắt buộc nhập CAPTCHA (API trả `CAPTCHA_REQUIRED`).
  - Từ 5 lần sai liên tiếp: khoá tạm 15 phút (API trả `429 RATE_LIMITED`).

## 2. Nơi lưu token, lý do và rủi ro XSS

**Lựa chọn:** *access token trong bộ nhớ + refresh token trong cookie httpOnly*.

| Token | Nơi lưu | Thời hạn |
| --- | --- | --- |
| Access token (JWT HS256) | Biến JS trong bộ nhớ của trang (`state.accessToken` trong `public/spa/app.js`). **Không** ghi `localStorage`/`sessionStorage`. | 15 phút (`JWT_ACCESS_TTL_SECONDS`) |
| Refresh token (chuỗi ngẫu nhiên 32 byte) | Cookie `bepnha.rt`: `HttpOnly`, `SameSite=Strict`, `Path=/api/auth`, `Secure` ở production. Server chỉ lưu hash SHA-256 trong bảng `RefreshToken` và xoay vòng mỗi lần làm mới. | 7 ngày (30 ngày nếu chọn "Ghi nhớ đăng nhập") |

**Sơ đồ luồng đăng nhập JWT (nhóm vẽ):**

```
Trình duyệt (web CSR /spa)                          Máy chủ API (/api)
─────────────────────────                          ──────────────────
POST /api/auth/login { email, password }
  (kèm CAPTCHA nếu bộ đếm yêu cầu)  ─────────────▶  Kiểm tra khoá / CAPTCHA (LoginAttempt dùng chung SSR + API)
                                                   So mật khẩu bằng bcrypt, đọc role từ database
  ◀────────────  200 { accessToken (JWT HS256, 15 phút), user }
  + Set-Cookie bepnha.rt (httpOnly, SameSite=Strict, Path=/api/auth)
  Lưu accessToken trong biến JS (RAM); KHÔNG ghi localStorage/sessionStorage

Gọi API kèm  Authorization: Bearer <accessToken> ─▶  Verify chữ ký HS256 + exp
                                                   Đọc user từ DB, so tokenVersion, lấy role từ DB
  ◀────────────  200 dữ liệu  |  401 UNAUTHORIZED

Nếu 401: POST /api/auth/refresh
  (cookie bepnha.rt tự gửi kèm)  ────────────────▶  So hash refresh token trong DB (còn hạn, chưa thu hồi)
                                                   Thu hồi token cũ, cấp refresh token mới (xoay vòng)
  ◀────────────  200 { accessToken mới } + cookie bepnha.rt mới
Nếu refresh cũng 401: xoá token trong RAM, chuyển về /spa/login

POST /api/auth/logout  ──────────────────────────▶  Thu hồi refresh token trong DB, xoá cookie
```

**Lý do chọn:**
- Không đặt token trong `localStorage`/`sessionStorage`: mọi script chạy cùng origin (kể cả qua XSS) đọc được
  các vùng lưu trữ này. Đây cũng là lý do yêu cầu Bài 1 nêu rõ "không sử dụng localStorage".
- Access token ngắn hạn, nằm trong RAM: tải lại trang là mất; trang tự gọi `POST /api/auth/refresh` để lấy
  access token mới nhờ refresh cookie.
- Refresh token trong cookie `HttpOnly` không đọc được bằng JavaScript; `SameSite=Strict` hạn chế bị gửi
  kèm từ trang khác nên giảm rủi ro CSRF cho endpoint làm mới token. Endpoint `POST /api/auth/refresh` và
  `/api/auth/logout` chỉ nhận từ origin hợp lệ.
- Refresh token được xoay vòng: mỗi lần làm mới, token cũ bị thu hồi. Nếu một token đã thu hồi bị dùng lại,
  server thu hồi toàn bộ refresh token của tài khoản.

**Rủi ro XSS còn lại (đã công bố):**
- Nếu trang bị XSS, script độc có thể đọc access token trong RAM và gọi API thay người dùng trong thời gian
  token còn sống (tối đa 15 phút), hoặc gọi `/api/auth/refresh` để lấy token mới khi cookie còn hạn.
- Giảm thiểu: web CSR dựng DOM bằng `document.createElement`/`textContent` (không chèn dữ liệu người dùng
  vào `innerHTML`), API trả JSON và không phản chiếu dữ liệu người dùng vào HTML. Muốn chống XSS tuyệt đối
  cần thêm CSP chặt và không lưu token nào ở client (chỉ cookie httpOnly), đổi lại là phải chấp nhận CSRF token.

## 3. Chính sách JWT khi đổi/đặt lại mật khẩu

- Mỗi user có cột `tokenVersion`. JWT chứa `sub` (user id), `tv` (tokenVersion), `jti`, `iat`, `exp`.
- `POST /api/auth/reset-password/:token` (và mọi luồng đặt lại mật khẩu) sẽ:
  1. Đổi `passwordHash`, tăng `tokenVersion` lên 1;
  2. Thu hồi toàn bộ refresh token (`RefreshToken.revokedAt`);
  3. Xoá toàn bộ phiên SSR trong bảng `Session`.
- Ở mỗi request API, server verify chữ ký HS256 + `exp`, đọc lại user từ database, rồi so `tv` trong token
  với `tokenVersion` hiện tại. Mọi JWT cấp trước khi đổi mật khẩu **bị từ chối 401 `UNAUTHORIZED`**.
- Đặt lại mật khẩu **không** trả access token; người dùng phải đăng nhập lại bằng mật khẩu mới.

## 4. Không tin danh tính do client gửi

- `POST /api/auth/register`: trường `role` (kể cả `role: "admin"`) trong body bị bỏ qua; server luôn tạo user với
  `role = "viewer"`. Role không bao giờ được đọc từ body/header cho việc phân quyền.
- Mỗi request có Bearer: `lib/apiAuth.js` verify chữ ký + `exp`, đọc lại user và `role` từ database.
- Sửa payload JWT hoặc đổi role trong `localStorage` không làm thay đổi quyền: token sửa bị 401 (sai chữ ký),
  còn `localStorage` không được dùng để lưu token/quyền.
- Route guard `/spa/admin/*` và việc ẩn nút chỉ là giao diện; gọi thẳng API vẫn bị server kiểm tra token.
- Bài 1 chưa phân quyền theo role: mọi tài khoản đã kích hoạt đều dùng được CRUD qua API.

## 5. Hợp đồng JSON và mã lỗi

Thành công: `{ "ok": true, ... }` — Lỗi: `{ "ok": false, "error": "<MÃ>", "message": "..." }`

| Mã lỗi | HTTP | Ngữ cảnh |
| --- | --- | --- |
| `VALIDATION_ERROR` | 400 | Dữ liệu vào không hợp lệ (có `fields`) |
| `CAPTCHA_REQUIRED` | 400 (register) / 200 (login) | Thiếu CAPTCHA |
| `CAPTCHA_INVALID` | 400 (register) / 200 (login) | CAPTCHA sai hoặc hết hạn |
| `INVALID_CREDENTIALS` | **200** | Sai email/mật khẩu khi đăng nhập (đúng hợp đồng Bài 1) |
| `ACCOUNT_NOT_ACTIVATED` | 200 | Tài khoản pending, không trả `accessToken` |
| `INVALID_OTP` | 400 | OTP sai, hết hạn, đã dùng hoặc đã kích hoạt |
| `INVALID_RESET_TOKEN` | 400 | Token đặt lại mật khẩu sai, hết hạn hoặc đã dùng |
| `RATE_LIMITED` | 429 | Vượt giới hạn (forgot, login, OTP, ...) |
| `UNAUTHORIZED` | 401 | Thiếu/sai/hết hạn JWT hoặc token đã bị thu hồi |
| `NOT_FOUND` | 404 | Không tìm thấy tài nguyên |
| `EMAIL_DELIVERY_FAILED` | 503 | Không gửi được email xác minh |

## 6. Endpoint API

| Method | Đường dẫn | Xác thực | Ghi chú |
| --- | --- | --- | --- |
| GET | `/api/auth/captcha` | Không | Trả `{ captchaToken, svg, expiresIn }` |
| POST | `/api/auth/register` | Không | CAPTCHA kiểm tra trước khi băm mật khẩu; phản hồi giống nhau cho email mới/đã có; role bị bỏ qua |
| POST | `/api/auth/verify-otp` | Không | Kích hoạt tài khoản, không trả accessToken |
| POST | `/api/auth/resend-otp` | Không | Luôn phản hồi giống nhau |
| POST | `/api/auth/login` | Không | Trả JWT + đặt refresh cookie; `INVALID_CREDENTIALS` status 200; `ACCOUNT_NOT_ACTIVATED`; throttle + CAPTCHA |
| POST | `/api/auth/refresh` | Refresh cookie | Xoay vòng refresh token, trả access token mới |
| POST | `/api/auth/logout` | Refresh cookie | Thu hồi refresh token |
| GET | `/api/auth/me` | Bearer | Trả user hiện tại (role từ DB) |
| POST | `/api/auth/forgot-password` | Không | Phản hồi chung; link trỏ tới `/spa/reset-password/:token`; 429 `RATE_LIMITED` khi vượt giới hạn |
| GET | `/api/auth/reset-password/:token` | Không | Chỉ kiểm tra token, **không** tiêu thụ |
| POST | `/api/auth/reset-password/:token` | Không | Tiêu thụ token, đổi mật khẩu, thu hồi JWT/refresh/session; không trả accessToken |
| GET | `/api/dishes?q=&page=&limit=` | Không (token sai → 401) | Tìm kiếm + phân trang, giữ kết quả như trước khi gắn xác thực |
| GET | `/api/dishes/:id` | Không | Chi tiết món |
| POST/PATCH/DELETE | `/api/dishes`, `/api/dishes/:id` | Bearer | Yêu cầu token của tài khoản đã kích hoạt |
| GET | `/api/chefs`, `/api/chefs/:id` | Bearer | Mọi endpoint chefs yêu cầu token |
| POST/PATCH/DELETE | `/api/chefs`, `/api/chefs/:id` | Bearer | |
| GET/POST/PATCH/DELETE | `/api/ingredients`, `/api/ingredients/:id` | Bearer | Mọi endpoint ingredients yêu cầu token |

CORS (`lib/cors.js`): chỉ cho phép origin cụ thể (`APP_ORIGIN`, `APP_BASE_URL` hoặc cùng origin máy chủ),
header `Authorization, Content-Type`, có `Access-Control-Allow-Credentials: true` cho origin hợp lệ;
preflight `OPTIONS` trả 204 với origin hợp lệ, 403 với origin lạ. Không dùng `*`.

## 7. Mô-đun chuyển từ Block 8 sang API và phần đã đổi

| Mô-đun | Từ Block 8 | Thay đổi cho Bài 1 |
| --- | --- | --- |
| Đăng ký + CAPTCHA | `routes/auth.js` | Tách logic dùng chung sang `lib/authService.js`; API thêm CAPTCHA không phiên (`lib/captchaToken.js`) và bỏ qua `role` trong body (luôn `viewer`) |
| OTP kích hoạt | `routes/auth.js` | Dùng chung `authService.issueVerificationOtp/checkActivationOtp/resendActivationOtp`; API nhận `email + code` |
| Đăng nhập + khoá sai | `routes/auth.js` + rate limit theo IP | Thêm bộ đếm theo tài khoản `lib/loginThrottle.js` + CAPTCHA sau 3 lần sai, khoá 15 phút sau 5 lần; API trả `INVALID_CREDENTIALS` (200), `CAPTCHA_REQUIRED`, `ACCOUNT_NOT_ACTIVATED` |
| Quên/đặt lại mật khẩu | `routes/auth.js` | Dùng chung `authService.issuePasswordReset/loadResetToken/consumePasswordReset`; thêm `tokenVersion` + thu hồi refresh token |
| Mã hoá mật khẩu | `lib/security.js` | Giữ bcrypt cost 12, chính sách mật khẩu, `sha256` cho token/OTP |
| CRUD dishes/chefs/ingredients | `routes/admin*.js` (form SSR) | Thêm lớp JSON `/api/dishes`, `/api/chefs`, `/api/ingredients`; SSR giữ nguyên |

Mô-đun mới: `lib/jwt.js`, `lib/refreshTokens.js`, `lib/apiAuth.js`, `lib/apiHelpers.js`, `lib/cors.js`,
`lib/apiRateLimits` (trong `lib/rateLimits.js`), `lib/loginThrottle.js`, `lib/captchaToken.js`,
`lib/authService.js`, `lib/sessionHelpers.js`, `routes/api/*`, `routes/spa.js`, `public/spa/*`.

## 8. Biến môi trường mới

```
JWT_SECRET=            # tối thiểu 32 ký tự; trống thì dùng SESSION_SECRET
JWT_ACCESS_TTL_SECONDS=900
REFRESH_TOKEN_TTL_DAYS=7
APP_ORIGIN=http://localhost:3000
```

## 9. Chạy và kiểm thử nhanh

```
npm install
npm start
```

**Lưu ý về database dùng chung:** database Supabase hiện tại còn chứa bảng/cột của các bài sau
(`AuthSession`, `AuthToken`, `ChatRoom`, `ChatMessage`, `Role`, `Permission`, `Photo`, ... và các cột
`User.authVersion`, `User.mfaEnabled`, `Dish.createdById`, ...). Schema của Bài 1 chỉ mô tả phần
Bài 1, nên **không chạy `npm run db:push`** trên database đó: Prisma sẽ xoá 12 bảng và 9 cột của
các bài khác. Phần Bài 1 cần bổ sung chỉ gồm 3 thay đổi thêm mới (không xoá gì):

```sql
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS "RefreshToken" (
  "id" TEXT NOT NULL, "userId" TEXT NOT NULL, "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL, "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RefreshToken_pkey" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS "LoginAttempt" (
  "email" TEXT NOT NULL, "failedCount" INTEGER NOT NULL DEFAULT 0,
  "lastFailedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lockedUntil" TIMESTAMP(3), CONSTRAINT "LoginAttempt_pkey" PRIMARY KEY ("email")
);
CREATE UNIQUE INDEX IF NOT EXISTS "RefreshToken_tokenHash_key" ON "RefreshToken"("tokenHash");
CREATE INDEX IF NOT EXISTS "RefreshToken_userId_idx" ON "RefreshToken"("userId");
CREATE INDEX IF NOT EXISTS "RefreshToken_expiresAt_idx" ON "RefreshToken"("expiresAt");
ALTER TABLE "RefreshToken" ADD CONSTRAINT "RefreshToken_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
```

Ba thay đổi này đã được áp dụng trên database thật. Nếu dùng một database chỉ có Bài 1 thì
`npm run db:push` vẫn dùng được.

- Web CSR: `http://localhost:3000/spa/dishes`
- Đăng ký/đăng nhập CSR: `/spa/register`, `/spa/login`, `/spa/verify-otp`, `/spa/forgot-password`, `/spa/reset-password/:token`
- Quản trị CSR (gắn Bearer): `/spa/admin/dishes`, `/spa/admin/chefs`, `/spa/admin/ingredients`
- Web SSR cũ: `/dishes`, `/auth/login`, `/admin/dishes`
- Kiểm tra nhanh preflight:

```
curl -i -X OPTIONS http://localhost:3000/api/auth/login \
  -H "Origin: http://localhost:3000" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: Authorization, Content-Type"
```

---

# Bảo mật — Bài 2: MFA TOTP và phân quyền RBAC/ABAC cho bản SSR

Tài liệu này bổ sung cho Bài 1: mô tả phương pháp phân quyền cho `/admin` (SSR, đồng thời áp dụng cho API),
MFA TOTP cho mọi đường đăng nhập (SSR `/auth/login` và API `/api/auth/login`), dữ liệu thêm mới và cách kiểm tra.

## 1. Phân quyền: RBAC + ABAC tập trung ở server

Toàn bộ quyết định phân quyền nằm trong một mô-đun duy nhất `lib/authz.js` (hàm thuần, dễ đọc lại):

| Role (lấy từ cột `User.role` trong database) | Đọc `/admin` + API GET | Tạo (POST) | Sửa (PATCH) | Xoá (DELETE) |
| --- | --- | --- | --- | --- |
| `viewer` | Có | Không → 403 | Không → 403 | Không → 403 |
| `editor` | Có | Có | Có (kèm điều kiện ABAC) | Không → 403 |
| `admin` | Có | Có | Có (mọi món) | Có |
| role khác (`customer` cũ...) | Không → 403 | Không | Không | Không |

**ABAC cho món ăn** (`canEditDish(user, dish)` — `dish` luôn là bản ghi đọc từ database):

- `editor` chỉ sửa được món có `dish.chefId === user.chefId` **và** `dish.status === 'draft'`.
- `editor` không sửa được món của đầu bếp khác (kể cả draft) và không sửa được món `published` → trang 403, dữ liệu không đổi.
- `admin` sửa được mọi món, kể cả món của đầu bếp khác hoặc đã published.
- `editor` tạo món: server gán `chefId = user.chefId` và `status = 'draft'`; `chefId`/`status` gửi lên trong form bị bỏ qua.
- Chỉ `admin` đổi được `status` và `chefId` (chủ sở hữu). `editor` gửi kèm hai trường này cũng bị bỏ qua.
- `editor` chưa có `chefId` thì không tạo/sửa được món (403).

**Cách server thực thi (không tin dữ liệu client):**

- `app.js` gắn `requirePanelAuth` cho cả ba router `/admin/dishes`, `/admin/chefs`, `/admin/ingredients`: chưa đăng nhập → 303 `/auth/login?next=...`; role không thuộc `viewer/editor/admin` → 403. Cơ chế tự nâng quyền admin đầu tiên của Block 8 đã bị bỏ.
- `requirePanelPermission(action)` (RBAC) chạy **trước** `uploadImage` và trước khi ghi database, nên request bị chặn không để lại file rác hay thay đổi dữ liệu.
- Mở form sửa (`GET /admin/dishes/:id/edit`) đọc món từ database rồi kiểm tra `canEditDish`; PATCH có middleware `authorizeDishEdit` chặn trước khi upload, và trong handler đọc lại **user + món tươi từ database** một lần nữa rồi mới ghi. Với `editor`, lệnh ghi dùng `updateMany` có điều kiện `status = 'draft' AND chefId = user.chefId`: nếu trạng thái/chủ sở hữu vừa bị đổi giữa kiểm tra và ghi thì không dòng nào đổi (403).
- API `/api/dishes`, `/api/chefs`, `/api/ingredients` dùng cùng bảng quyền: viewer ghi → 403 `FORBIDDEN`; editor xoá → 403; PATCH `/api/dishes/:id` đọc lại user + món trước khi kiểm tra và ghi.
- Ẩn nút/form trong EJS (biến `authz` trong `res.locals`) và trong SPA chỉ là giao diện. Gửi request trực tiếp (curl, POST `_method=PATCH/DELETE`, sửa hidden field `role`/`chefId`/`status`) vẫn bị server chặn.
- Món `draft` không hiện ở trang công khai `/dishes`, `/dishes/:id`, `/chefs`, `/ingredients` và `GET /api/dishes` cho khách; tài khoản có role panel gọi API vẫn thấy cả draft.

**Sơ đồ luồng phân quyền (SSR):**

```
Request /admin/dishes/:id  (PATCH)
  │
  ├─ cookie bepnha.sid → session (DB) → req.user (đọc role, chefId từ DB)
  │     ├─ không có userId (chưa đăng nhập hoặc phiên chờ MFA) → 303 /auth/login?next=...
  │     └─ role không thuộc viewer/editor/admin → 403
  ├─ requirePanelPermission('update')  → viewer: 403 (trước khi upload/ghi)
  ├─ authorizeDishEdit → đọc món từ DB → canEditDish(user, dish)
  │     └─ editor: chefId không trùng HOẶC status != draft → 403
  ├─ upload ảnh (nếu có) + CSRF
  ├─ đọc lại user + món từ DB → kiểm tra lại RBAC + ABAC
  ├─ editor: bỏ qua status/chefId trong body; ghi có điều kiện draft + đúng chefId
  └─ redirect 303 /admin/dishes
```

## 2. Dữ liệu thêm cho Bài 2 và cách cập nhật database

Không chạy `prisma db push` (database dùng chung còn bảng/cột của bài khác). Dùng `npm run migrate:bai2`
(`scripts/migrate-bai2.js`, chạy qua `DIRECT_URL`) — chỉ `ADD COLUMN IF NOT EXISTS` / `CREATE TABLE IF NOT EXISTS`:

| Đối tượng | Thay đổi | Ghi chú |
| --- | --- | --- |
| `User` | thêm `chefId INT` (FK → `Chef`, `ON DELETE SET NULL`), index | Gắn tài khoản `editor` với hồ sơ đầu bếp |
| `User` | dùng lại `mfaEnabled`, `totpSecret`, `pendingTotpSecret`, `lastTotpStep` (đã có sẵn trên DB dùng chung) | `mfaSecret` (secret TOTP) lưu ở cột `totpSecret`, **luôn dạng mã hoá AES-256-GCM**; `pendingTotpSecret` là secret tạm khi thiết lập; `lastTotpStep` chống dùng lại mã |
| `User.role` | đổi default thành `'viewer'`, chuyển các tài khoản role cũ `customer` → `viewer` | Hợp đồng role của Bài 2: `viewer`, `editor`, `admin` |
| `Dish` | thêm `chefId INT` (FK → `Chef`, `ON DELETE SET NULL`), `status TEXT NOT NULL DEFAULT 'published'` | Món cũ giữ `published` để không đổi hành vi Block 8 |
| `RecoveryCode` | bảng mới: `id`, `userId` (FK → `User`, cascade), `codeHash UNIQUE`, `usedAt`, `createdAt` | Chỉ lưu hash SHA-256, không lưu mã gốc |

- `prisma/schema.prisma` được cập nhật theo các thêm mới trên rồi chạy `node scripts/prisma.js generate`.
- `ADMIN_EMAILS` vẫn chỉ dành cho admin (SSR đăng ký/đăng nhập tự nâng lên `admin` theo env). Gán role khác bằng script ở server:
  `npm run set:role -- email viewer|editor|admin [chefId]` (`scripts/set-role.js`). Quyền đọc lại từ database ở mỗi request nên đổi role có hiệu lực ngay.
- Phương pháp chọn: **lưu quyền/quant hệ trong database và kiểm tra ở server**, không lưu role/chefId trong cookie, JWT hay hidden field; không dùng thư viện RBAC phức tạp vì luật chỉ gồm 3 role và 2 điều kiện thuộc tính nên một mô-đun hàm thuần dễ kiểm chứng hơn.

## 3. MFA TOTP cho mọi đường đăng nhập

**Thư viện:** `otplib` (RFC 6238/4226) để sinh/kiểm tra mã TOTP 6 chữ số, bước 30 giây, chấp nhận lệch ±1 bước; `qrcode` để vẽ mã QR từ `otpauth://` URI. Không tự viết thuật toán mật mã.

**Lưu secret:** `lib/mfa.js` mã hoá secret TOTP bằng AES-256-GCM với khoá scrypt 32 byte dẫn xuất từ `MFA_ENCRYPTION_KEY` (nếu trống dùng `SESSION_SECRET`). Database chỉ chứa chuỗi `enc:v1:<iv>:<tag>:<ciphertext>` (base64url). Secret không bị ghi log và không được trả lại sau khi MFA đã bật (chỉ hiện ở trang thiết lập `/auth/mfa/setup` khi còn ở trạng thái chờ).

**Bật MFA (2 bước, `routes/authMfa.js`):**

1. `POST /auth/mfa/setup` sinh secret tạm (mã hoá vào `pendingTotpSecret`) → 303 sang `GET /auth/mfa/setup` (chỉ đọc) hiện QR + secret nhập tay.
2. Người dùng nhập một mã 6 chữ số: `POST /auth/mfa/enable` kiểm tra mã với secret tạm. Sai → 400, `mfaEnabled` vẫn `false`. Đúng → bật `mfaEnabled`, chuyển secret tạm sang `totpSecret` (mã hoá), xoá secret tạm, lưu `lastTotpStep`, phát **10 mã khôi phục** dạng `XXXX-XXXX-XXXX` (chỉ hiện một lần; DB lưu SHA-256 trong `RecoveryCode`).

**Đăng nhập SSR khi đã bật MFA:**

```
POST /auth/login (mật khẩu đúng, email đã xác minh)
  ├─ mfaEnabled = false → session id mới, userId → vào /dishes như cũ
  └─ mfaEnabled = true  → session id mới chỉ chứa pendingMfa (userId, next, rememberMe, tokenVersion, hết hạn 5 phút)
                          KHÔNG có userId → chưa vào được /admin, /auth/mfa → 303 /auth/mfa/verify
GET  /auth/mfa/verify   → nhập mã TOTP 6 số HOẶC mã khôi phục
POST /auth/mfa/verify
  ├─ đúng → clearLoginFailures → regenerate session id → gán userId → redirect next hoặc /dishes
  ├─ sai  → recordLoginFailure (dùng chung bộ đếm LoginAttempt với API), đủ 5 lần → khoá 15 phút (429)
  └─ dùng lại mã TOTP / mã khôi phục đã dùng → từ chối + khoá tạm ngay (429), xoá pendingMfa
```

- Phiên chờ MFA không có `Session.userId`; `attachCurrentUser` chỉ đọc `req.session.userId` nên `req.user = null`. `pendingMfa` còn lưu `tokenVersion`: nếu mật khẩu được đặt lại giữa chừng thì `tokenVersion` tăng và phiên chờ MFA bị từ chối.
- `GET /auth/login` và `POST /auth/mfa/cancel` xoá phiên chờ MFA. CSRF token vẫn bắt buộc cho mọi POST.

**Đăng nhập API/SPA khi đã bật MFA (`routes/api/auth.js`):**

- `POST /api/auth/login`: mật khẩu đúng nhưng `mfaEnabled` → trả `200 { ok:true, mfaRequired:true, mfaToken, expiresIn:300 }`, **không** trả `accessToken` và **không** đặt cookie refresh. `mfaToken` là JWT HS256 sống 5 phút với `purpose: 'mfa'`; `verifyAccessToken` từ chối mọi token có `purpose !== 'access'` nên `mfaToken` không gọi được API thay access token. Token cũng mang `tv` (tokenVersion) nên bị vô hiệu khi đặt lại mật khẩu.
- `POST /api/auth/mfa/verify { mfaToken, code | recoveryCode, rememberMe? }`: cùng logic kiểm tra/đếm sai/khoá như SSR; đúng → trả `accessToken` + refresh cookie như Bài 1.
- SPA `/spa/login` (`public/spa/app.js`) có bước 2 nhập mã TOTP hoặc mã khôi phục.

**Chống dùng lại mã:** mỗi mã TOTP tương ứng một bước thời gian (30 giây). Sau khi đúng, server cập nhật nguyên tử `User.lastTotpStep` bằng `updateMany` với điều kiện `lastTotpStep < step`; mã ở bước đã dùng (hoặc cũ hơn) bị từ chối và khoá tạm. Mã khôi phục được tiêu thụ nguyên tử bằng `RecoveryCode.updateMany WHERE usedAt IS NULL`; lần dùng thứ hai bị từ chối và khoá tạm.

**Thay đổi nhạy cảm phải xác thực lại:** `POST /auth/mfa/recovery-codes` và `POST /auth/mfa/disable` yêu cầu **mật khẩu hiện tại + mã TOTP (hoặc mã khôi phục) hiện tại** (`confirmFactor`). Tắt MFA xoá `totpSecret`, `pendingTotpSecret`, `lastTotpStep` và vô hiệu hoá mọi mã khôi phục.

**Đặt lại mật khẩu không tắt MFA:** `authService.consumePasswordReset` chỉ đổi `passwordHash`, tăng `tokenVersion`, thu hồi refresh token và xoá phiên SSR; không đụng `mfaEnabled`, `totpSecret`, `RecoveryCode`. Vì vậy sau khi đặt lại mật khẩu, lần đăng nhập kế tiếp vẫn qua bước MFA.

## 4. Hợp đồng API và mã lỗi bổ sung (Bài 2)

| Endpoint | Xác thực | Kết quả |
| --- | --- | --- |
| `POST /api/auth/login` | Không | Nếu bật MFA: `200 { ok:true, mfaRequired:true, mfaToken, expiresIn }` (không cookie refresh) |
| `POST /api/auth/mfa/verify` | `mfaToken` | `200 { accessToken, user }` + refresh cookie; `400 MFA_INVALID { attemptsRemaining }`; `401 UNAUTHORIZED` (mfaToken sai/hết hạn/tv cũ); `429 RATE_LIMITED { retryAfterSeconds }` (quá 5 lần sai hoặc dùng lại mã) |
| `POST/PATCH/DELETE /api/dishes`, `/api/chefs`, `/api/ingredients` | Bearer | `403 FORBIDDEN` khi role/ABAC không cho phép |

- `GET /api/dishes`, `GET /api/dishes/:id`: khách chỉ thấy món `published`; tài khoản role panel thấy cả `draft`.
- `publicUser` trả thêm `chefId`; `role`/`chefId` luôn đọc từ database.
- `POST /api/auth/register` vẫn bỏ qua `role` và luôn tạo `viewer`.

## 5. Tệp đã thêm / sửa

| Tệp | Nội dung |
| --- | --- |
| `lib/authz.js` (mới) | Bảng RBAC, `canRole`, `canCreateDish`, `canEditDish`, lý do từ chối 403 |
| `lib/mfa.js`, `lib/mfaService.js` (mới) | TOTP (otplib), mã hoá secret AES-256-GCM, mã khôi phục, chống dùng lại, xác thực lại |
| `routes/authMfa.js` (mới) + `views/auth/mfa-*.ejs` (mới) | Trang và luồng MFA SSR |
| `lib/authMiddleware.js` | `requirePanelAuth`, `requirePanelPermission`, `forbiddenPage`; bỏ bootstrap tự nâng quyền admin |
| `routes/adminDishes.js`, `routes/adminChefs.js`, `routes/adminIngredients.js` | Kiểm tra RBAC trước upload/ghi, ABAC khi mở form và PATCH, đọc lại DB khi PATCH |
| `routes/auth.js`, `routes/api/auth.js`, `lib/jwt.js`, `lib/apiAuth.js`, `lib/loginThrottle.js`, `lib/rateLimits.js`, `lib/roles.js` | MFA cho SSR + API, token `purpose`, khoá tạm khi dùng lại mã, role mặc định `viewer` |
| `routes/api/dishes.js`, `routes/api/chefs.js`, `routes/api/ingredients.js` | RBAC/ABAC cho API, trả `chefId`/`owner`/`status` |
| `routes/user.js`, `routes/catalog.js` | Trang công khai chỉ hiện món `published` |
| `app.js` | Gắn `requirePanelAuth` cho `/admin/*`, gắn `/auth/mfa`, đưa `authz` vào `res.locals` |
| `views/partials/header.ejs`, `views/admin/**` | Ẩn/hiện nút theo role (chỉ là giao diện), cột trạng thái/chủ sở hữu, chọn `status`/`chefId` chỉ cho admin |
| `public/spa/app.js`, `public/css/style.css` | Bước MFA khi đăng nhập SPA, ẩn/hiện nút theo role, giao diện trang MFA |
| `prisma/schema.prisma`, `scripts/migrate-bai2.js` (mới), `scripts/set-role.js` (mới), `package.json`, `.env.example` | Thay đổi dữ liệu thêm mới, script gán role, biến môi trường `MFA_ENCRYPTION_KEY`, `MFA_ISSUER` |

## 6. Chạy, cấu hình và kiểm tra

```
npm install
npm run migrate:bai2          # chỉ thêm cột/bảng mới (không xoá dữ liệu bài khác)
node scripts/prisma.js generate
npm start
```

- Biến môi trường (xem `.env.example`): `MFA_ENCRYPTION_KEY` (tối thiểu 32 ký tự; trống thì dùng `SESSION_SECRET`), `MFA_ISSUER` (mặc định `Bếp Nhà`).
- Gán role (chạy ở server, không qua form):
  ```
  npm run set:role -- user@example.com viewer
  npm run set:role -- editor@example.com editor 3
  npm run set:role -- admin@example.com admin
  ```
- Bật MFA: đăng nhập SSR → `/auth/mfa` → **Bật MFA** → quét QR hoặc nhập secret → nhập mã 6 số → lưu 10 mã khôi phục.
- Kiểm tra nhanh (ví dụ curl):
  ```
  # 1. Chưa đăng nhập vào /admin/dishes → 303 /auth/login?next=...
  curl -i http://localhost:3000/admin/dishes
  # 2. Đăng nhập API tài khoản bật MFA → mfaRequired, không có accessToken
  curl -s -X POST http://localhost:3000/api/auth/login -H "Content-Type: application/json" \
    -d '{"email":"admin@example.com","password":"..."}'
  # 3. Dùng mfaToken làm Bearer → 401; gọi /api/auth/mfa/verify kèm mã TOTP → 200 accessToken
  ```

**Đối chiếu nghiệm thu:**

| Kịch bản nghiệm thu | Hành vi đã cài |
| --- | --- |
| Chưa đăng nhập, vào quản trị | 303 tới `/auth/login?next=...` |
| Đăng nhập nhưng thiếu role để ghi | 403 (trang thông báo), dữ liệu không đổi; viewer/editor xoá bị chặn |
| Có role nhưng thuộc tính món không thoả | Editor mở form/PATCH món đầu bếp khác hoặc món `published` → 403 |
| Mở form sửa, rồi đổi quyền/status trước khi gửi | PATCH đọc lại user + món từ DB → 403, dữ liệu không đổi |
| Gửi PATCH trực tiếp, bỏ qua form | Cùng kết quả như qua form (cùng middleware + kiểm tra trong handler) |
| Sửa role/chủ sở hữu trong hidden field | Bị bỏ qua; editor luôn nhận `chefId` từ tài khoản và `status = draft`; `role` không bao giờ đọc từ form |
| Mật khẩu đúng, chưa nhập OTP | Phiên chỉ có `pendingMfa` (không có `userId`), `/admin` → 303 login; API không cấp `accessToken`/refresh cookie |
| OTP sai quá giới hạn / mã dùng lại | 5 lần sai → khoá 15 phút; dùng lại mã TOTP hoặc mã khôi phục → từ chối + khoá tạm ngay |
| Recovery code dùng lần hai | Bị từ chối (SQL cập nhật `usedAt` có điều kiện, chỉ 1 lần thắng) |
| Reset password xong, đăng nhập | Reset thu hồi phiên/token nhưng giữ MFA; lần đăng nhập sau vẫn qua bước MFA |

## 7. Ghi chú và giới hạn còn lại

- Tài khoản role cũ `customer` (nếu còn trong database) bị chặn khỏi `/admin` (403); migration đổi các tài khoản đang có role `customer` sang `viewer`. Tài khoản mới luôn là `viewer`.
- `chefId` của món là **đầu bếp sở hữu** (ABAC) tách biệt với quan hệ nhiều-nhiều `chefs` (những đầu bếp có thể chế biến món, giữ từ Block 8). Món cũ chưa có `chefId` nên chỉ admin sửa/xoá được cho tới khi admin gán chủ sở hữu.
- TOTP dựa trên đồng hồ; server chấp nhận lệch ±30 giây. Mất thiết bị: dùng mã khôi phục, hoặc quản trị viên gỡ `mfaEnabled`/`totpSecret` bằng công cụ database nếu cần.
- `lastTotpStep` chỉ chống dùng lại trong phạm vi một tài khoản; mã TOTP là yếu tố thứ hai sau mật khẩu, không thay thế mật khẩu.
- Các cột MFA (`mfaEnabled`, `totpSecret`, `pendingTotpSecret`, `lastTotpStep`) là cột đã có sẵn của database dùng chung; Bài 2 dùng lại thay vì tạo thêm cột `mfaSecret` trùng chức năng.
