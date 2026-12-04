import { renderChatPage } from './chat.js';

const main = document.querySelector('#app-main');
const toast = document.querySelector('#app-toast');
const apiRoot = `${(window.APP_CONFIG?.apiBaseUrl || window.location.origin).replace(/\/+$/, '')}/api`;
let routeVersion = 0;
let toastTimer;
let listObserver;
let activeList;
let activeChatCleanup;
let accessToken = null;
let currentUser = null;
let mfaChallenge = null;
let pendingMfaSecret = null;
const listPageSize = 24;
const listRestoreMaximum = 1008;

class ApiError extends Error {
  constructor(status, payload) {
    super(payload?.error?.message || 'Không thể hoàn thành yêu cầu.');
    this.status = status;
    this.code = payload?.error?.code || 'REQUEST_FAILED';
    this.fields = payload?.error?.fields || {};
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function formatPrice(value) {
  return `${Number(value).toLocaleString('vi-VN')} ₫`;
}

function assetUrl(url) {
  return new URL(url, window.APP_CONFIG?.apiBaseUrl || window.location.origin).href;
}

async function request(endpoint, options = {}) {
  const headers = new Headers(options.headers || {});
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  const init = { method: options.method || 'GET', headers };

  if (options.body instanceof FormData) {
    init.body = options.body;
  } else if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    init.body = JSON.stringify(options.body);
  }

  let response;
  try {
    response = await fetch(`${apiRoot}${endpoint}`, init);
  } catch {
    throw new ApiError(0, {
      error: {
        code: 'NETWORK_ERROR',
        message: 'Không kết nối được API. Hãy kiểm tra server và cấu hình origin.'
      }
    });
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError(response.status, {
      error: { code: 'INVALID_RESPONSE', message: 'API trả về dữ liệu không hợp lệ.' }
    });
  }

  if (!response.ok || payload.ok !== true) throw new ApiError(response.status, payload);
  return payload.data;
}

function imageMarkup(imageUrl, alt, className = 'image-preview') {
  if (!imageUrl) {
    return `<div class="${className} image-placeholder" role="img" aria-label="Chưa có ảnh">Bếp Nhà</div>`;
  }
  return `<img class="${className}" src="${escapeHtml(assetUrl(imageUrl))}" alt="${escapeHtml(alt)}">`;
}

function showToast(message, isError = false) {
  if (!toast) return;
  window.clearTimeout(toastTimer);
  toast.className = `toast${isError ? ' toast-error' : ''}`;
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = window.setTimeout(() => { toast.hidden = true; }, 3600);
}

function hasAuthenticatedRole(role) {
  return Boolean(currentUser?.roles?.includes(role));
}

function canWritePhotos() {
  return Boolean(currentUser && (
    hasAuthenticatedRole('editor') ||
    (hasAuthenticatedRole('admin') && currentUser.mfaEnabled)
  ));
}

function canManagePhoto(photo) {
  if (!currentUser) return false;
  if (hasAuthenticatedRole('admin') && currentUser.mfaEnabled) return true;
  return hasAuthenticatedRole('editor') && photo.createdById === currentUser.id;
}

function canWriteContent() {
  return Boolean(currentUser && (
    hasAuthenticatedRole('editor') ||
    (hasAuthenticatedRole('admin') && currentUser.mfaEnabled)
  ));
}

function canManageContent(record, resource, action = 'write') {
  if (!currentUser) return false;
  if (hasAuthenticatedRole('admin') && currentUser.mfaEnabled) return true;
  if (action === 'delete' && ['chefs', 'ingredients'].includes(resource)) return false;
  return hasAuthenticatedRole('editor') && record.createdById === currentUser.id;
}

function setLoading(title = 'Đang tải dữ liệu') {
  main.innerHTML = `
    <section class="panel loading-panel" role="status" aria-live="polite">
      <div><div class="spinner" aria-hidden="true"></div>${escapeHtml(title)}...</div>
    </section>`;
}

function setError(error, retryPath = window.location.pathname + window.location.search) {
  main.innerHTML = `
    <section class="panel not-found" role="alert">
      <p class="eyebrow">${error.status === 404 ? 'Không tìm thấy' : 'Có lỗi xảy ra'}</p>
      <strong>${escapeHtml(error.message)}</strong>
      <p class="hint">${escapeHtml(error.code)}</p>
      <button type="button" data-retry="${escapeHtml(retryPath)}">Thử lại</button>
      <a class="button button-secondary" href="/dishes" data-link>Về thực đơn</a>
    </section>`;
}

function renderNotFound() {
  main.innerHTML = `
    <section class="panel not-found" role="status">
      <p class="eyebrow">404</p>
      <strong>Trang này không tồn tại.</strong>
      <p class="hint">Kiểm tra lại đường dẫn hoặc quay về thực đơn.</p>
      <a class="button" href="/dishes" data-link>Về thực đơn</a>
    </section>`;
}

function routeFromLocation() {
  const pathname = decodeURIComponent(window.location.pathname);
  const query = new URLSearchParams(window.location.search);
  if (pathname === '/chat') return { name: 'chat' };
  if (pathname === '/login') return { name: 'auth-login' };
  if (pathname === '/register') return { name: 'auth-register' };
  if (pathname === '/activate') return { name: 'auth-activate', token: query.get('token') || '' };
  if (pathname === '/resend-activation') return { name: 'auth-resend-activation' };
  if (pathname === '/forgot-password') return { name: 'auth-forgot' };
  if (pathname === '/reset-password') return { name: 'auth-reset', token: query.get('token') || '' };
  if (pathname === '/mfa') return { name: 'auth-mfa' };
  if (pathname === '/account') return { name: 'auth-account' };
  if (pathname === '/' || pathname === '/dishes') return { name: 'dish-list', query };
  if (pathname === '/gallery') return { name: 'gallery-list', query };
  let match = pathname.match(/^\/dishes\/([^/]+)$/);
  if (match) return { name: 'dish-detail', id: match[1] };

  match = pathname.match(/^\/gallery\/([^/]+)\/edit$/);
  if (match) return { name: 'gallery-edit', id: match[1] };
  match = pathname.match(/^\/gallery\/([^/]+)$/);
  if (match) return { name: 'gallery-detail', id: match[1] };

  match = pathname.match(/^\/admin\/(dishes|chefs|ingredients)$/);
  if (match) return { name: 'admin-list', resource: match[1] };
  match = pathname.match(/^\/admin\/(dishes|chefs|ingredients)\/new$/);
  if (match) return { name: 'admin-form', resource: match[1], mode: 'create' };
  match = pathname.match(/^\/admin\/(dishes|chefs|ingredients)\/([^/]+)\/(edit|delete)$/);
  if (match) {
    return {
      name: match[3] === 'edit' ? 'admin-form' : 'admin-delete',
      resource: match[1],
      id: match[2],
      mode: match[3] === 'edit' ? 'edit' : 'delete'
    };
  }
  return { name: 'not-found' };
}

function navigate(path, { replace = false } = {}) {
  if (replace) window.history.replaceState({}, '', path);
  else window.history.pushState({}, '', path);
  window.scrollTo({ top: 0, behavior: 'smooth' });
  renderRoute();
}

function currentListState(query, resource) {
  const parsedPage = Number(query.get('page') || 1);
  return {
    q: query.get('q') || '',
    mode: resource === 'dishes' ? (query.get('mode') || 'basic') : 'basic',
    category: query.get('category') || '',
    minPrice: query.get('minPrice') || '',
    maxPrice: query.get('maxPrice') || '',
    available: query.get('available') || '',
    sort: query.get('sort') || 'id_desc',
    pageSize: listPageSize,
    page: Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1
  };
}

function paginationFor(resource) {
  if (resource === 'chefs') return 'more';
  if (resource === 'ingredients') return 'infinite';
  return 'pages';
}

function paginationLabel(resource) {
  return ({
    dishes: 'Số trang',
    chefs: 'Tải thêm',
    ingredients: 'Cuộn vô hạn'
  })[resource];
}

function listUrl(pathname, state, page = 1) {
  const params = new URLSearchParams();
  if (state.q) params.set('q', state.q);
  if (state.mode !== 'basic') params.set('mode', state.mode);
  if (state.category) params.set('category', state.category);
  if (state.minPrice) params.set('minPrice', state.minPrice);
  if (state.maxPrice) params.set('maxPrice', state.maxPrice);
  if (state.available) params.set('available', state.available);
  if (state.sort !== 'id_desc') params.set('sort', state.sort);
  if (page > 1) params.set('page', String(page));
  const search = params.toString();
  return search ? `${pathname}?${search}` : pathname;
}

function listApiUrl(resource, state, page, pageSize) {
  const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (state.q) params.set('q', state.q);
  if (resource === 'dishes') {
    params.set('mode', state.mode);
    if (state.category) params.set('category', state.category);
    if (state.minPrice) params.set('minPrice', state.minPrice);
    if (state.maxPrice) params.set('maxPrice', state.maxPrice);
    if (state.available) params.set('available', state.available);
  }
  if (state.sort !== 'id_desc') params.set('sort', state.sort);
  return `/${resource}?${params.toString()}`;
}

function catalogForm(resource, state, categories = []) {
  const dishList = resource === 'dishes';
  const rankedSearch = dishList && ['fulltext', 'fuzzy'].includes(state.mode);
  const searchDescription = state.mode === 'advanced'
    ? 'Tìm một phần tên và kết hợp từ khóa, danh mục, khoảng giá, trạng thái bằng điều kiện AND.'
    : state.mode === 'fulltext'
      ? 'PostgreSQL tìm trong tên và mô tả bằng cấu hình simple; hỗ trợ từ khóa có hoặc không dấu.'
      : state.mode === 'fuzzy'
        ? 'Tìm tên gần giống với pg_trgm, ngưỡng similarity 0.3; hỗ trợ từ khóa có hoặc không dấu.'
        : 'Tìm chuỗi con trong tên không phân biệt hoa/thường, có hoặc không dấu.';
  return `
    <form class="catalog-filters panel" data-catalog-form data-resource="${resource}">
      <div class="filter-grid">
        <label class="field">
          <span class="field-label">Từ khóa</span>
          <input type="search" name="q" value="${escapeHtml(state.q)}" placeholder="Tên ${escapeHtml(resourceLabel(resource))}..." maxlength="200" ${rankedSearch ? 'required' : ''}>
        </label>
        ${dishList ? `
          <label class="field">
            <span class="field-label">Kiểu tìm kiếm</span>
            <select name="mode">
              <option value="basic" ${state.mode === 'basic' ? 'selected' : ''}>Basic · một phần tên</option>
              <option value="advanced" ${state.mode === 'advanced' ? 'selected' : ''}>Advanced · AND bộ lọc</option>
              <option value="fulltext" ${state.mode === 'fulltext' ? 'selected' : ''}>Full-text · tên và mô tả</option>
              <option value="fuzzy" ${state.mode === 'fuzzy' ? 'selected' : ''}>Fuzzy · gần giống (0.3)</option>
            </select>
          </label>
          <label class="field">
            <span class="field-label">Danh mục</span>
            <select name="category">
              <option value="">Tất cả danh mục</option>
              ${categories.map((category) => `<option value="${escapeHtml(category)}" ${state.category === category ? 'selected' : ''}>${escapeHtml(category)}</option>`).join('')}
            </select>
          </label>
          <label class="field">
            <span class="field-label">Giá từ</span>
            <input type="number" name="minPrice" min="0" step="1000" value="${escapeHtml(state.minPrice)}">
          </label>
          <label class="field">
            <span class="field-label">Giá đến</span>
            <input type="number" name="maxPrice" min="0" step="1000" value="${escapeHtml(state.maxPrice)}">
          </label>
          <label class="field">
            <span class="field-label">Trạng thái</span>
            <select name="available">
              <option value="">Tất cả</option>
              <option value="true" ${state.available === 'true' ? 'selected' : ''}>Còn bán</option>
              <option value="false" ${state.available === 'false' ? 'selected' : ''}>Tạm hết</option>
            </select>
          </label>` : ''}
        ${rankedSearch
          ? '<p class="hint relevance-note">Thứ tự kết quả được xếp theo điểm liên quan giảm dần, ID tăng dần.</p>'
          : `<label class="field">
          <span class="field-label">Sắp xếp</span>
          <select name="sort">
            <option value="id_desc" ${state.sort === 'id_desc' ? 'selected' : ''}>Mới cập nhật</option>
            <option value="name_asc" ${state.sort === 'name_asc' ? 'selected' : ''}>Tên A → Z</option>
            <option value="name_desc" ${state.sort === 'name_desc' ? 'selected' : ''}>Tên Z → A</option>
            ${dishList ? `
              <option value="price_asc" ${state.sort === 'price_asc' ? 'selected' : ''}>Giá tăng dần</option>
              <option value="price_desc" ${state.sort === 'price_desc' ? 'selected' : ''}>Giá giảm dần</option>` : ''}
        </select>
        </label>`}
      </div>
      <p class="hint">${dishList
        ? `${searchDescription} Tìm kiếm và lọc trên toàn bộ danh sách món ở server trước khi phân trang.`
        : `Tìm kiếm và sắp xếp trên toàn bộ danh sách ${escapeHtml(resourceLabel(resource))} ở server trước khi phân trang.`}
        Có thể nhập từ khóa tiếng Việt không dấu. Kết quả có ảnh thật được ưu tiên lên đầu. Danh sách này dùng phân trang kiểu <strong>${paginationLabel(resource)}</strong>.</p>
      <div class="button-row">
        <button type="submit">Áp dụng</button>
        <a class="button button-secondary" href="${escapeHtml(listUrl(window.location.pathname, { ...state, q: '', mode: 'basic', category: '', minPrice: '', maxPrice: '', available: '', sort: 'id_desc' }))}" data-link>Xóa điều kiện</a>
      </div>
    </form>`;
}

function listPaginationMarkup(resource, state, page, totalPages, total, loadedCount) {
  const pagination = paginationFor(resource);
  if (pagination !== 'pages') {
    const hasMore = loadedCount < total;
    if (!hasMore) return '<p class="hint">Đã hiển thị toàn bộ kết quả.</p>';
    return `
      <div class="load-more-area">
        ${pagination === 'more'
          ? `<button type="button" data-load-more ${activeList?.loading ? 'disabled' : ''}>Tải thêm</button>`
          : ''}
        <span class="hint">${loadedCount} / ${total} kết quả</span>
        ${pagination === 'infinite'
          ? '<div class="infinite-sentinel" data-infinite-sentinel aria-hidden="true"></div>'
          : ''}
      </div>`;
  }
  if (totalPages <= 1) return '';

  const first = Math.max(1, page - 2);
  const last = Math.min(totalPages, page + 2);
  const pages = [];
  if (first > 1) pages.push(1, ...(first > 2 ? ['ellipsis'] : []));
  for (let number = first; number <= last; number += 1) pages.push(number);
  if (last < totalPages) pages.push(...(last < totalPages - 1 ? ['ellipsis'] : []), totalPages);

  return `
    <nav class="pagination" aria-label="Phân trang">
      <a class="button button-secondary" href="${escapeHtml(listUrl(window.location.pathname, state, Math.max(1, page - 1)))}" data-link ${page <= 1 ? 'aria-disabled="true" tabindex="-1"' : ''}>Trước</a>
      ${pages.map((number) => number === 'ellipsis'
        ? '<span aria-hidden="true">…</span>'
        : `<a class="page-number${number === page ? ' current-page' : ''}" href="${escapeHtml(listUrl(window.location.pathname, state, number))}" data-link ${number === page ? 'aria-current="page"' : ''}>${number}</a>`).join('')}
      <a class="button button-secondary" href="${escapeHtml(listUrl(window.location.pathname, state, Math.min(totalPages, page + 1)))}" data-link ${page >= totalPages ? 'aria-disabled="true" tabindex="-1"' : ''}>Sau</a>
    </nav>`;
}

function startInfiniteScroll(version) {
  listObserver?.disconnect();
  if (!activeList || paginationFor(activeList.resource) !== 'infinite') return;
  const sentinel = main.querySelector('[data-infinite-sentinel]');
  if (!sentinel || !('IntersectionObserver' in window)) return;
  listObserver = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) loadNextListPage(version);
  }, { rootMargin: '240px' });
  listObserver.observe(sentinel);
}

async function loadNextListPage(version) {
  const listing = activeList;
  if (!listing || listing.version !== version || routeVersion !== version ||
      listing.loading || listing.items.length >= listing.total) return;
  listing.loading = true;
  const nextPage = Math.ceil(listing.items.length / listPageSize) + 1;
  const button = main.querySelector('[data-load-more]');
  if (button) button.disabled = true;
  try {
    const result = await request(listApiUrl(listing.resource, listing.state, nextPage, listPageSize));
    if (activeList !== listing || routeVersion !== version) return;
    listing.items.push(...result.items);
    listing.total = result.total;
    listing.page = Math.max(1, Math.ceil(listing.items.length / listPageSize));
    window.history.pushState({}, '', listUrl(window.location.pathname, listing.state, listing.page));
    renderActiveListItems(listing);
    startInfiniteScroll(version);
  } catch (error) {
    if (activeList === listing && routeVersion === version) showToast(error.message, true);
  } finally {
    listing.loading = false;
    const currentButton = main.querySelector('[data-load-more]');
    if (currentButton) currentButton.disabled = false;
  }
}

function renderActiveListItems(listing) {
  if (listing.resource === 'dishes') {
    const grid = main.querySelector('[data-list-items]');
    grid.innerHTML = listing.items.length
      ? listing.items.map(renderDishCard).join('')
      : '<div class="panel empty-state">Không tìm thấy món ăn phù hợp.</div>';
  } else {
    const body = main.querySelector('[data-list-items]');
    const firstItemIndex = paginationFor(listing.resource) === 'pages'
      ? (listing.page - 1) * listPageSize
      : 0;
    body.innerHTML = listing.items.length
      ? listing.items.map((record, index) =>
        renderAdminRow(listing.resource, record, firstItemIndex + index)).join('')
      : `<tr><td colspan="6" class="empty-state">Chưa có ${escapeHtml(resourceLabel(listing.resource))} nào phù hợp.</td></tr>`;
  }
  const controls = main.querySelector('[data-list-pagination]');
  if (controls) {
    controls.innerHTML = listPaginationMarkup(
      listing.resource, listing.state, listing.page, listing.totalPages,
      listing.total, listing.items.length
    );
  }
}

function resourceLabel(resource) {
  return ({ dishes: 'món ăn', chefs: 'đầu bếp', ingredients: 'nguyên liệu' })[resource];
}

function resourceTitle(resource) {
  return ({ dishes: 'Món ăn', chefs: 'Đầu bếp', ingredients: 'Nguyên liệu' })[resource];
}

function renderDishCard(dish) {
  return `
    <article class="dish-card">
      <a href="/dishes/${dish.id}" data-link aria-label="Xem món ${escapeHtml(dish.name)}">
        ${imageMarkup(dish.imageUrl, dish.name)}
      </a>
      <div class="dish-card-body">
        <p class="eyebrow">${escapeHtml(dish.category)}</p>
        <h2><a href="/dishes/${dish.id}" data-link>${escapeHtml(dish.name)}</a></h2>
        <p class="price">${formatPrice(dish.price)}</p>
        <p><span class="badge ${dish.available ? '' : 'badge-unavailable'}">${dish.available ? 'Đang phục vụ' : 'Tạm hết'}</span></p>
        <p>Đầu bếp: ${escapeHtml((dish.chefs || []).map((chef) => chef.name).join(', ') || 'Chưa phân công')}</p>
      </div>
    </article>`;
}

async function renderDishList(version, query) {
  setLoading('Đang tải thực đơn');
  try {
    const state = currentListState(query, 'dishes');
    const result = await request(listApiUrl('dishes', state, state.page, listPageSize));
    if (version !== routeVersion) return;
    const page = result.page;
    if (page !== state.page) {
      state.page = page;
      window.history.replaceState({}, '', listUrl('/dishes', state, page));
    }
    activeList = {
      resource: 'dishes',
      state,
      pagination: paginationFor('dishes'),
      page,
      totalPages: result.totalPages,
      total: result.total,
      items: result.items,
      loading: false,
      version
    };
    main.innerHTML = `
      <div class="spa-page">
        <section class="hero">
          <div>
            <p class="eyebrow">Món ngon mỗi ngày</p>
            <h1>Hương vị nhà, nâng niu từng bữa ăn.</h1>
            <p>Khám phá thực đơn được chuẩn bị từ nguyên liệu tươi ngon và sự chăm chút của căn bếp.</p>
          </div>
          <div class="hero-art" aria-hidden="true"></div>
        </section>
        <div class="spa-heading">
          <div><p class="eyebrow">Từ căn bếp của chúng tôi</p><h2>Thực đơn hôm nay</h2></div>
          <p>${result.total.toLocaleString('vi-VN')} món ăn</p>
        </div>
        ${catalogForm('dishes', state, result.categories)}
        <p class="hint">Đang xem trang ${page} / ${result.totalPages}; mở lại URL sẽ khôi phục đúng trang này.</p>
        <div class="dish-grid" data-list-items></div>
        <div data-list-pagination></div>
      </div>`;
    renderActiveListItems(activeList);
    startInfiniteScroll(version);
  } catch (error) {
    if (version === routeVersion) setError(error);
  }
}

async function renderDishDetail(version, id) {
  setLoading('Đang tải chi tiết món ăn');
  try {
    const dish = await request(`/dishes/${encodeURIComponent(id)}`);
    if (version !== routeVersion) return;
    main.innerHTML = `
      <div class="spa-page">
        <p class="eyebrow"><a href="/dishes" data-link>← Trở lại thực đơn</a></p>
        <section class="panel detail-panel">
          <div>
            <p class="eyebrow">${escapeHtml(dish.category)}</p>
            <h1>${escapeHtml(dish.name)}</h1>
            <p>${escapeHtml(dish.description || 'Một món ngon được chuẩn bị tận tâm từ căn bếp của chúng tôi.')}</p>
            <p class="price">${formatPrice(dish.price)}</p>
            <p><span class="badge ${dish.available ? '' : 'badge-unavailable'}">${dish.available ? 'Đang phục vụ' : 'Tạm hết'}</span></p>
            <h2>Đầu bếp có thể chế biến</h2>
            ${dish.chefs.length
              ? `<ul>${dish.chefs.map((chef) => `<li>${escapeHtml(chef.name)} · ${escapeHtml(chef.specialty)}</li>`).join('')}</ul>`
              : '<p class="hint">Chưa có đầu bếp được phân công.</p>'}
            <h2>Nguyên liệu</h2>
            ${dish.ingredients.length
              ? `<ul>${dish.ingredients.map((ingredient) => `<li>${escapeHtml(ingredient.name)} · ${escapeHtml(ingredient.unit)}</li>`).join('')}</ul>`
              : '<p class="hint">Chưa có nguyên liệu.</p>'}
          </div>
          <div>${imageMarkup(dish.imageUrl, dish.name)}</div>
        </section>
      </div>`;
  } catch (error) {
    if (version === routeVersion) setError(error);
  }
}

function photoImageMarkup(photo, className = 'gallery-image') {
  const variants = photo.variants || [];
  const source = variants[0];
  if (!source) {
    return `<div class="${className} image-placeholder" role="img" aria-label="Ảnh chưa có bản hiển thị">Bếp Nhà</div>`;
  }
  const srcset = variants.map((variant) =>
    `${escapeHtml(assetUrl(variant.url))} ${variant.width}w`
  ).join(', ');
  const dimensions = variants[variants.length - 1];
  const alt = photo.altText || photo.title;
  return `<img class="${className}" src="${escapeHtml(assetUrl(source.url))}" srcset="${srcset}" sizes="(min-width: 1000px) 30vw, (min-width: 640px) 45vw, 100vw" width="${dimensions.width}" height="${dimensions.height}" alt="${escapeHtml(alt)}" loading="lazy" decoding="async">`;
}

function galleryPagination(page, totalPages) {
  if (totalPages <= 1) return '';
  const previous = Math.max(1, page - 1);
  const next = Math.min(totalPages, page + 1);
  return `
    <nav class="pagination" aria-label="Phân trang thư viện ảnh">
      <a class="button button-secondary" href="/gallery?page=${previous}" data-link ${page <= 1 ? 'aria-disabled="true" tabindex="-1"' : ''}>Trước</a>
      <span class="hint">Trang ${page} / ${totalPages}</span>
      <a class="button button-secondary" href="/gallery?page=${next}" data-link ${page >= totalPages ? 'aria-disabled="true" tabindex="-1"' : ''}>Sau</a>
    </nav>`;
}

function galleryCard(photo) {
  return `
    <article class="gallery-card">
      <a class="gallery-card-image" href="/gallery/${encodeURIComponent(photo.id)}" data-link aria-label="Xem ảnh ${escapeHtml(photo.title)}">
        ${photoImageMarkup(photo)}
      </a>
      <div class="gallery-card-body">
        <h2><a href="/gallery/${encodeURIComponent(photo.id)}" data-link>${escapeHtml(photo.title)}</a></h2>
        <p>${escapeHtml(photo.altText || 'Chưa có văn bản thay thế')}</p>
        <span class="hint">${photo.width} × ${photo.height}</span>
      </div>
    </article>`;
}

async function renderGalleryList(version, query) {
  setLoading('Đang tải Photo Gallery');
  try {
    const requestedPage = Number(query.get('page') || 1);
    const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const result = await request(`/photos?page=${page}&pageSize=24`);
    if (version !== routeVersion) return;
    if (result.page !== page) {
      window.history.replaceState({}, '', result.page > 1 ? `/gallery?page=${result.page}` : '/gallery');
    }
    const uploadPanel = canWritePhotos()
      ? `<section class="panel gallery-upload-panel">
          <h2>Thêm ảnh vào thư viện</h2>
          <p class="hint">Chọn từ 1 đến 5 ảnh JPEG, PNG hoặc WebP. Mỗi ảnh tối đa 10 MB và 40 triệu pixel; kết quả được trả riêng cho từng tệp.</p>
          <form class="gallery-upload-form" data-gallery-upload enctype="multipart/form-data">
            <label class="field" for="gallery-images">
              <span class="field-label">Ảnh cần tải lên</span>
              <input id="gallery-images" type="file" name="images" accept="image/jpeg,image/png,image/webp" multiple required>
            </label>
            <div class="button-row"><button type="submit">Tải ảnh lên</button></div>
            <div class="gallery-upload-results" data-upload-results role="status" aria-live="polite"></div>
          </form>
        </section>`
      : `<section class="panel gallery-upload-panel">
          <h2>Thêm ảnh vào thư viện</h2>
          <p>Đăng nhập bằng vai trò editor hoặc admin để tải ảnh lên.</p>
          <a class="button" href="/login" data-link>Đăng nhập</a>
        </section>`;
    main.innerHTML = `
      <div class="spa-page">
        <section class="hero gallery-hero">
          <div>
            <p class="eyebrow">Khoảnh khắc của căn bếp</p>
            <h1>Mỗi khung hình, một câu chuyện.</h1>
            <p>Tải ảnh lên một lần, server tự chuẩn hóa và tạo các kích thước phù hợp cho từng màn hình.</p>
          </div>
          <div class="hero-art" aria-hidden="true"></div>
        </section>
        <div class="spa-heading">
          <div><p class="eyebrow">Thư viện</p><h2>Photo Gallery</h2></div>
          <p><span data-gallery-count>${result.total.toLocaleString('vi-VN')}</span> ảnh</p>
        </div>
        ${uploadPanel}
        <section class="gallery-grid${result.items.length ? '' : ' gallery-grid-empty'}" data-gallery-grid>
          ${result.items.length
            ? result.items.map(galleryCard).join('')
            : '<div class="panel empty-state">Thư viện chưa có ảnh. Hãy tải ảnh đầu tiên lên.</div>'}
        </section>
        <div data-gallery-pagination>${galleryPagination(result.page, result.totalPages)}</div>
      </div>`;
  } catch (error) {
    if (version === routeVersion) setError(error);
  }
}

async function loadPhoto(id) {
  return request(`/photos/${encodeURIComponent(id)}`);
}

async function renderGalleryDetail(version, id) {
  setLoading('Đang tải ảnh');
  try {
    const photo = await loadPhoto(id);
    if (version !== routeVersion) return;
    const photoActions = canManagePhoto(photo)
      ? `<div class="button-row">
          <a class="button" href="/gallery/${encodeURIComponent(photo.id)}/edit" data-link>Chỉnh sửa ảnh</a>
          <button class="button-danger" type="button" data-delete-photo="${escapeHtml(photo.id)}">Xóa ảnh</button>
        </div>`
      : `<p class="hint">Chỉ người tải ảnh lên và quản trị viên mới có thể chỉnh sửa hoặc xóa ảnh.</p>`;
    main.innerHTML = `
      <div class="spa-page">
        <p class="eyebrow"><a href="/gallery" data-link>← Trở lại thư viện</a></p>
        <section class="panel gallery-detail">
          <div class="gallery-detail-image">${photoImageMarkup(photo, 'gallery-detail-photo')}</div>
          <div class="gallery-detail-info">
            <p class="eyebrow">Photo Gallery · ${photo.width} × ${photo.height}</p>
            <h1>${escapeHtml(photo.title)}</h1>
            <p>${escapeHtml(photo.altText || 'Chưa có văn bản thay thế.')}</p>
            <p class="hint">Đã chuẩn hóa từ ảnh gốc · phiên bản ${photo.currentVersion} · ${photo.variants.length} kích thước WebP</p>
            ${photoActions}
          </div>
        </section>
      </div>`;
  } catch (error) {
    if (version === routeVersion) setError(error);
  }
}

function photoEditorMarkup(photo) {
  const crop = photo.cropWidth && photo.cropHeight;
  return `
    <div class="field">
      <label for="photo-title">Tiêu đề</label>
      <input id="photo-title" name="title" maxlength="160" required value="${escapeHtml(photo.title)}">
    </div>
    <div class="field">
      <label for="photo-alt">Văn bản thay thế (alt)</label>
      <input id="photo-alt" name="altText" maxlength="500" value="${escapeHtml(photo.altText)}">
    </div>
    <p class="hint">Bản xem trước và mọi lần chỉnh sửa đều bắt đầu từ ảnh gốc đã chuẩn hóa (${photo.sourceWidth} × ${photo.sourceHeight}), không dùng variant nén.</p>
    <div class="photo-editor-grid">
      <div>
        <h2>Chọn vùng cắt</h2>
        <p class="hint">Kéo chuột hoặc chạm trên ảnh để chọn một hình chữ nhật bên trong ảnh gốc.</p>
        <div class="photo-editor-source-stage" data-editor-stage>
          <img data-editor-source src="${escapeHtml(assetUrl(photo.sourceUrl))}" alt="Ảnh gốc đã chuẩn hóa" data-source-width="${photo.sourceWidth}" data-source-height="${photo.sourceHeight}" loading="eager">
          <div class="photo-crop-selection" data-crop-selection hidden></div>
        </div>
      </div>
      <div>
        <h2>Xem trước kết quả</h2>
        <canvas class="photo-editor-canvas" data-editor-canvas aria-label="Xem trước ảnh sau chỉnh sửa"></canvas>
      </div>
    </div>
    <div class="photo-edit-controls" data-transform-dirty="false">
      <fieldset class="photo-crop-fields">
        <legend>Vùng cắt (pixel của ảnh gốc)</legend>
        <label class="field"><span class="field-label">Trái</span><input name="cropLeft" type="number" min="0" value="${crop ? photo.cropLeft : ''}"></label>
        <label class="field"><span class="field-label">Trên</span><input name="cropTop" type="number" min="0" value="${crop ? photo.cropTop : ''}"></label>
        <label class="field"><span class="field-label">Rộng</span><input name="cropWidth" type="number" min="1" value="${crop ? photo.cropWidth : ''}"></label>
        <label class="field"><span class="field-label">Cao</span><input name="cropHeight" type="number" min="1" value="${crop ? photo.cropHeight : ''}"></label>
      </fieldset>
      <div class="photo-transform-row">
        <label class="field">
          <span class="field-label">Xoay</span>
          <select name="rotation">
            ${[0, 90, 180, 270].map((angle) => `<option value="${angle}" ${photo.rotation === angle ? 'selected' : ''}>${angle}°</option>`).join('')}
          </select>
        </label>
        <label class="check-row"><input type="checkbox" name="flipped" ${photo.flipped ? 'checked' : ''}> Lật ngang</label>
        <button type="button" class="button-secondary" data-rotate-photo>↻ Xoay 90°</button>
        <button type="button" class="button-secondary" data-restore-photo>Khôi phục ảnh gốc</button>
      </div>
    </div>
    <div class="button-row">
      <button type="submit">Lưu phiên bản mới</button>
      <a class="button button-secondary" href="/gallery/${encodeURIComponent(photo.id)}" data-link>Hủy</a>
    </div>`;
}

function updatePhotoEditorPreview(form) {
  const image = form.querySelector('[data-editor-source]');
  const canvas = form.querySelector('[data-editor-canvas]');
  const selection = form.querySelector('[data-crop-selection]');
  if (!image.complete || !image.naturalWidth || !canvas) return;

  const sourceWidth = image.naturalWidth;
  const sourceHeight = image.naturalHeight;
  const values = ['cropLeft', 'cropTop', 'cropWidth', 'cropHeight']
    .map((name) => form.elements[name].value);
  const hasCrop = values.every((value) => value !== '');
  const crop = hasCrop
    ? { left: Number(values[0]), top: Number(values[1]), width: Number(values[2]), height: Number(values[3]) }
    : { left: 0, top: 0, width: sourceWidth, height: sourceHeight };
  const validCrop = crop.width > 0 && crop.height > 0 &&
    crop.left >= 0 && crop.top >= 0 &&
    crop.left + crop.width <= sourceWidth && crop.top + crop.height <= sourceHeight;
  if (!validCrop) return;

  if (hasCrop) {
    const bounds = image.getBoundingClientRect();
    selection.hidden = false;
    selection.style.left = `${crop.left / sourceWidth * bounds.width}px`;
    selection.style.top = `${crop.top / sourceHeight * bounds.height}px`;
    selection.style.width = `${crop.width / sourceWidth * bounds.width}px`;
    selection.style.height = `${crop.height / sourceHeight * bounds.height}px`;
  } else {
    selection.hidden = true;
  }

  const rotation = Number(form.elements.rotation.value);
  const outputWidth = rotation % 180 ? crop.height : crop.width;
  const outputHeight = rotation % 180 ? crop.width : crop.height;
  const scale = Math.min(900 / outputWidth, 600 / outputHeight, 1);
  canvas.width = Math.max(1, Math.round(outputWidth * scale));
  canvas.height = Math.max(1, Math.round(outputHeight * scale));
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate(rotation * Math.PI / 180);
  context.scale(form.elements.flipped.checked ? -1 : 1, 1);
  context.drawImage(
    image,
    crop.left, crop.top, crop.width, crop.height,
    -crop.width * scale / 2, -crop.height * scale / 2,
    crop.width * scale, crop.height * scale
  );
}

function initializePhotoEditor(form) {
  const image = form.querySelector('[data-editor-source]');
  const stage = form.querySelector('[data-editor-stage]');
  const markTransformDirty = () => {
    form.querySelector('[data-transform-dirty]').dataset.transformDirty = 'true';
    updatePhotoEditorPreview(form);
  };
  image.addEventListener('load', () => updatePhotoEditorPreview(form));
  if (image.complete) updatePhotoEditorPreview(form);
  form.querySelectorAll('[name="cropLeft"], [name="cropTop"], [name="cropWidth"], [name="cropHeight"], [name="rotation"], [name="flipped"]')
    .forEach((input) => input.addEventListener('input', markTransformDirty));
  form.elements.flipped.addEventListener('change', markTransformDirty);
  form.querySelector('[data-rotate-photo]').addEventListener('click', () => {
    form.elements.rotation.value = String((Number(form.elements.rotation.value) + 90) % 360);
    markTransformDirty();
  });
  form.querySelector('[data-restore-photo]').addEventListener('click', () => {
    ['cropLeft', 'cropTop', 'cropWidth', 'cropHeight'].forEach((name) => { form.elements[name].value = ''; });
    form.elements.rotation.value = '0';
    form.elements.flipped.checked = false;
    markTransformDirty();
  });

  let dragStart;
  function sourcePoint(event) {
    const bounds = image.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(image.naturalWidth, (event.clientX - bounds.left) / bounds.width * image.naturalWidth)),
      y: Math.max(0, Math.min(image.naturalHeight, (event.clientY - bounds.top) / bounds.height * image.naturalHeight))
    };
  }
  stage.addEventListener('pointerdown', (event) => {
    if (!image.naturalWidth) return;
    dragStart = sourcePoint(event);
    stage.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  stage.addEventListener('pointermove', (event) => {
    if (!dragStart) return;
    const current = sourcePoint(event);
    const crop = {
      left: Math.floor(Math.min(dragStart.x, current.x)),
      top: Math.floor(Math.min(dragStart.y, current.y)),
      width: Math.max(1, Math.floor(Math.abs(current.x - dragStart.x))),
      height: Math.max(1, Math.floor(Math.abs(current.y - dragStart.y)))
    };
    form.elements.cropLeft.value = String(crop.left);
    form.elements.cropTop.value = String(crop.top);
    form.elements.cropWidth.value = String(crop.width);
    form.elements.cropHeight.value = String(crop.height);
    markTransformDirty();
  });
  const stopDragging = () => { dragStart = null; };
  stage.addEventListener('pointerup', stopDragging);
  stage.addEventListener('pointercancel', stopDragging);
}

async function renderGalleryEdit(version, id) {
  setLoading('Đang mở trình chỉnh sửa ảnh');
  try {
    const photo = await loadPhoto(id);
    if (version !== routeVersion) return;
    if (!canManagePhoto(photo)) {
      authPage('<h1>Không đủ quyền chỉnh sửa ảnh</h1><p>Bạn cần là người tải ảnh lên hoặc quản trị viên đã bật MFA.</p><a class="button" href="/gallery" data-link>Quay lại thư viện</a>');
      return;
    }
    main.innerHTML = `
      <div class="spa-page">
        <p class="eyebrow"><a href="/gallery/${encodeURIComponent(photo.id)}" data-link>← Trở lại ảnh</a></p>
        <h1>Chỉnh sửa ảnh</h1>
        <section class="panel">
          <form class="form-stack" data-photo-edit data-id="${escapeHtml(photo.id)}">
            ${photoEditorMarkup(photo)}
          </form>
        </section>
      </div>`;
    initializePhotoEditor(main.querySelector('[data-photo-edit]'));
  } catch (error) {
    if (version === routeVersion) setError(error);
  }
}

function listHeaders(resource) {
  if (resource === 'dishes') {
    return '<tr><th>STT</th><th>Ảnh</th><th>Tên món</th><th>Đầu bếp</th><th>Nguyên liệu</th><th>Giá</th><th>Hành động</th></tr>';
  }
  if (resource === 'chefs') {
    return '<tr><th>STT</th><th>Ảnh</th><th>Tên đầu bếp</th><th>Chuyên môn</th><th>Món có thể chế biến</th><th>Hành động</th></tr>';
  }
  return '<tr><th>STT</th><th>Ảnh</th><th>Tên nguyên liệu</th><th>Đơn vị</th><th>Món sử dụng</th><th>Hành động</th></tr>';
}

function renderAdminRow(resource, record, index) {
  const common = `
    <td class="row-number">${index + 1}</td>
    <td>${imageMarkup(record.imageUrl, record.name, 'table-thumb')}</td>`;
  let details;
  if (resource === 'dishes') {
    details = `
      <td><strong>${escapeHtml(record.name)}</strong><br><span class="badge ${record.available ? '' : 'badge-unavailable'}">${record.available ? 'Đang phục vụ' : 'Tạm hết'}</span></td>
      <td>${escapeHtml((record.chefs || []).map((chef) => chef.name).join(', ') || 'Chưa phân công')}</td>
      <td>${escapeHtml((record.ingredients || []).map((ingredient) => ingredient.name).join(', ') || 'Chưa khai báo')}</td>
      <td>${formatPrice(record.price)}</td>`;
  } else if (resource === 'chefs') {
    details = `
      <td><strong>${escapeHtml(record.name)}</strong></td>
      <td>${escapeHtml(record.specialty)}</td>
      <td>${escapeHtml((record.dishes || []).map((dish) => dish.name).join(', ') || 'Chưa phân công')}</td>`;
  } else {
    details = `
      <td><strong>${escapeHtml(record.name)}</strong></td>
      <td>${escapeHtml(record.unit)}</td>
      <td>${escapeHtml((record.dishes || []).map((dish) => dish.name).join(', ') || 'Chưa sử dụng')}</td>`;
  }
  const actions = [
    canManageContent(record, resource)
      ? `<a href="/admin/${resource}/${record.id}/edit" data-link>Sửa</a>`
      : '',
    canManageContent(record, resource, 'delete')
      ? `<a href="/admin/${resource}/${record.id}/delete" data-link>Xóa</a>`
      : ''
  ].filter(Boolean).join('');
  return `<tr>${common}${details}<td class="actions">${actions}</td></tr>`;
}

async function renderAdminList(version, resource) {
  setLoading(`Đang tải danh sách ${resourceLabel(resource)}`);
  try {
    const state = currentListState(new URLSearchParams(window.location.search), resource);
    const pagination = paginationFor(resource);
    const restoreMore = pagination !== 'pages' && state.page > 1;
    const pageSize = restoreMore
      ? Math.min(state.page * listPageSize, listRestoreMaximum)
      : listPageSize;
    const result = await request(listApiUrl(
      resource, state, restoreMore ? 1 : state.page, pageSize
    ));
    if (version !== routeVersion) return;
    const page = pagination === 'pages'
      ? result.page
      : Math.max(1, Math.ceil(result.items.length / listPageSize));
    if (page !== state.page) {
      state.page = page;
      window.history.replaceState({}, '', listUrl(window.location.pathname, state, page));
    }
    activeList = {
      resource,
      state,
      pagination,
      page,
      totalPages: result.totalPages,
      total: result.total,
      items: result.items,
      loading: false,
      version
    };
    const title = resourceTitle(resource);
    main.innerHTML = `
      <div class="spa-page">
        <p class="eyebrow">Khu vực quản trị</p>
        <div class="spa-heading">
          <div><h1>Quản lý ${escapeHtml(title.toLowerCase())}</h1><p>${result.total.toLocaleString('vi-VN')} bản ghi</p></div>
          ${canWriteContent() ? `<a class="button" href="/admin/${resource}/new" data-link>Thêm ${escapeHtml(resourceLabel(resource))}</a>` : ''}
        </div>
        ${catalogForm(resource, state, result.categories || [])}
        <p class="hint">Danh sách được tìm kiếm/sắp xếp ở server trước phân trang. Cách phân trang của danh sách này: <strong>${paginationLabel(resource)}</strong>. Mở lại URL sẽ khôi phục ${pagination === 'pages' ? `trang ${page}` : 'phần đã tải'}.</p>
        <section class="panel">
          <div class="table-wrap"><table><thead>${listHeaders(resource)}</thead><tbody data-list-items></tbody></table></div>
        </section>
        <div data-list-pagination></div>
      </div>`;
    renderActiveListItems(activeList);
    startInfiniteScroll(version);
  } catch (error) {
    if (version === routeVersion) setError(error);
  }
}

function fieldErrorSlot(name) {
  return `<span class="field-error" data-error-for="${name}" aria-live="polite"></span>`;
}

function imageFields(record) {
  return `
    <div class="field">
      <label for="image">Ảnh</label>
      <input id="image" type="file" name="image" accept="image/jpeg,image/png,image/webp,image/gif" data-image-input>
      <span class="hint">JPEG, PNG, WebP hoặc GIF · tối đa 5 MB</span>
      <img class="image-preview" data-image-preview src="${escapeHtml(record?.imageUrl ? assetUrl(record.imageUrl) : '')}" alt="Xem trước ảnh" ${record?.imageUrl ? '' : 'hidden'}>
      ${record?.imageUrl
        ? `<label class="check-row"><input type="checkbox" name="removeImage" value="true"> Xóa ảnh hiện tại</label>`
        : ''}
      ${fieldErrorSlot('image')}
    </div>`;
}

function dishRelationFields(chefs, ingredients, selectedChefIds = [], selectedIngredientIds = []) {
  return `
    <fieldset class="relation-picker">
      <legend>Đầu bếp có thể chế biến <span class="hint">(chọn ít nhất một)</span></legend>
      ${chefs.length
        ? chefs.map((chef) => `
          <label class="check-row">
            <input type="checkbox" name="chefIds" value="${chef.id}" ${selectedChefIds.includes(chef.id) ? 'checked' : ''}>
            ${escapeHtml(chef.name)} · ${escapeHtml(chef.specialty)}
          </label>`).join('')
        : '<span class="hint">Hãy thêm đầu bếp trước khi tạo món.</span>'}
      ${fieldErrorSlot('chefIds')}
    </fieldset>
    <fieldset class="relation-picker">
      <legend>Nguyên liệu cần có <span class="hint">(chọn ít nhất một)</span></legend>
      ${ingredients.length
        ? ingredients.map((ingredient) => `
          <label class="check-row">
            <input type="checkbox" name="ingredientIds" value="${ingredient.id}" ${selectedIngredientIds.includes(ingredient.id) ? 'checked' : ''}>
            ${escapeHtml(ingredient.name)} · ${escapeHtml(ingredient.unit)}
          </label>`).join('')
        : '<span class="hint">Hãy thêm nguyên liệu trước khi tạo món.</span>'}
      ${fieldErrorSlot('ingredientIds')}
    </fieldset>`;
}

function dishForm(record, chefs, ingredients) {
  const selectedChefIds = (record?.chefs || []).map((chef) => chef.id);
  const selectedIngredientIds = (record?.ingredients || []).map((ingredient) => ingredient.id);
  return `
    <div class="field">
      <label for="name">Tên món</label>
      <input id="name" name="name" required value="${escapeHtml(record?.name || '')}">
      ${fieldErrorSlot('name')}
    </div>
    <div class="field">
      <label for="description">Mô tả</label>
      <textarea id="description" name="description">${escapeHtml(record?.description || '')}</textarea>
      ${fieldErrorSlot('description')}
    </div>
    <div class="field">
      <label for="price">Giá (VNĐ)</label>
      <input id="price" type="number" name="price" min="1" step="1" required value="${escapeHtml(record?.price ?? '')}">
      ${fieldErrorSlot('price')}
    </div>
    <div class="field">
      <label for="category">Danh mục</label>
      <input id="category" name="category" required value="${escapeHtml(record?.category || '')}">
      ${fieldErrorSlot('category')}
    </div>
    ${dishRelationFields(chefs, ingredients, selectedChefIds, selectedIngredientIds)}
    ${imageFields(record)}
    <label class="check-row"><input type="checkbox" name="available" ${record ? (record.available ? 'checked' : '') : 'checked'}> Đang phục vụ</label>
    <div class="button-row">
      <button type="submit">${record ? 'Lưu thay đổi' : 'Thêm món ăn'}</button>
      <a class="button button-secondary" href="/admin/dishes" data-link>Hủy</a>
    </div>`;
}

function chefForm(record) {
  return `
    <div class="field">
      <label for="name">Tên đầu bếp</label>
      <input id="name" name="name" required value="${escapeHtml(record?.name || '')}">
      ${fieldErrorSlot('name')}
    </div>
    <div class="field">
      <label for="specialty">Chuyên môn</label>
      <input id="specialty" name="specialty" required value="${escapeHtml(record?.specialty || '')}">
      ${fieldErrorSlot('specialty')}
    </div>
    ${imageFields(record)}
    <div class="button-row">
      <button type="submit">${record ? 'Lưu thay đổi' : 'Thêm đầu bếp'}</button>
      <a class="button button-secondary" href="/admin/chefs" data-link>Hủy</a>
    </div>`;
}

function ingredientForm(record) {
  return `
    <div class="field">
      <label for="name">Tên nguyên liệu</label>
      <input id="name" name="name" required value="${escapeHtml(record?.name || '')}">
      ${fieldErrorSlot('name')}
    </div>
    <div class="field">
      <label for="unit">Đơn vị tính</label>
      <input id="unit" name="unit" required value="${escapeHtml(record?.unit || '')}">
      ${fieldErrorSlot('unit')}
    </div>
    ${imageFields(record)}
    <div class="button-row">
      <button type="submit">${record ? 'Lưu thay đổi' : 'Thêm nguyên liệu'}</button>
      <a class="button button-secondary" href="/admin/ingredients" data-link>Hủy</a>
    </div>`;
}

async function renderAdminForm(version, resource, mode, id) {
  if (!canWriteContent()) {
    authPage('<h1>Đăng nhập để quản lý</h1><p>Đăng nhập bằng editor hoặc admin đã bật MFA để tạo hoặc sửa dữ liệu.</p><a class="button" href="/login" data-link>Đăng nhập</a>');
    return;
  }
  setLoading(`Đang tải biểu mẫu ${resourceLabel(resource)}`);
  try {
    const recordPromise = mode === 'edit'
      ? request(`/${resource}/${encodeURIComponent(id)}`)
      : Promise.resolve(null);
    const optionsPromise = resource === 'dishes'
      ? Promise.all([
          request('/chefs?pageSize=1000'),
          request('/ingredients?pageSize=1000')
        ])
      : Promise.resolve([[], []]);
    const [record, [chefResults, ingredientResults]] = await Promise.all([recordPromise, optionsPromise]);
    if (version !== routeVersion) return;
    if (record && !canManageContent(record, resource)) {
      authPage('<h1>Không đủ quyền sửa dữ liệu</h1><p>Editor chỉ được sửa nội dung do chính mình tạo.</p><a class="button" href="/admin/dishes" data-link>Quay lại</a>');
      return;
    }
    const chefs = chefResults.items || chefResults;
    const ingredients = ingredientResults.items || ingredientResults;

    const editing = mode === 'edit';
    const title = `${editing ? 'Sửa' : 'Thêm'} ${resourceLabel(resource)}`;
    const formContent = resource === 'dishes'
      ? dishForm(record, chefs, ingredients)
      : resource === 'chefs'
        ? chefForm(record)
        : ingredientForm(record);
    main.innerHTML = `
      <div class="spa-page">
        <p class="eyebrow">Khu vực quản trị</p>
        <h1>${escapeHtml(title)}</h1>
        ${editing ? `<p class="page-intro">Mã bản ghi #${escapeHtml(record.id)}.</p>` : ''}
        <section class="panel">
          <form class="form-stack" data-resource="${resource}" data-mode="${mode}" ${id ? `data-id="${escapeHtml(id)}"` : ''} enctype="multipart/form-data">
            ${formContent}
          </form>
        </section>
      </div>`;
  } catch (error) {
    if (version === routeVersion) setError(error);
  }
}

function deleteWarning(resource, record) {
  const name = escapeHtml(record.name);
  if (resource === 'ingredients') {
    const affected = record.dishes || [];
    return affected.length
      ? `<div class="error-box"><strong>${affected.length} món sẽ bị xóa:</strong><ul>${affected.map((dish) => `<li>${escapeHtml(dish.name)}</li>`).join('')}</ul></div>`
      : '<p class="badge">Không có món nào sử dụng nguyên liệu này.</p>';
  }
  if (resource === 'chefs') {
    const orphan = record.orphanDishes || [];
    const retained = record.retainedDishes || [];
    return `
      ${orphan.length
        ? `<div class="error-box"><strong>${orphan.length} món sẽ bị xóa vì không còn đầu bếp nào khác:</strong><ul>${orphan.map((dish) => `<li>${escapeHtml(dish.name)}</li>`).join('')}</ul></div>`
        : '<p class="badge">Không có món nào bị xóa.</p>'}
      ${retained.length
        ? `<div class="notice-box"><strong>${retained.length} món được giữ lại nhờ đầu bếp khác:</strong><ul>${retained.map((dish) => `<li>${escapeHtml(dish.name)} · ${escapeHtml(dish.chefs.filter((chef) => chef.id !== record.id).map((chef) => chef.name).join(', '))}</li>`).join('')}</ul></div>`
        : ''}`;
  }
  return `<p>Bạn có chắc muốn xóa món <strong>${name}</strong>?</p>`;
}

async function renderAdminDelete(version, resource, id) {
  if (!canWriteContent()) {
    authPage('<h1>Đăng nhập để quản lý</h1><p>Đăng nhập bằng editor hoặc admin đã bật MFA.</p><a class="button" href="/login" data-link>Đăng nhập</a>');
    return;
  }
  setLoading('Đang kiểm tra các dữ liệu liên quan');
  try {
    const record = await request(`/${resource}/${encodeURIComponent(id)}`);
    if (version !== routeVersion) return;
    if (!canManageContent(record, resource, 'delete')) {
      authPage('<h1>Không đủ quyền xóa dữ liệu</h1><p>Editor chỉ được xóa món của mình. Xóa đầu bếp và nguyên liệu có thể ảnh hưởng nhiều món nên chỉ admin được thực hiện.</p><a class="button" href="/admin/dishes" data-link>Quay lại</a>');
      return;
    }
    main.innerHTML = `
      <div class="spa-page">
        <section class="panel confirm-panel">
          <p class="eyebrow">Xác nhận thao tác</p>
          <h1>Xóa ${escapeHtml(resourceLabel(resource))}?</h1>
          <p>Bạn có chắc muốn xóa <strong>${escapeHtml(record.name)}</strong>?</p>
          ${deleteWarning(resource, record)}
          <div class="button-row">
            <button class="button-danger" type="button" data-confirm-delete data-resource="${resource}" data-id="${escapeHtml(id)}">Xác nhận xóa</button>
            <a class="button button-secondary" href="/admin/${resource}" data-link>Hủy</a>
          </div>
        </section>
      </div>`;
  } catch (error) {
    if (version === routeVersion) setError(error);
  }
}

function authPage(content) {
  main.innerHTML = `<div class="spa-page"><section class="panel auth-panel">${content}</section></div>`;
}

function renderAuthRoute(route, version) {
  if (route.name === 'auth-login') {
    return authPage(`
      <p class="eyebrow">CSR · JWT</p><h1>Đăng nhập</h1>
      <form class="form-stack" data-auth-form="login">
        <label class="field"><span class="field-label">Email</span><input name="email" type="email" autocomplete="username" required maxlength="254"></label>
        <label class="field"><span class="field-label">Mật khẩu</span><input name="password" type="password" autocomplete="current-password" required></label>
        <button type="submit">Đăng nhập</button>
      </form>
      <p><a href="/register" data-link>Tạo tài khoản</a> · <a href="/forgot-password" data-link>Quên mật khẩu?</a></p>
      <p><a href="/ssr/login">Đăng nhập SSR với session máy chủ</a></p>`);
  }
  if (route.name === 'auth-register') {
    return authPage(`
      <p class="eyebrow">CSR · Đăng ký</p><h1>Tạo tài khoản</h1>
      <p class="hint">Mật khẩu cần dài từ 12 đến 128 ký tự. Tài khoản cần được kích hoạt qua email.</p>
      <form class="form-stack" data-auth-form="register">
        <label class="field"><span class="field-label">Email</span><input name="email" type="email" autocomplete="email" required maxlength="254"></label>
        <label class="field"><span class="field-label">Mật khẩu</span><input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required></label>
        <button type="submit">Đăng ký</button>
      </form><p><a href="/login" data-link>Đã có tài khoản?</a></p>`);
  }
  if (route.name === 'auth-mfa') {
    if (!mfaChallenge) {
      return authPage('<p class="eyebrow">MFA</p><h1>Không có phiên xác minh</h1><p>Đăng nhập để nhận yêu cầu MFA mới.</p><a class="button" href="/login" data-link>Đăng nhập</a>');
    }
    return authPage(`
      <p class="eyebrow">CSR · MFA</p><h1>Xác minh đăng nhập</h1>
      <p>Nhập mã 6 chữ số từ ứng dụng xác thực.</p>
      <form class="form-stack" data-auth-form="mfa-verify">
        <label class="field"><span class="field-label">Mã xác thực</span><input name="code" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required></label>
        <button type="submit">Xác minh</button>
      </form>`);
  }
  if (route.name === 'auth-account') {
    if (!currentUser) {
      return authPage('<p class="eyebrow">Tài khoản</p><h1>Đăng nhập để tiếp tục</h1><a class="button" href="/login" data-link>Đăng nhập</a>');
    }
    return authPage(`
      <p class="eyebrow">CSR · RBAC/ABAC</p><h1>Tài khoản</h1>
      <p>${escapeHtml(currentUser.email)}</p><p>Vai trò: ${escapeHtml(currentUser.roles.join(', ') || 'chưa gán')}</p>
      <p>MFA: ${currentUser.mfaEnabled ? 'Đã bật' : 'Chưa bật'}</p>
      ${currentUser.mfaEnabled
        ? `<form class="form-stack" data-auth-form="mfa-disable">
            <h2>Tắt MFA</h2>${hasAuthenticatedRole('admin') ? '<p class="hint">Quản trị viên không thể tắt MFA.</p>' : ''}
            <label class="field"><span class="field-label">Mật khẩu</span><input name="password" type="password" autocomplete="current-password" required></label>
            <label class="field"><span class="field-label">Mã ứng dụng xác thực</span><input name="code" inputmode="numeric" pattern="[0-9]{6}" required></label>
            <button type="submit" class="button-danger"${currentUser.roles.includes('admin') ? ' disabled' : ''}>Tắt MFA</button>
          </form>`
        : `<button type="button" data-auth-mfa-setup>Bật MFA bằng ứng dụng xác thực</button>
          ${pendingMfaSecret ? `<div class="notice-box"><p>Thêm secret này trong ứng dụng xác thực:</p><code>${escapeHtml(pendingMfaSecret.secret)}</code><p class="hint">URI: ${escapeHtml(pendingMfaSecret.otpauthUrl)}</p></div>
            <form class="form-stack" data-auth-form="mfa-enable">
              <label class="field"><span class="field-label">Mã xác thực</span><input name="code" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required></label>
              <button type="submit">Xác nhận và bật MFA</button>
            </form>` : ''}`}
      <form class="form-stack" data-auth-form="logout"><button type="submit" class="button-secondary">Đăng xuất</button></form>
      <p><a href="/ssr/dashboard">Mở dashboard SSR nếu đang đăng nhập ở đó</a></p>`);
  }
  if (route.name === 'auth-forgot') {
    return authPage(`
      <p class="eyebrow">Khôi phục tài khoản</p><h1>Đặt lại mật khẩu</h1>
      <form class="form-stack" data-auth-form="password-reset-request">
        <label class="field"><span class="field-label">Email</span><input name="email" type="email" autocomplete="email" required maxlength="254"></label>
        <button type="submit">Gửi liên kết đặt lại</button>
      </form><p><a href="/login" data-link>Quay lại đăng nhập</a></p>`);
  }
  if (route.name === 'auth-resend-activation') {
    return authPage(`
      <p class="eyebrow">Kích hoạt tài khoản</p><h1>Gửi lại liên kết</h1>
      <form class="form-stack" data-auth-form="resend-activation">
        <label class="field"><span class="field-label">Email</span><input name="email" type="email" autocomplete="email" required maxlength="254"></label>
        <button type="submit">Gửi liên kết kích hoạt</button>
      </form>`);
  }
  if (route.name === 'auth-reset') {
    if (!route.token) {
      return authPage('<h1>Thiếu liên kết đặt lại</h1><p>Hãy mở lại liên kết trong email.</p>');
    }
    return authPage(`
      <p class="eyebrow">Khôi phục tài khoản</p><h1>Chọn mật khẩu mới</h1>
      <form class="form-stack" data-auth-form="password-reset-confirm" data-token="${escapeHtml(route.token)}">
        <label class="field"><span class="field-label">Mật khẩu mới</span><input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required></label>
        <button type="submit">Lưu mật khẩu</button>
      </form>`);
  }
  if (route.name === 'auth-activate') {
    if (!route.token) {
      return authPage('<h1>Thiếu liên kết kích hoạt</h1><p>Hãy mở lại liên kết trong email.</p>');
    }
    window.history.replaceState({}, '', '/activate');
    authPage('<p class="eyebrow">Kích hoạt tài khoản</p><h1>Đang xác minh liên kết…</h1>');
    request('/auth/activate', { method: 'POST', body: { token: route.token } })
      .then(() => {
        if (version === routeVersion) authPage('<h1>Tài khoản đã được kích hoạt</h1><p>Bạn có thể đăng nhập.</p><a class="button" href="/login" data-link>Đăng nhập</a>');
      })
      .catch((error) => {
        if (version === routeVersion) authPage(`<h1>Không thể kích hoạt</h1><p class="error-box">${escapeHtml(error.message)}</p><a href="/register" data-link>Đăng ký lại</a>`);
      });
    return;
  }
}

async function renderRoute() {
  listObserver?.disconnect();
  activeList = null;
  activeChatCleanup?.();
  activeChatCleanup = null;
  const version = ++routeVersion;
  const route = routeFromLocation();
  if (route.name === 'chat') {
    const cleanup = await renderChatPage(main, () => version === routeVersion);
    if (version === routeVersion) activeChatCleanup = cleanup;
    else cleanup();
    return;
  }
  if (route.name.startsWith('auth-')) return renderAuthRoute(route, version);
  if (route.name === 'not-found') return renderNotFound();
  if (route.name === 'dish-list') return renderDishList(version, route.query);
  if (route.name === 'dish-detail') return renderDishDetail(version, route.id);
  if (route.name === 'gallery-list') return renderGalleryList(version, route.query);
  if (route.name === 'gallery-detail') return renderGalleryDetail(version, route.id);
  if (route.name === 'gallery-edit') return renderGalleryEdit(version, route.id);
  if (route.name === 'admin-list') return renderAdminList(version, route.resource);
  if (route.name === 'admin-form') return renderAdminForm(version, route.resource, route.mode, route.id);
  if (route.name === 'admin-delete') return renderAdminDelete(version, route.resource, route.id);
  return renderNotFound();
}

function setFieldErrors(form, error) {
  form.querySelectorAll('[data-error-for]').forEach((element) => { element.textContent = ''; });
  form.querySelectorAll('[aria-invalid="true"]').forEach((element) => element.removeAttribute('aria-invalid'));

  const entries = Object.entries(error.fields || {});
  if (entries.length === 0) {
    const message = document.createElement('div');
    message.className = 'error-box';
    message.setAttribute('role', 'alert');
    message.textContent = error.message;
    form.prepend(message);
    return;
  }

  for (const [field, message] of entries) {
    const slot = form.querySelector(`[data-error-for="${CSS.escape(field)}"]`);
    if (slot) slot.textContent = message;
    form.querySelectorAll(`[name="${CSS.escape(field)}"]`).forEach((input) => {
      input.setAttribute('aria-invalid', 'true');
    });
  }
}

function formDataFor(form) {
  const data = new FormData(form);
  data.set('available', String(Boolean(form.elements.available?.checked)));
  const file = form.elements.image?.files?.[0];
  if (!file) data.delete('image');
  if (form.elements.removeImage?.checked) data.set('removeImage', 'true');
  return data;
}

function showAuthFormError(form, error) {
  form.querySelectorAll('.error-box').forEach((element) => element.remove());
  const message = document.createElement('p');
  message.className = 'error-box';
  message.setAttribute('role', 'alert');
  message.textContent = error.message;
  form.prepend(message);
}

async function submitAuthForm(form) {
  const formType = form.dataset.authForm;
  const values = new FormData(form);
  const submit = form.querySelector('button[type="submit"]');
  if (submit) submit.disabled = true;
  try {
    if (formType === 'login') {
      const result = await request('/auth/login', {
        method: 'POST',
        body: { email: values.get('email'), password: values.get('password') }
      });
      if (result.mfaRequired) {
        mfaChallenge = result.challengeToken;
        navigate('/mfa');
        return;
      }
      accessToken = result.accessToken;
      currentUser = result.user;
      navigate('/account');
      showToast(currentUser.roles.includes('admin') && !currentUser.mfaEnabled
        ? 'Bật MFA trước khi dùng quyền quản trị.'
        : 'Đăng nhập thành công.');
      return;
    }

    if (formType === 'register') {
      await request('/auth/register', {
        method: 'POST',
        body: { email: values.get('email'), password: values.get('password') }
      });
      authPage('<h1>Kiểm tra email</h1><p>Nếu thông tin hợp lệ, email kích hoạt đã được gửi. Hãy mở liên kết để hoàn tất đăng ký.</p><p><a href="/resend-activation" data-link>Gửi lại liên kết kích hoạt</a></p><a class="button" href="/login" data-link>Đăng nhập</a>');
      return;
    }

    if (formType === 'resend-activation') {
      await request('/auth/resend-activation', {
        method: 'POST',
        body: { email: values.get('email') }
      });
      authPage('<h1>Kiểm tra email</h1><p>Nếu tài khoản cần kích hoạt, email hướng dẫn sẽ được gửi.</p><a class="button" href="/login" data-link>Đăng nhập</a>');
      return;
    }

    if (formType === 'mfa-verify') {
      const result = await request('/auth/mfa/verify', {
        method: 'POST',
        body: { challengeToken: mfaChallenge, code: values.get('code') }
      });
      accessToken = result.accessToken;
      currentUser = result.user;
      mfaChallenge = null;
      navigate('/account');
      showToast('MFA đã được xác minh.');
      return;
    }

    if (formType === 'password-reset-request') {
      await request('/auth/password-reset/request', {
        method: 'POST',
        body: { email: values.get('email') }
      });
      authPage('<h1>Kiểm tra email</h1><p>Nếu email tồn tại, hướng dẫn đặt lại mật khẩu đã được gửi.</p><a class="button" href="/login" data-link>Đăng nhập</a>');
      return;
    }

    if (formType === 'password-reset-confirm') {
      await request('/auth/password-reset/confirm', {
        method: 'POST',
        body: { token: form.dataset.token, password: values.get('password') }
      });
      navigate('/login', { replace: true });
      showToast('Mật khẩu đã được thay đổi. Hãy đăng nhập lại.');
      return;
    }

    if (formType === 'mfa-enable') {
      const result = await request('/auth/mfa/enable', {
        method: 'POST',
        body: { code: values.get('code') }
      });
      accessToken = result.accessToken;
      currentUser = result.user;
      pendingMfaSecret = null;
      navigate('/account');
      showToast('Đã bật MFA.');
      return;
    }

    if (formType === 'mfa-disable') {
      await request('/auth/mfa/disable', {
        method: 'POST',
        body: { password: values.get('password'), code: values.get('code') }
      });
      accessToken = null;
      currentUser = null;
      navigate('/login');
      showToast('Đã tắt MFA. Hãy đăng nhập lại.');
      return;
    }

    if (formType === 'logout') {
      await request('/auth/logout', { method: 'POST', body: {} });
      accessToken = null;
      currentUser = null;
      pendingMfaSecret = null;
      navigate('/dishes');
      showToast('Đã đăng xuất.');
    }
  } catch (error) {
    showAuthFormError(form, error);
  } finally {
    if (submit?.isConnected) submit.disabled = false;
  }
}

document.addEventListener('click', async (event) => {
  const link = event.target.closest('a[data-link]');
  if (link && event.button === 0 && !event.metaKey && !event.ctrlKey &&
      !event.shiftKey && !event.altKey && link.target !== '_blank') {
    event.preventDefault();
    navigate(link.pathname + link.search + link.hash);
    return;
  }

  const retry = event.target.closest('[data-retry]');
  if (retry) {
    navigate(retry.dataset.retry, { replace: true });
    return;
  }

  const setupMfa = event.target.closest('[data-auth-mfa-setup]');
  if (setupMfa) {
    setupMfa.disabled = true;
    try {
      pendingMfaSecret = await request('/auth/mfa/setup', { method: 'POST', body: {} });
      renderRoute();
    } catch (error) {
      showToast(error.message, true);
      setupMfa.disabled = false;
    }
    return;
  }

  const loadMore = event.target.closest('[data-load-more]');
  if (loadMore) {
    loadNextListPage(routeVersion);
    return;
  }

  const pageLink = event.target.closest('.pagination a[aria-disabled="true"]');
  if (pageLink) {
    event.preventDefault();
    return;
  }

  const deletePhoto = event.target.closest('[data-delete-photo]');
  if (deletePhoto) {
    if (!window.confirm('Bạn muốn gỡ ảnh này khỏi thư viện và xóa các tệp liên quan?')) return;
    deletePhoto.disabled = true;
    try {
      await request(`/photos/${encodeURIComponent(deletePhoto.dataset.deletePhoto)}`, {
        method: 'DELETE'
      });
      navigate('/gallery');
      showToast('Đã xóa ảnh khỏi Photo Gallery.');
    } catch (error) {
      if (error.code === 'PHOTO_CLEANUP_PENDING') {
        navigate('/gallery');
      } else {
        deletePhoto.disabled = false;
      }
      showToast(error.message, true);
    }
    return;
  }

  const confirmDelete = event.target.closest('[data-confirm-delete]');
  if (!confirmDelete) return;
  confirmDelete.disabled = true;
  try {
    await request(`/${confirmDelete.dataset.resource}/${encodeURIComponent(confirmDelete.dataset.id)}`, {
      method: 'DELETE'
    });
    const resource = confirmDelete.dataset.resource;
    navigate(`/admin/${resource}`);
    showToast(`Đã xóa ${resourceLabel(resource)}.`);
  } catch (error) {
    confirmDelete.disabled = false;
    showToast(error.message, true);
  }
});

document.addEventListener('submit', async (event) => {
  const authForm = event.target.closest('form[data-auth-form]');
  if (authForm) {
    event.preventDefault();
    await submitAuthForm(authForm);
    return;
  }

  const uploadForm = event.target.closest('form[data-gallery-upload]');
  if (uploadForm) {
    event.preventDefault();
    const files = uploadForm.elements.images.files;
    const resultsArea = uploadForm.querySelector('[data-upload-results]');
    const submit = uploadForm.querySelector('button[type="submit"]');
    if (!files.length || files.length > 5) {
      resultsArea.innerHTML = '<p class="error-box">Chọn từ 1 đến 5 ảnh.</p>';
      return;
    }
    submit.disabled = true;
    resultsArea.textContent = 'Đang xử lý từng ảnh...';
    try {
      const result = await request('/photos', {
        method: 'POST',
        body: new FormData(uploadForm)
      });
      resultsArea.innerHTML = result.results.map((item) => `
        <p class="${item.ok ? 'photo-upload-success' : 'photo-upload-error'}">
          <strong>${item.ok ? 'Đã lưu' : 'Từ chối'} · ${escapeHtml(item.filename || 'Ảnh')}</strong>
          ${item.ok
            ? ` — ${item.photo.width} × ${item.photo.height}, ${item.photo.variants.length} variant WebP`
            : ` — ${escapeHtml(item.message)}`}
        </p>`).join('');
      if (result.succeeded) {
        const page = Number(new URLSearchParams(window.location.search).get('page') || 1);
        const listing = await request(`/photos?page=${page}&pageSize=24`);
        const grid = main.querySelector('[data-gallery-grid]');
        if (grid) {
          grid.classList.toggle('gallery-grid-empty', listing.items.length === 0);
          grid.innerHTML = listing.items.length
            ? listing.items.map(galleryCard).join('')
            : '<div class="panel empty-state">Thư viện chưa có ảnh. Hãy tải ảnh đầu tiên lên.</div>';
        }
        const count = main.querySelector('[data-gallery-count]');
        if (count) count.textContent = listing.total.toLocaleString('vi-VN');
        const pagination = main.querySelector('[data-gallery-pagination]');
        if (pagination) pagination.innerHTML = galleryPagination(listing.page, listing.totalPages);
      }
    } catch (error) {
      resultsArea.innerHTML = `<p class="error-box">${escapeHtml(error.message)}</p>`;
    } finally {
      submit.disabled = false;
    }
    return;
  }

  const photoEditForm = event.target.closest('form[data-photo-edit]');
  if (photoEditForm) {
    event.preventDefault();
    photoEditForm.querySelectorAll('.error-box').forEach((element) => element.remove());
    const submit = photoEditForm.querySelector('button[type="submit"]');
    const payload = {
      title: photoEditForm.elements.title.value,
      altText: photoEditForm.elements.altText.value
    };
    if (photoEditForm.querySelector('[data-transform-dirty]').dataset.transformDirty === 'true') {
      payload.rotation = photoEditForm.elements.rotation.value;
      payload.flipped = String(photoEditForm.elements.flipped.checked);
      ['cropLeft', 'cropTop', 'cropWidth', 'cropHeight'].forEach((name) => {
        payload[name] = photoEditForm.elements[name].value;
      });
    }
    submit.disabled = true;
    try {
      await request(`/photos/${encodeURIComponent(photoEditForm.dataset.id)}`, {
        method: 'PATCH',
        body: payload
      });
      navigate(`/gallery/${encodeURIComponent(photoEditForm.dataset.id)}`);
      showToast('Đã tạo phiên bản ảnh mới từ bản gốc đã chuẩn hóa.');
    } catch (error) {
      const message = document.createElement('p');
      message.className = 'error-box';
      message.setAttribute('role', 'alert');
      message.textContent = error.message;
      photoEditForm.prepend(message);
      submit.disabled = false;
    }
    return;
  }

  const filtersForm = event.target.closest('form[data-catalog-form]');
  if (filtersForm) {
    event.preventDefault();
    const data = new FormData(filtersForm);
    const resource = filtersForm.dataset.resource;
    const state = {
      q: String(data.get('q') || '').trim(),
      mode: String(data.get('mode') || 'basic'),
      category: String(data.get('category') || ''),
      minPrice: String(data.get('minPrice') || ''),
      maxPrice: String(data.get('maxPrice') || ''),
      available: String(data.get('available') || ''),
      sort: String(data.get('sort') || 'id_desc')
    };
    const pathname = resource === 'dishes' ? '/dishes' : `/admin/${resource}`;
    navigate(listUrl(pathname, state));
    return;
  }

  const form = event.target.closest('form[data-resource]');
  if (!form) return;
  event.preventDefault();
  form.querySelectorAll('.error-box').forEach((element) => element.remove());
  form.querySelectorAll('[data-error-for]').forEach((element) => { element.textContent = ''; });
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  const resource = form.dataset.resource;
  const isEdit = form.dataset.mode === 'edit';

  try {
    await request(
      `/${resource}${isEdit ? `/${encodeURIComponent(form.dataset.id)}` : ''}`,
      { method: isEdit ? 'PATCH' : 'POST', body: formDataFor(form) }
    );
    navigate(`/admin/${resource}`);
    showToast(`${isEdit ? 'Đã cập nhật' : 'Đã thêm'} ${resourceLabel(resource)}.`);
  } catch (error) {
    setFieldErrors(form, error);
    submit.disabled = false;
    form.querySelector('[aria-invalid="true"]')?.focus();
  }
});

document.addEventListener('change', (event) => {
  if (event.target.matches('form[data-catalog-form] select[name="mode"]')) {
    const queryInput = event.target.form.elements.q;
    queryInput.required = ['fulltext', 'fuzzy'].includes(event.target.value);
  }

  if (event.target.matches('[data-image-input]')) {
    const preview = event.target.closest('form').querySelector('[data-image-preview]');
    const file = event.target.files?.[0];
    if (!preview || !file) return;
    if (preview.dataset.previewUrl) URL.revokeObjectURL(preview.dataset.previewUrl);
    const previewUrl = URL.createObjectURL(file);
    preview.dataset.previewUrl = previewUrl;
    preview.src = previewUrl;
    preview.hidden = false;
  }
});

window.addEventListener('popstate', renderRoute);
renderRoute();
