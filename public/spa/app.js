/* Ứng dụng web CSR cho API (Bài 1).
 * - Gọi API bằng fetch + header Authorization: Bearer <accessToken>.
 * - Access token chỉ giữ trong bộ nhớ (biến state), KHÔNG ghi localStorage/sessionStorage.
 * - Refresh token nằm trong cookie httpOnly, SameSite=Strict (server đặt).
 * - 401: thử làm mới token một lần; nếu vẫn 401 thì xoá token và về trang đăng nhập.
 * - Route guard /spa/admin/* chỉ là giao diện; API vẫn kiểm tra token ở server.
 */
(() => {
  'use strict';

  const app = document.getElementById('app');
  const navLinks = document.getElementById('spa-nav');
  const authBox = document.getElementById('spa-auth');

  const state = { accessToken: null, user: null, flash: null };
  let renderSeq = 0;

  const ROLE_LABELS = { customer: 'Khách', viewer: 'Người xem', editor: 'Biên tập viên', admin: 'Quản trị viên' };

  // Bài 2: bản sao quy tắc RBAC/ABAC phía client — CHỈ để ẩn/hiện giao diện.
  // Server luôn kiểm tra lại role, chefId, status trên dữ liệu đọc từ database.
  const PANEL_ROLES = ['viewer', 'editor', 'admin'];
  function isPanelUser(user) { return Boolean(user && PANEL_ROLES.includes(user.role)); }
  function canRole(role, action) {
    if (action === 'read') return PANEL_ROLES.includes(role);
    if (action === 'delete') return role === 'admin';
    return role === 'editor' || role === 'admin';
  }
  function canCreateDish(user) {
    return Boolean(user && (user.role === 'admin' || (user.role === 'editor' && user.chefId)));
  }
  function canEditDish(user, dish) {
    if (!user || !dish) return false;
    if (user.role === 'admin') return true;
    if (user.role !== 'editor' || !user.chefId) return false;
    return Number(dish.chefId) === Number(user.chefId) && dish.status === 'draft';
  }

  // ---------------- DOM helpers ----------------
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key in node) {
        try { node[key] = value; } catch (error) { node.setAttribute(key, value); }
      } else {
        node.setAttribute(key, value === true ? '' : value);
      }
    }
    for (const child of children.flat(Infinity)) {
      if (child === undefined || child === null || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function clear(node) {
    node.replaceChildren();
  }

  function errorBox(messages) {
    return h('div', { class: 'error-box', role: 'alert' }, messages.map((message) => h('p', { text: message })));
  }

  function field(labelText, control, hint) {
    return h('div', { class: 'field' },
      h('label', { htmlFor: control.id, text: labelText }),
      control,
      hint ? h('p', { class: 'hint', text: hint }) : null
    );
  }

  function setFlash(type, text) {
    state.flash = { type, text };
  }

  function consumeFlash() {
    const flash = state.flash;
    state.flash = null;
    return flash;
  }

  function safeNext(value) {
    if (typeof value !== 'string') return null;
    if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
    if (!value.startsWith('/spa/')) return null;
    return value;
  }

  // ---------------- Lớp gọi API ----------------
  class ApiError extends Error {
    constructor(message, code, status) {
      super(message);
      this.code = code;
      this.status = status;
    }
  }

  async function parseJson(response) {
    try { return await response.json(); } catch (error) { return null; }
  }

  function clearSession() {
    state.accessToken = null;
    state.user = null;
  }

  async function refreshSession() {
    try {
      const response = await fetch('/api/auth/refresh', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' }
      });
      const data = await parseJson(response);
      if (!response.ok || !data || !data.ok || !data.accessToken) {
        clearSession();
        return false;
      }
      state.accessToken = data.accessToken;
      state.user = data.user;
      return true;
    } catch (error) {
      clearSession();
      return false;
    }
  }

  async function api(path, options = {}) {
    const { method = 'GET', body, auth = true, retry = true } = options;
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && state.accessToken) headers.Authorization = `Bearer ${state.accessToken}`;

    let response;
    try {
      response = await fetch(path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
        cache: 'no-store'
      });
    } catch (error) {
      throw new ApiError('Không kết nối được máy chủ. Vui lòng thử lại.', 'NETWORK_ERROR', 0);
    }

    const data = await parseJson(response);
    const payload = data || { ok: false, error: 'INTERNAL_ERROR', message: 'Phản hồi không hợp lệ từ máy chủ.' };

    // 401: xoá token và về trang đăng nhập (thử làm mới token một lần trước).
    if (response.status === 401 && retry && !path.startsWith('/api/auth/')) {
      const refreshed = await refreshSession();
      if (refreshed) return api(path, { ...options, retry: false });
      clearSession();
      navigateTo('/spa/login?next=' + encodeURIComponent(location.pathname + location.search), { replace: true });
      throw new ApiError('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.', 'UNAUTHORIZED', 401);
    }

    return { response, data: payload };
  }

  // ---------------- Router ----------------
  const routes = [
    { re: /^\/spa\/dishes$/, view: renderDishes },
    { re: /^\/spa\/login$/, view: renderLogin, guestOnly: true },
    { re: /^\/spa\/register$/, view: renderRegister, guestOnly: true },
    { re: /^\/spa\/verify-otp$/, view: renderVerifyOtp, guestOnly: true },
    { re: /^\/spa\/forgot-password$/, view: renderForgotPassword, guestOnly: true },
    { re: /^\/spa\/reset-password\/([^/]+)$/, view: renderResetPassword, guestOnly: true },
    { re: /^\/spa\/admin\/?$/, view: () => navigateTo('/spa/admin/dishes', { replace: true }), guarded: true },
    { re: /^\/spa\/admin\/dishes$/, view: renderAdminDishes, guarded: true },
    { re: /^\/spa\/admin\/chefs$/, view: renderAdminChefs, guarded: true },
    { re: /^\/spa\/admin\/ingredients$/, view: renderAdminIngredients, guarded: true }
  ];

  function navigateTo(path, { replace = false } = {}) {
    if (replace) history.replaceState(null, '', path);
    else history.pushState(null, '', path);
    render();
  }

  function renderNav() {
    clear(navLinks);
    clear(authBox);
    navLinks.append(h('a', { href: '/spa/dishes', 'data-link': true, text: 'Thực đơn (API)' }));
    if (isPanelUser(state.user)) navLinks.append(h('a', { href: '/spa/admin/dishes', 'data-link': true, text: 'Quản trị (API)' }));
    navLinks.append(h('a', { href: '/dishes', text: 'Bản SSR' }));

    if (state.user) {
      authBox.append(
        h('span', { class: 'nav-user' },
          'Chào, ', h('strong', { text: state.user.name }), ' ',
          h('span', { class: 'badge badge-admin', text: ROLE_LABELS[state.user.role] || state.user.role })
        )
      );
      authBox.append(h('a', { class: 'nav-login', href: '/auth/mfa', text: 'Bảo mật MFA' }));
      authBox.append(h('button', {
        type: 'button',
        class: 'button button-secondary button-small',
        text: 'Đăng xuất',
        onClick: logout
      }));
    } else {
      authBox.append(h('a', { class: 'nav-login', href: '/spa/login', 'data-link': true, text: 'Đăng nhập' }));
      authBox.append(h('a', { class: 'button button-small', href: '/spa/register', 'data-link': true, text: 'Đăng ký' }));
    }
  }

  async function logout() {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' }
      });
    } catch (error) { /* Bỏ qua lỗi mạng khi đăng xuất. */ }
    clearSession();
    setFlash('success', 'Đã đăng xuất.');
    navigateTo('/spa/dishes');
  }

  async function render() {
    const seq = ++renderSeq;
    const ctx = { path: location.pathname, match: null, stale: () => seq !== renderSeq };
    const route = routes.find((item) => item.re.test(ctx.path));
    renderNav();

    if (!route) {
      clear(app);
      app.append(errorBox(['404 - Không tìm thấy trang.']), h('p', null, h('a', { href: '/spa/dishes', 'data-link': true, text: '← Về thực đơn' })));
      return;
    }
    ctx.match = ctx.path.match(route.re);

    if (route.guestOnly && state.user) {
      navigateTo('/spa/dishes', { replace: true });
      return;
    }
    if (route.guarded && !state.user) {
      // Route guard cho /spa/admin/*: chưa có phiên thì chuyển về đăng nhập.
      navigateTo('/spa/login?next=' + encodeURIComponent(ctx.path + location.search), { replace: true });
      return;
    }
    if (route.guarded && !isPanelUser(state.user)) {
      // Chỉ là giao diện: API vẫn trả 403 nếu tài khoản không đủ quyền.
      clear(app);
      app.append(errorBox(['Tài khoản của bạn không có quyền vào khu vực quản trị (cần role viewer, editor hoặc admin).']));
      return;
    }

    clear(app);
    const flash = consumeFlash();
    if (flash) app.append(h('div', { class: `flash flash-${flash.type}`, role: 'status', text: flash.text }));

    try {
      await route.view(app, ctx);
    } catch (error) {
      if (ctx.stale()) return;
      if (error instanceof ApiError) {
        app.append(errorBox([error.message]));
      } else {
        console.error(error);
        app.append(errorBox(['Đã có lỗi xảy ra. Vui lòng thử lại.']));
      }
    }
  }

  document.addEventListener('click', (event) => {
    const link = event.target.closest('a[data-link]');
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const url = new URL(link.href, location.origin);
    if (url.origin !== location.origin) return;
    event.preventDefault();
    navigateTo(url.pathname + url.search);
  });
  window.addEventListener('popstate', render);

  // ---------------- View: thực đơn công khai ----------------
  function formatPrice(value) {
    return Number(value).toLocaleString('vi-VN') + ' ₫';
  }

  function dishCard(dish) {
    return h('article', { class: 'dish-card' },
      h('div', { class: 'image-preview image-placeholder', 'aria-label': 'Chưa có ảnh' },
        dish.imageUrl ? h('img', { class: 'image-preview', src: dish.imageUrl, alt: dish.name }) : 'Bếp Nhà'
      ),
      h('div', { class: 'dish-card-body' },
        h('p', { class: 'eyebrow', text: dish.category }),
        h('h2', { text: dish.name }),
        h('p', { class: 'price', text: formatPrice(dish.price) }),
        dish.chefs && dish.chefs.length ? h('p', { text: 'Đầu bếp: ' + dish.chefs.map((chef) => chef.name).join(', ') }) : null,
        h('p', null, h('span', { class: `badge ${dish.available ? '' : 'badge-unavailable'}`, text: dish.available ? 'Đang phục vụ' : 'Tạm hết' }))
      )
    );
  }

  async function renderDishes(container, ctx) {
    const params = new URLSearchParams(location.search);
    const q = params.get('q') || '';
    const page = Math.max(Number(params.get('page')) || 1, 1);

    container.append(
      h('section', { class: 'hero' },
        h('div', null,
          h('p', { class: 'eyebrow', text: 'Ứng dụng API (JWT)' }),
          h('h1', { text: 'Hương vị nhà, gọi từ REST API.' }),
          h('p', { text: 'Trang này là web CSR: trình duyệt gọi /api/dishes bằng fetch. Tìm kiếm và phân trang do API trả về, không cần token.' })
        ),
        h('div', { class: 'hero-art', 'aria-hidden': 'true' })
      )
    );

    const searchInput = h('input', { type: 'text', name: 'q', value: q, placeholder: 'Tìm tên món ăn...', 'aria-label': 'Tìm tên món ăn' });
    const searchForm = h('form', {
      class: 'search-form',
      onSubmit: (event) => {
        event.preventDefault();
        const next = new URLSearchParams();
        if (searchInput.value.trim()) next.set('q', searchInput.value.trim());
        navigateTo('/spa/dishes' + (next.toString() ? '?' + next.toString() : ''));
      }
    }, searchInput, h('button', { type: 'submit', text: 'Tìm món' }));
    container.append(searchForm);

    const listBox = h('div', null, h('p', { class: 'hint', text: 'Đang tải thực đơn…' }));
    container.append(listBox);

    const query = new URLSearchParams({ page: String(page), limit: '6' });
    if (q) query.set('q', q);
    const { data } = await api('/api/dishes?' + query.toString(), { auth: false });
    if (ctx.stale()) return;

    clear(listBox);
    if (!data.ok) {
      listBox.append(errorBox([data.message || 'Không tải được thực đơn.']));
      return;
    }

    const { items, pagination } = data;
    listBox.append(h('div', { class: 'section-heading' },
      h('div', null, h('p', { class: 'eyebrow', text: 'Từ căn bếp' }), h('h2', { text: 'Thực đơn hôm nay' })),
      h('p', { text: `${pagination.total} món ăn` })
    ));

    if (items.length === 0) {
      listBox.append(h('div', { class: 'panel empty-state', text: 'Không tìm thấy món ăn phù hợp. Hãy thử từ khóa khác nhé.' }));
    } else {
      const grid = h('div', { class: 'dish-grid' });
      for (const dish of items) grid.append(dishCard(dish));
      listBox.append(grid);
    }

    const goToPage = (nextPage) => {
      const next = new URLSearchParams();
      if (q) next.set('q', q);
      if (nextPage > 1) next.set('page', String(nextPage));
      navigateTo('/spa/dishes' + (next.toString() ? '?' + next.toString() : ''));
    };
    listBox.append(h('div', { class: 'spa-pager' },
      h('button', { type: 'button', class: 'button button-secondary', text: '← Trang trước', disabled: pagination.page <= 1, onClick: () => goToPage(pagination.page - 1) }),
      h('span', { class: 'hint', text: `Trang ${pagination.page} / ${pagination.totalPages}` }),
      h('button', { type: 'button', class: 'button button-secondary', text: 'Trang sau →', disabled: pagination.page >= pagination.totalPages, onClick: () => goToPage(pagination.page + 1) })
    ));
  }

  // ---------------- CAPTCHA (API trả SVG + token đã ký) ----------------
  function captchaWidget() {
    const stateCaptcha = { token: null };
    const input = h('input', { id: 'captcha', type: 'text', name: 'captcha', maxlength: '5', autocomplete: 'off', placeholder: 'Nhập mã trong hình', required: true });
    const image = h('img', { class: 'captcha-image', width: '190', height: '64', alt: 'Mã xác nhận' });

    async function load() {
      try {
        const { data } = await api('/api/auth/captcha', { auth: false });
        if (data.ok) {
          stateCaptcha.token = data.captchaToken;
          image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data.svg);
          input.value = '';
        }
      } catch (error) { /* Lỗi mạng sẽ hiện khi gửi form. */ }
    }

    const row = h('div', { class: 'field' },
      h('label', { htmlFor: 'captcha', text: 'Mã xác nhận' }),
      h('div', { class: 'spa-captcha-row' },
        input,
        image,
        h('button', { type: 'button', class: 'button button-secondary button-small', text: 'Đổi mã', onClick: load })
      ),
      h('p', { class: 'hint', text: 'Nhập các ký tự trong hình. Mã chỉ dùng một lần và hết hạn sau vài phút.' })
    );

    return {
      row,
      input,
      load,
      token: () => stateCaptcha.token,
      reset: load,
      setVisible(visible) { row.hidden = !visible; input.required = visible; if (visible) load(); }
    };
  }

  // ---------------- View: đăng nhập (2 bước nếu tài khoản bật MFA) ----------------
  function renderLogin(container) {
    const params = new URLSearchParams(location.search);
    const next = safeNext(params.get('next'));
    const errorSlot = h('div');

    const emailInput = h('input', { id: 'login-email', type: 'email', maxlength: '254', required: true, autocomplete: 'email', value: params.get('email') || '' });
    const passwordInput = h('input', { id: 'login-password', type: 'password', maxlength: '72', required: true, autocomplete: 'current-password' });
    const rememberInput = h('input', { id: 'login-remember', type: 'checkbox' });
    const mfaCodeInput = h('input', { id: 'login-mfa-code', class: 'otp-input', type: 'text', inputmode: 'numeric', maxlength: '6', autocomplete: 'one-time-code', placeholder: '••••••' });
    const mfaRecoveryInput = h('input', { id: 'login-mfa-recovery', type: 'text', maxlength: '20', autocomplete: 'off', placeholder: 'XXXX-XXXX-XXXX' });
    const mfaBox = h('div', { class: 'form-stack', hidden: true },
      h('div', { class: 'notice-box', text: 'Tài khoản đã bật xác thực hai bước. Nhập mã 6 chữ số trong ứng dụng xác thực hoặc một mã khôi phục.' }),
      field('Mã xác thực (TOTP)', mfaCodeInput),
      field('Hoặc mã khôi phục', mfaRecoveryInput)
    );
    const captcha = captchaWidget();
    captcha.setVisible(false);
    let captchaRequired = false;
    let mfaToken = null;

    const submitButton = h('button', { type: 'submit', text: 'Đăng nhập' });
    const form = h('form', {
      class: 'form-stack',
      onSubmit: async (event) => {
        event.preventDefault();
        clear(errorSlot);
        submitButton.disabled = true;
        try {
          if (mfaToken) {
            // Bước 2: đổi token chờ MFA + mã TOTP/mã khôi phục lấy access token.
            const mfaBody = { mfaToken, rememberMe: rememberInput.checked };
            if (mfaCodeInput.value.trim()) mfaBody.code = mfaCodeInput.value.trim();
            if (mfaRecoveryInput.value.trim()) mfaBody.recoveryCode = mfaRecoveryInput.value.trim();
            const { data } = await api('/api/auth/mfa/verify', { method: 'POST', body: mfaBody, auth: false });
            if (data.ok) {
              state.accessToken = data.accessToken;
              state.user = data.user;
              setFlash('success', `Xin chào ${data.user.name}, bạn đã đăng nhập.`);
              navigateTo(next || '/spa/admin/dishes');
              return;
            }
            if (data.error === 'UNAUTHORIZED') {
              mfaToken = null;
              mfaBox.hidden = true;
              submitButton.textContent = 'Đăng nhập';
              errorSlot.append(errorBox([data.message || 'Phiên xác thực đã hết hạn. Vui lòng đăng nhập lại.']));
            } else {
              errorSlot.append(errorBox([data.message || 'Xác thực hai bước thất bại.']));
            }
            return;
          }

          const body = {
            email: emailInput.value.trim(),
            password: passwordInput.value,
            rememberMe: rememberInput.checked
          };
          if (captchaRequired) {
            body.captcha = captcha.input.value.trim();
            body.captchaToken = captcha.token();
          }
          const { data } = await api('/api/auth/login', { method: 'POST', body, auth: false });
          if (data.ok && data.mfaRequired) {
            mfaToken = data.mfaToken;
            mfaBox.hidden = false;
            submitButton.textContent = 'Xác thực MFA';
            mfaCodeInput.focus();
            return;
          }
          if (data.ok) {
            state.accessToken = data.accessToken;
            state.user = data.user;
            setFlash('success', `Xin chào ${data.user.name}, bạn đã đăng nhập.`);
            navigateTo(next || '/spa/admin/dishes');
            return;
          }
          if (data.error === 'CAPTCHA_REQUIRED' || data.error === 'CAPTCHA_INVALID') {
            captchaRequired = true;
            captcha.setVisible(true);
          } else if (data.error === 'INVALID_CREDENTIALS' && data.captchaRequired && !captchaRequired) {
            captchaRequired = true;
            captcha.setVisible(true);
          }
          errorSlot.append(errorBox([data.message || 'Đăng nhập thất bại.']));
          if (data.error === 'ACCOUNT_NOT_ACTIVATED') {
            errorSlot.append(h('p', { class: 'hint' }, h('a', {
              href: '/spa/verify-otp?email=' + encodeURIComponent(body.email),
              'data-link': true,
              text: 'Nhập mã xác minh để kích hoạt tài khoản'
            })));
          }
        } catch (error) {
          errorSlot.append(errorBox([error.message]));
        } finally {
          submitButton.disabled = false;
        }
      }
    },
      field('Email', emailInput),
      field('Mật khẩu', passwordInput),
      captcha.row,
      mfaBox,
      h('label', { class: 'check-row' }, rememberInput, ' Ghi nhớ đăng nhập 30 ngày'),
      h('div', { class: 'button-row' },
        submitButton,
        h('a', { class: 'button button-secondary', href: '/spa/register', 'data-link': true, text: 'Tạo tài khoản' })
      ),
      h('p', { class: 'hint' }, h('a', { href: '/spa/forgot-password', 'data-link': true, text: 'Quên mật khẩu?' }))
    );

    container.append(h('section', { class: 'auth-shell' },
      h('div', { class: 'auth-intro' },
        h('p', { class: 'eyebrow', text: 'Ứng dụng API (CSR)' }),
        h('h1', { text: 'Đăng nhập bằng JWT.' }),
        h('p', { class: 'page-intro', text: 'Access token chỉ được giữ trong bộ nhớ của trang; refresh token nằm trong cookie httpOnly. Role luôn do server đọc từ database.' }),
        h('ul', { class: 'auth-points' },
          h('li', { text: 'Sai mật khẩu nhiều lần sẽ phải nhập CAPTCHA, rồi bị khoá tạm.' }),
          h('li', { text: 'Tài khoản bật MFA phải nhập thêm mã TOTP hoặc mã khôi phục mới nhận được access token.' }),
          h('li', { text: 'Không lưu token trong localStorage hay sessionStorage.' })
        )
      ),
      h('div', { class: 'panel auth-card' },
        h('p', { class: 'eyebrow', text: 'Thành viên' }),
        h('h2', { text: 'Đăng nhập' }),
        errorSlot,
        form
      )
    ));
  }

  // ---------------- View: đăng ký ----------------
  function renderRegister(container) {
    const errorSlot = h('div');
    const nameInput = h('input', { id: 'reg-name', type: 'text', maxlength: '60', required: true, autocomplete: 'name' });
    const emailInput = h('input', { id: 'reg-email', type: 'email', maxlength: '254', required: true, autocomplete: 'email' });
    const passwordInput = h('input', { id: 'reg-password', type: 'password', minlength: '8', maxlength: '72', required: true, autocomplete: 'new-password' });
    const confirmInput = h('input', { id: 'reg-confirm', type: 'password', minlength: '8', maxlength: '72', required: true, autocomplete: 'new-password' });
    const captcha = captchaWidget();
    captcha.load();
    const submitButton = h('button', { type: 'submit', text: 'Tạo tài khoản' });

    const form = h('form', {
      class: 'form-stack',
      onSubmit: async (event) => {
        event.preventDefault();
        clear(errorSlot);
        submitButton.disabled = true;
        const body = {
          name: nameInput.value.trim(),
          email: emailInput.value.trim(),
          password: passwordInput.value,
          confirmPassword: confirmInput.value,
          captcha: captcha.input.value.trim(),
          captchaToken: captcha.token()
        };
        try {
          const { data } = await api('/api/auth/register', { method: 'POST', body, auth: false });
          if (data.ok) {
            setFlash('success', data.message || 'Đã gửi mã xác minh tới email của bạn.');
            navigateTo('/spa/verify-otp?email=' + encodeURIComponent(body.email));
            return;
          }
          errorSlot.append(errorBox([data.message || 'Đăng ký thất bại.']));
          if (data.error === 'CAPTCHA_INVALID' || data.error === 'CAPTCHA_REQUIRED') captcha.reset();
        } catch (error) {
          errorSlot.append(errorBox([error.message]));
        } finally {
          submitButton.disabled = false;
        }
      }
    },
      field('Họ và tên', nameInput),
      field('Email', emailInput),
      field('Mật khẩu', passwordInput, 'Ít nhất 8 ký tự, có cả chữ và số.'),
      field('Nhập lại mật khẩu', confirmInput),
      captcha.row,
      h('div', { class: 'button-row' },
        submitButton,
        h('a', { class: 'button button-secondary', href: '/spa/login', 'data-link': true, text: 'Đã có tài khoản' })
      )
    );

    container.append(h('section', { class: 'auth-shell' },
      h('div', { class: 'auth-intro' },
        h('p', { class: 'eyebrow', text: 'Thành viên Bếp Nhà' }),
        h('h1', { text: 'Tạo tài khoản bằng API.' }),
        h('p', { class: 'page-intro', text: 'Sau khi gửi biểu mẫu, bạn sẽ nhận mã xác minh 6 chữ số qua email để kích hoạt tài khoản.' }),
        h('ul', { class: 'auth-points' },
          h('li', { text: 'Mật khẩu được băm bằng bcrypt ở server.' }),
          h('li', { text: 'Role trong body bị bỏ qua: tài khoản mới luôn có role viewer.' })
        )
      ),
      h('div', { class: 'panel auth-card' },
        h('p', { class: 'eyebrow', text: 'Thành viên Bếp Nhà' }),
        h('h2', { text: 'Đăng ký tài khoản' }),
        errorSlot,
        form
      )
    ));
  }

  // ---------------- View: nhập OTP kích hoạt ----------------
  function renderVerifyOtp(container) {
    const params = new URLSearchParams(location.search);
    const errorSlot = h('div');
    const messageSlot = h('div');
    const emailInput = h('input', { id: 'otp-email', type: 'email', maxlength: '254', required: true, autocomplete: 'email', value: params.get('email') || '' });
    const codeInput = h('input', { id: 'otp-code', class: 'otp-input', type: 'text', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '6', required: true, autocomplete: 'one-time-code' });
    const submitButton = h('button', { type: 'submit', text: 'Kích hoạt tài khoản' });
    const resendButton = h('button', { type: 'button', class: 'link-button', text: 'Gửi lại mã xác minh', onClick: async () => {
      clear(errorSlot);
      clear(messageSlot);
      try {
        const { data } = await api('/api/auth/resend-otp', { method: 'POST', body: { email: emailInput.value.trim() }, auth: false });
        if (data.ok) messageSlot.append(h('div', { class: 'flash flash-success', role: 'status', text: data.message }));
        else errorSlot.append(errorBox([data.message || 'Không gửi lại được mã.']));
      } catch (error) { errorSlot.append(errorBox([error.message])); }
    } });

    const form = h('form', {
      class: 'form-stack',
      onSubmit: async (event) => {
        event.preventDefault();
        clear(errorSlot);
        clear(messageSlot);
        submitButton.disabled = true;
        try {
          const { data } = await api('/api/auth/verify-otp', {
            method: 'POST',
            body: { email: emailInput.value.trim(), code: codeInput.value.trim() },
            auth: false
          });
          if (data.ok) {
            setFlash('success', data.message || 'Tài khoản đã được kích hoạt. Vui lòng đăng nhập.');
            navigateTo('/spa/login?email=' + encodeURIComponent(emailInput.value.trim()));
            return;
          }
          errorSlot.append(errorBox([data.message || 'Mã xác minh không đúng.']));
        } catch (error) {
          errorSlot.append(errorBox([error.message]));
        } finally {
          submitButton.disabled = false;
        }
      }
    },
      field('Email đã đăng ký', emailInput),
      field('Mã xác minh', codeInput, 'Gồm 6 chữ số trong email vừa gửi.'),
      h('div', { class: 'button-row' }, submitButton, h('a', { class: 'button button-secondary', href: '/spa/login', 'data-link': true, text: 'Về đăng nhập' }))
    );

    container.append(h('section', { class: 'auth-shell' },
      h('div', { class: 'auth-intro' },
        h('p', { class: 'eyebrow', text: 'Bước 2 / 2' }),
        h('h1', { text: 'Nhập mã xác minh để kích hoạt tài khoản.' }),
        h('p', { class: 'page-intro', text: 'Mã có hiệu lực 10 phút, chỉ dùng một lần. Kích hoạt qua API không trả accessToken; bạn cần đăng nhập riêng.' }),
        h('ul', { class: 'auth-points' },
          h('li', { text: 'Mỗi lần gửi lại, mã cũ hết hiệu lực ngay.' }),
          h('li', { text: 'Nhập sai quá 5 lần thì cần gửi lại mã mới.' })
        )
      ),
      h('div', { class: 'panel auth-card' },
        h('p', { class: 'eyebrow', text: 'Xác minh email' }),
        h('h2', { text: 'Nhập mã xác minh' }),
        errorSlot,
        messageSlot,
        form,
        h('div', { class: 'resend-form' }, resendButton)
      )
    ));
  }

  // ---------------- View: quên mật khẩu ----------------
  function renderForgotPassword(container) {
    const errorSlot = h('div');
    const resultSlot = h('div');
    const emailInput = h('input', { id: 'forgot-email', type: 'email', maxlength: '254', required: true, autocomplete: 'email' });
    const submitButton = h('button', { type: 'submit', text: 'Gửi liên kết đặt lại' });

    const form = h('form', {
      class: 'form-stack',
      onSubmit: async (event) => {
        event.preventDefault();
        clear(errorSlot);
        clear(resultSlot);
        submitButton.disabled = true;
        try {
          const { data } = await api('/api/auth/forgot-password', { method: 'POST', body: { email: emailInput.value.trim() }, auth: false });
          if (data.ok) {
            clear(form);
            resultSlot.append(
              h('div', { class: 'flash flash-info', role: 'status', text: data.message }),
              h('div', { class: 'button-row' }, h('a', { class: 'button', href: '/spa/login', 'data-link': true, text: 'Về trang đăng nhập' }))
            );
          } else {
            errorSlot.append(errorBox([data.message || 'Không gửi được yêu cầu.']));
          }
        } catch (error) {
          errorSlot.append(errorBox([error.message]));
        } finally {
          submitButton.disabled = false;
        }
      }
    },
      field('Email đã đăng ký', emailInput),
      h('div', { class: 'button-row' }, submitButton, h('a', { class: 'button button-secondary', href: '/spa/login', 'data-link': true, text: 'Về đăng nhập' }))
    );

    container.append(h('section', { class: 'auth-shell' },
      h('div', { class: 'auth-intro' },
        h('p', { class: 'eyebrow', text: 'Khôi phục truy cập' }),
        h('h1', { text: 'Quên mật khẩu? Gửi liên kết đặt lại.' }),
        h('p', { class: 'page-intro', text: 'Nếu email tồn tại, server gửi một liên kết dùng một lần tới trang đặt lại mật khẩu. Phản hồi luôn giống nhau để không tiết lộ email nào có tài khoản.' }),
        h('ul', { class: 'auth-points' },
          h('li', { text: 'Liên kết hết hạn sau 30 phút và chỉ dùng được một lần.' }),
          h('li', { text: 'Đặt lại mật khẩu sẽ thu hồi mọi phiên và mọi JWT đã cấp.' })
        )
      ),
      h('div', { class: 'panel auth-card' },
        h('p', { class: 'eyebrow', text: 'Đặt lại mật khẩu' }),
        h('h2', { text: 'Tìm tài khoản của bạn' }),
        errorSlot,
        resultSlot,
        form
      )
    ));
  }

  // ---------------- View: đặt lại mật khẩu (mở từ link email) ----------------
  async function renderResetPassword(container, ctx) {
    const token = decodeURIComponent(ctx.match[1]);
    const { data } = await api('/api/auth/reset-password/' + encodeURIComponent(token), { auth: false, retry: false });
    if (ctx.stale()) return;

    const errorSlot = h('div');
    const passwordInput = h('input', { id: 'reset-password', type: 'password', minlength: '8', maxlength: '72', required: true, autocomplete: 'new-password' });
    const confirmInput = h('input', { id: 'reset-confirm', type: 'password', minlength: '8', maxlength: '72', required: true, autocomplete: 'new-password' });
    const panel = h('div', { class: 'panel auth-card' },
      h('p', { class: 'eyebrow', text: 'Mật khẩu mới' }),
      h('h2', { text: 'Đặt lại mật khẩu' })
    );

    if (!data.ok) {
      panel.append(
        errorBox([data.message || 'Liên kết không hợp lệ hoặc đã hết hạn.']),
        h('div', { class: 'button-row' }, h('a', { class: 'button', href: '/spa/forgot-password', 'data-link': true, text: 'Yêu cầu liên kết mới' }))
      );
    } else {
      panel.append(errorSlot, h('form', {
        class: 'form-stack',
        onSubmit: async (event) => {
          event.preventDefault();
          clear(errorSlot);
          try {
            const result = await api('/api/auth/reset-password/' + encodeURIComponent(token), {
              method: 'POST',
              body: { password: passwordInput.value, confirmPassword: confirmInput.value },
              auth: false
            });
            if (result.data.ok) {
              setFlash('success', result.data.message || 'Đặt lại mật khẩu thành công. Vui lòng đăng nhập bằng mật khẩu mới.');
              navigateTo('/spa/login');
              return;
            }
            errorSlot.append(errorBox([result.data.message || 'Không đặt lại được mật khẩu.']));
          } catch (error) {
            errorSlot.append(errorBox([error.message]));
          }
        }
      },
        field('Mật khẩu mới', passwordInput, 'Ít nhất 8 ký tự, có cả chữ và số.'),
        field('Nhập lại mật khẩu mới', confirmInput),
        h('div', { class: 'button-row' },
          h('button', { type: 'submit', text: 'Lưu mật khẩu mới' }),
          h('a', { class: 'button button-secondary', href: '/spa/login', 'data-link': true, text: 'Huỷ' })
        )
      ));
    }

    container.append(h('section', { class: 'auth-shell' },
      h('div', { class: 'auth-intro' },
        h('p', { class: 'eyebrow', text: 'Bảo mật tài khoản' }),
        h('h1', { text: 'Tạo mật khẩu mới.' }),
        h('p', { class: 'page-intro', text: 'Mở trang này chưa tiêu thụ token. Token chỉ bị tiêu thụ khi bạn gửi biểu mẫu đặt lại mật khẩu.' })
      ),
      panel
    ));
  }

  // ---------------- Dùng chung cho trang quản trị API ----------------
  function adminHeader(active) {
    const tab = (key, href, label) => h('a', {
      class: 'button' + (active === key ? '' : ' button-secondary'),
      href,
      'data-link': true,
      text: label
    });
    return [
      h('p', { class: 'eyebrow', text: 'Khu vực quản trị · API (Bearer JWT)' }),
      h('h1', { text: 'Quản lý dữ liệu nhà hàng' }),
      h('p', { class: 'page-intro', text: 'Trang này gọi API bằng access token trong bộ nhớ. Route guard chỉ là giao diện; server vẫn kiểm tra token và quyền ở mọi request.' }),
      h('div', { class: 'button-row' },
        tab('dishes', '/spa/admin/dishes', 'Món ăn'),
        tab('chefs', '/spa/admin/chefs', 'Đầu bếp'),
        tab('ingredients', '/spa/admin/ingredients', 'Nguyên liệu')
      )
    ];
  }

  function checkboxGroup(title, items, labelFn) {
    const entries = [];
    const box = h('fieldset', { class: 'relation-picker' }, h('legend', { text: title }));
    for (const item of items) {
      const input = h('input', { type: 'checkbox', value: String(item.id) });
      entries.push({ id: item.id, input });
      box.append(h('label', { class: 'check-row' }, input, ' ', labelFn(item)));
    }
    if (items.length === 0) box.append(h('span', { class: 'hint', text: 'Chưa có dữ liệu để chọn.' }));
    return {
      box,
      selected: () => entries.filter((entry) => entry.input.checked).map((entry) => entry.id),
      setSelected: (ids) => entries.forEach((entry) => { entry.input.checked = ids.includes(entry.id); })
    };
  }

  async function renderAdminDishes(container, ctx) {
    const [dishesRes, chefsRes, ingredientsRes] = await Promise.all([
      api('/api/dishes?limit=50'),
      api('/api/chefs'),
      api('/api/ingredients')
    ]);
    if (ctx.stale()) return;
    if (!dishesRes.data.ok) {
      container.append(errorBox([dishesRes.data.message || 'Không tải được danh sách món.']));
      return;
    }

    const dishes = dishesRes.data.items;
    const chefs = chefsRes.data.ok ? chefsRes.data.items : [];
    const ingredients = ingredientsRes.data.ok ? ingredientsRes.data.items : [];

    const errorSlot = h('div');
    const user = state.user;
    const isAdmin = user.role === 'admin';
    const canCreate = canCreateDish(user);
    let editingId = null;

    const nameInput = h('input', { id: 'dish-name', type: 'text', maxlength: '120', required: true });
    const descriptionInput = h('textarea', { id: 'dish-description' });
    const priceInput = h('input', { id: 'dish-price', type: 'number', step: '0.01', min: '0', required: true });
    const categoryInput = h('input', { id: 'dish-category', type: 'text', maxlength: '80' });
    const imageInput = h('input', { id: 'dish-image', type: 'text', maxlength: '500', placeholder: '/uploads/... hoặc https://...' });
    const availableInput = h('input', { id: 'dish-available', type: 'checkbox', checked: true });
    const statusSelect = h('select', { id: 'dish-status' },
      h('option', { value: 'draft', text: 'draft — Bản nháp' }),
      h('option', { value: 'published', text: 'published — Đã xuất bản' })
    );
    const ownerSelect = h('select', { id: 'dish-owner' },
      h('option', { value: '', text: '— Không gán —' }),
      ...chefs.map((chef) => h('option', { value: String(chef.id), text: `${chef.name} (#${chef.id})` }))
    );
    const chefChecks = checkboxGroup('Đầu bếp có thể chế biến', chefs, (chef) => `${chef.name} · ${chef.specialty}`);
    const ingredientChecks = checkboxGroup('Nguyên liệu cần có', ingredients, (ingredient) => `${ingredient.name} · ${ingredient.unit}`);

    const submitButton = h('button', { type: 'submit', text: 'Thêm món ăn' });
    const cancelButton = h('button', { type: 'button', class: 'button button-secondary', text: 'Huỷ sửa', hidden: true, onClick: resetForm });

    function resetForm() {
      editingId = null;
      nameInput.value = '';
      descriptionInput.value = '';
      priceInput.value = '';
      categoryInput.value = '';
      imageInput.value = '';
      availableInput.checked = true;
      statusSelect.value = 'published';
      ownerSelect.value = '';
      chefChecks.setSelected([]);
      ingredientChecks.setSelected([]);
      submitButton.textContent = 'Thêm món ăn';
      cancelButton.hidden = true;
      clear(errorSlot);
    }

    function startEdit(dish) {
      editingId = dish.id;
      nameInput.value = dish.name;
      descriptionInput.value = dish.description || '';
      priceInput.value = dish.price;
      categoryInput.value = dish.category || '';
      imageInput.value = dish.imageUrl || '';
      availableInput.checked = Boolean(dish.available);
      statusSelect.value = dish.status || 'published';
      ownerSelect.value = dish.chefId ? String(dish.chefId) : '';
      chefChecks.setSelected(dish.chefs.map((chef) => chef.id));
      ingredientChecks.setSelected(dish.ingredients.map((ingredient) => ingredient.id));
      submitButton.textContent = 'Lưu thay đổi';
      cancelButton.hidden = false;
      clear(errorSlot);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    const form = h('form', {
      class: 'form-stack',
      onSubmit: async (event) => {
        event.preventDefault();
        clear(errorSlot);
        submitButton.disabled = true;
        const payload = {
          name: nameInput.value.trim(),
          description: descriptionInput.value.trim(),
          price: Number.parseFloat(priceInput.value),
          category: categoryInput.value.trim(),
          available: availableInput.checked,
          imageUrl: imageInput.value.trim() || null,
          chefIds: chefChecks.selected(),
          ingredientIds: ingredientChecks.selected()
        };
        // Chỉ admin gửi status/chefId; API/server bỏ qua hai trường này với role editor.
        if (isAdmin) {
          payload.status = statusSelect.value;
          payload.chefId = ownerSelect.value ? Number(ownerSelect.value) : null;
        }
        try {
          const { data } = editingId
            ? await api('/api/dishes/' + editingId, { method: 'PATCH', body: payload })
            : await api('/api/dishes', { method: 'POST', body: payload });
          if (data.ok) {
            setFlash('success', editingId ? 'Đã cập nhật món ăn.' : 'Đã thêm món ăn.');
            render();
            return;
          }
          errorSlot.append(errorBox([data.message || 'Lưu món ăn thất bại.']));
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 401)) errorSlot.append(errorBox([error.message]));
        } finally {
          submitButton.disabled = false;
        }
      }
    },
      field('Tên món', nameInput),
      field('Mô tả', descriptionInput),
      field('Giá (VNĐ)', priceInput),
      field('Danh mục', categoryInput),
      chefChecks.box,
      ingredientChecks.box,
      field('URL ảnh (tùy chọn)', imageInput),
      h('label', { class: 'check-row' }, availableInput, ' Đang phục vụ'),
      ...(isAdmin ? [
        field('Trạng thái (chỉ admin)', statusSelect),
        field('Đầu bếp sở hữu (chỉ admin)', ownerSelect)
      ] : []),
      h('div', { class: 'button-row' }, submitButton, cancelButton)
    );

    const rows = dishes.map((dish, index) => h('tr', null,
      h('td', { class: 'row-number', text: String(index + 1) }),
      h('td', null, h('strong', { text: dish.name })),
      h('td', { text: dish.status === 'draft' ? 'draft' : 'published' }),
      h('td', { text: dish.owner ? `${dish.owner.name} (#${dish.owner.id})` : 'Chưa gán' }),
      h('td', { text: dish.chefs.map((chef) => chef.name).join(', ') || 'Chưa phân công' }),
      h('td', { text: formatPrice(dish.price) }),
      h('td', { class: 'actions' },
        canEditDish(user, dish) ? h('button', { type: 'button', class: 'link-button', text: 'Sửa', onClick: () => startEdit(dish) }) : null,
        canEditDish(user, dish) && canRole(user.role, 'delete') ? ' ' : null,
        canRole(user.role, 'delete') ? h('button', {
          type: 'button',
          class: 'link-button',
          text: 'Xoá',
          onClick: async () => {
            if (!window.confirm(`Xoá món "${dish.name}"?`)) return;
            try {
              const { data } = await api('/api/dishes/' + dish.id, { method: 'DELETE' });
              if (data.ok) { setFlash('success', 'Đã xoá món ăn.'); render(); }
              else setFlash('error', data.message || 'Không xoá được món ăn.');
            } catch (error) { setFlash('error', error.message); }
          }
        }) : null
      )
    ));

    container.append(
      ...adminHeader('dishes'),
      ...(!canCreate ? [h('div', { class: 'notice-box', text: isPanelUser(user) ? (user.role === 'editor' ? 'Tài khoản biên tập viên chưa được gán hồ sơ đầu bếp (chefId) nên chưa thể tạo món mới.' : 'Tài khoản chỉ có quyền xem (viewer): không thể thêm, sửa hoặc xoá.') : 'Không có quyền truy cập.' })] : []),
      h('div', { class: canCreate ? 'admin-grid' : '' },
        canCreate ? h('section', { class: 'panel' }, h('h2', { text: editingId ? `Sửa món #${editingId}` : 'Thêm món mới' }), isAdmin ? null : h('div', { class: 'notice-box', text: 'Món do biên tập viên tạo tự động nhận chefId từ tài khoản và ở trạng thái draft.' }), errorSlot, form) : null,
        h('section', { class: 'panel' },
          h('div', { class: 'section-heading' }, h('div', null, h('h2', { text: 'Danh sách món ăn' }), h('p', { text: `${dishes.length} món` }))),
          dishes.length === 0
            ? h('div', { class: 'empty-state', text: 'Chưa có món ăn nào.' })
            : h('div', { class: 'table-wrap' }, h('table', null,
                h('thead', null, h('tr', null, ['STT', 'Tên món', 'Trạng thái', 'Đầu bếp sở hữu', 'Đầu bếp', 'Giá', 'Hành động'].map((label) => h('th', { text: label })))),
                h('tbody', null, rows)
              ))
        )
      )
    );
  }

  async function renderResourceAdmin(container, ctx, options) {
    const { active, title, endpoint, itemLabel, fields, columns, submitLabel } = options;
    const { data } = await api(endpoint);
    if (ctx.stale()) return;
    if (!data.ok) {
      container.append(errorBox([data.message || 'Không tải được dữ liệu.']));
      return;
    }

    const items = data.items || [];
    const user = state.user;
    const canCreate = canRole(user.role, 'create');
    const canUpdate = canRole(user.role, 'update');
    const canDelete = canRole(user.role, 'delete');
    const errorSlot = h('div');
    let editingId = null;
    const inputs = {};

    const submitButton = h('button', { type: 'submit', text: submitLabel });
    const cancelButton = h('button', { type: 'button', class: 'button button-secondary', text: 'Huỷ sửa', hidden: true, onClick: resetForm });

    function resetForm() {
      editingId = null;
      for (const item of fields) inputs[item.name].value = '';
      submitButton.textContent = submitLabel;
      cancelButton.hidden = true;
      clear(errorSlot);
    }

    function startEdit(record) {
      editingId = record.id;
      for (const item of fields) inputs[item.name].value = record[item.name] || '';
      submitButton.textContent = 'Lưu thay đổi';
      cancelButton.hidden = false;
      clear(errorSlot);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    const form = h('form', {
      class: 'form-stack',
      onSubmit: async (event) => {
        event.preventDefault();
        clear(errorSlot);
        submitButton.disabled = true;
        const payload = {};
        for (const item of fields) payload[item.name] = inputs[item.name].value.trim();
        try {
          const { data: result } = editingId
            ? await api(endpoint + '/' + editingId, { method: 'PATCH', body: payload })
            : await api(endpoint, { method: 'POST', body: payload });
          if (result.ok) {
            setFlash('success', editingId ? `Đã cập nhật ${itemLabel}.` : `Đã thêm ${itemLabel}.`);
            render();
            return;
          }
          errorSlot.append(errorBox([result.message || 'Lưu dữ liệu thất bại.']));
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 401)) errorSlot.append(errorBox([error.message]));
        } finally {
          submitButton.disabled = false;
        }
      }
    },
      ...fields.map((item) => {
        inputs[item.name] = h('input', { id: 'res-' + item.name, type: 'text', maxlength: '200', required: item.required !== false });
        return field(item.label, inputs[item.name]);
      }),
      h('div', { class: 'button-row' }, submitButton, cancelButton)
    );

    const rows = items.map((record, index) => h('tr', null,
      h('td', { class: 'row-number', text: String(index + 1) }),
      ...columns.map((column) => h('td', { text: column(record) })),
      h('td', { class: 'actions' },
        canUpdate ? h('button', { type: 'button', class: 'link-button', text: 'Sửa', onClick: () => startEdit(record) }) : null,
        canUpdate && canDelete ? ' ' : null,
        canDelete ? h('button', {
          type: 'button',
          class: 'link-button',
          text: 'Xoá',
          onClick: async () => {
            if (!window.confirm(`Xoá ${itemLabel} "${record.name}"?`)) return;
            try {
              const { data: result } = await api(endpoint + '/' + record.id, { method: 'DELETE' });
              if (result.ok) { setFlash('success', `Đã xoá ${itemLabel}.`); render(); }
              else setFlash('error', result.message || `Không xoá được ${itemLabel}.`);
            } catch (error) { setFlash('error', error.message); }
          }
        }) : null
      )
    ));

    container.append(
      ...adminHeader(active),
      h('div', { class: canCreate ? 'admin-grid' : '' },
        canCreate ? h('section', { class: 'panel' }, h('h2', { text: editingId ? `Sửa ${itemLabel} #${editingId}` : title }), errorSlot, form) : null,
        h('section', { class: 'panel' },
          h('div', { class: 'section-heading' }, h('div', null, h('h2', { text: 'Danh sách' }), h('p', { text: `${items.length} bản ghi` }))),
          items.length === 0
            ? h('div', { class: 'empty-state', text: 'Chưa có dữ liệu.' })
            : h('div', { class: 'table-wrap' }, h('table', null,
                h('thead', null, h('tr', null, ['STT', ...options.columnLabels, 'Hành động'].map((label) => h('th', { text: label })))),
                h('tbody', null, rows)
              ))
        )
      )
    );
  }

  function renderAdminChefs(container, ctx) {
    return renderResourceAdmin(container, ctx, {
      active: 'chefs',
      title: 'Thêm đầu bếp',
      itemLabel: 'đầu bếp',
      endpoint: '/api/chefs',
      submitLabel: 'Thêm đầu bếp',
      fields: [
        { name: 'name', label: 'Tên đầu bếp' },
        { name: 'specialty', label: 'Chuyên môn' },
        { name: 'imageUrl', label: 'URL ảnh (tùy chọn)', required: false }
      ],
      columnLabels: ['Tên đầu bếp', 'Chuyên môn', 'Món phụ trách'],
      columns: [
        (chef) => chef.name,
        (chef) => chef.specialty,
        (chef) => (chef.dishes && chef.dishes.length ? chef.dishes.map((dish) => dish.name).join(', ') : 'Chưa phân công')
      ]
    });
  }

  function renderAdminIngredients(container, ctx) {
    return renderResourceAdmin(container, ctx, {
      active: 'ingredients',
      title: 'Thêm nguyên liệu',
      itemLabel: 'nguyên liệu',
      endpoint: '/api/ingredients',
      submitLabel: 'Thêm nguyên liệu',
      fields: [
        { name: 'name', label: 'Tên nguyên liệu' },
        { name: 'unit', label: 'Đơn vị tính' },
        { name: 'imageUrl', label: 'URL ảnh (tùy chọn)', required: false }
      ],
      columnLabels: ['Tên nguyên liệu', 'Đơn vị tính', 'Món sử dụng'],
      columns: [
        (ingredient) => ingredient.name,
        (ingredient) => ingredient.unit,
        (ingredient) => (ingredient.dishes && ingredient.dishes.length ? ingredient.dishes.map((dish) => dish.name).join(', ') : 'Chưa sử dụng')
      ]
    });
  }

  // ---------------- Khởi động ----------------
  async function boot() {
    // Thử khôi phục phiên từ refresh token (cookie httpOnly) trước khi định tuyến.
    await refreshSession();
    if (state.accessToken && !state.user) {
      try {
        const { data } = await api('/api/auth/me', { retry: false });
        if (data.ok) state.user = data.user;
      } catch (error) { clearSession(); }
    }
    render();
  }

  boot();
})();
