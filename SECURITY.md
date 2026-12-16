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
