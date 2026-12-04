const CHAT_PAGE_SIZE = 50;
const CATCH_UP_PAGE_SIZE = 100;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const SEEN_ID_KEY = 'restaurant-chat:last-seen-id:';
const ALLOWED_TAGS = new Set(['P', 'BR', 'STRONG', 'EM', 'UL', 'OL', 'LI', 'A']);

class ChatApiError extends Error {
  constructor(message) {
    super(message);
  }
}

function apiBase() {
  return (window.APP_CONFIG?.apiBaseUrl || window.location.origin).replace(/\/+$/, '');
}

function webSocketUrl() {
  const url = new URL('/ws/chat', apiBase());
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

async function requestChat(endpoint, options = {}) {
  let response;
  try {
    response = await fetch(`${apiBase()}/api/chat${endpoint}`, options);
  } catch {
    throw new ChatApiError('Không kết nối được máy chủ chat.');
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ChatApiError('Máy chủ chat trả về dữ liệu không hợp lệ.');
  }
  if (!response.ok || payload.ok !== true) {
    throw new ChatApiError(payload?.error?.message || 'Không thể hoàn thành yêu cầu chat.');
  }
  return payload.data;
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

function loadQuill() {
  const base = apiBase();
  if (!document.querySelector('[data-quill-styles]')) {
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = `${base}/vendor/quill/quill.snow.css`;
    stylesheet.dataset.quillStyles = 'true';
    document.head.append(stylesheet);
  }
  if (window.Quill) return Promise.resolve(window.Quill);

  return new Promise((resolve, reject) => {
    const existing = document.querySelector('[data-quill-script]');
    if (existing) {
      existing.addEventListener('load', () => resolve(window.Quill), { once: true });
      existing.addEventListener('error', () => {
        existing.remove();
        reject(new ChatApiError('Không tải được trình soạn thảo.'));
      }, { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = `${base}/vendor/quill/quill.js`;
    script.dataset.quillScript = 'true';
    script.onload = () => resolve(window.Quill);
    script.onerror = () => reject(new ChatApiError('Không tải được trình soạn thảo.'));
    document.head.append(script);
  });
}

function safeLink(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

// Dù server đã lọc HTML, trình duyệt vẫn dựng lại nội dung theo whitelist:
// chỉ tạo thẻ đoạn văn, đậm, nghiêng, danh sách và liên kết an toàn.
function appendSanitizedChildren(target, source) {
  for (const child of source.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      target.append(document.createTextNode(child.nodeValue));
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;

    const tag = child.tagName;
    if (!ALLOWED_TAGS.has(tag)) {
      appendSanitizedChildren(target, child);
      continue;
    }
    if (tag === 'BR') {
      target.append(document.createElement('br'));
      continue;
    }
    if (tag === 'A') {
      const href = safeLink(child.getAttribute('href'));
      if (!href) {
        appendSanitizedChildren(target, child);
        continue;
      }
      const anchor = document.createElement('a');
      anchor.href = href;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      appendSanitizedChildren(anchor, child);
      target.append(anchor);
      continue;
    }

    const element = document.createElement(tag === 'STRONG' ? 'strong'
      : tag === 'EM' ? 'em'
        : tag.toLowerCase());
    appendSanitizedChildren(element, child);
    target.append(element);
  }
}

function createMessageBody(html) {
  const fragment = document.createDocumentFragment();
  const parsed = new DOMParser().parseFromString(typeof html === 'string' ? html : '', 'text/html');
  appendSanitizedChildren(fragment, parsed.body);
  return fragment;
}

function readSeenId(roomSlug) {
  try {
    const value = localStorage.getItem(`${SEEN_ID_KEY}${roomSlug}`);
    return value !== null && /^(0|[1-9]\d{0,9})$/.test(value) ? Number(value) : null;
  } catch {
    return null;
  }
}

function saveSeenId(roomSlug, id) {
  try {
    localStorage.setItem(`${SEEN_ID_KEY}${roomSlug}`, String(id));
  } catch {
    return;
  }
}

function messageNode(message) {
  const article = document.createElement('article');
  article.className = 'chat-message';
  article.dataset.messageId = String(message.id);

  const header = document.createElement('header');
  header.className = 'chat-message-header';
  const sender = document.createElement('strong');
  sender.textContent = message.sender_name;
  const time = document.createElement('time');
  const date = new Date(message.created_at);
  time.dateTime = Number.isNaN(date.getTime()) ? '' : date.toISOString();
  time.textContent = Number.isNaN(date.getTime())
    ? ''
    : new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' }).format(date);
  header.append(sender, time);
  article.append(header);

  const content = document.createElement('div');
  content.className = 'chat-message-content';
  content.append(createMessageBody(message.body_sanitized));
  article.append(content);

  if (typeof message.attachment_url === 'string' &&
      /^\/media\/chat\/[0-9a-f-]+\.webp$/i.test(message.attachment_url)) {
    const image = document.createElement('img');
    image.src = new URL(message.attachment_url, apiBase()).href;
    image.alt = 'Ảnh đính kèm trong tin nhắn';
    image.loading = 'lazy';
    image.className = 'chat-message-image';
    article.append(image);
  }
  return article;
}

export async function renderChatPage(main, isCurrent = () => true) {
  main.innerHTML = '<section class="loading-panel"><div><div class="spinner"></div>Đang tải phòng chat…</div></section>';
  let rooms;
  try {
    rooms = await requestChat('/rooms');
  } catch (error) {
    if (isCurrent()) {
      main.innerHTML = `<section class="not-found"><strong>Không tải được phòng chat</strong><p>${escapeHtml(error.message)}</p></section>`;
    }
    return () => {};
  }
  if (!isCurrent()) return () => {};

  main.innerHTML = `
    <section class="spa-page chat-page">
      <div class="spa-heading">
        <div><p class="eyebrow">Realtime</p><h1>Phòng chat</h1>
          <p>Tin nhắn được lưu riêng theo từng phòng.</p></div>
        <span class="chat-connection" data-chat-connection role="status">Chưa tham gia phòng</span>
      </div>
      <section class="panel chat-panel" aria-label="Trò chuyện">
        <form class="chat-session-form" data-chat-session>
          <div class="field"><label for="chat-display-name">Tên hiển thị</label>
            <input id="chat-display-name" name="displayName" maxlength="40" autocomplete="nickname" required></div>
          <div class="field"><label for="chat-room">Phòng</label>
            <select id="chat-room" name="roomSlug" required>${rooms.map((room) =>
    `<option value="${escapeHtml(room.slug)}">${escapeHtml(room.name)}</option>`
  ).join('')}</select></div>
          <button type="submit" data-chat-join>Vào phòng</button>
        </form>
        <p class="chat-feedback" data-chat-feedback role="status" aria-live="polite"></p>
        <section class="chat-history" aria-label="Lịch sử tin nhắn">
          <button type="button" class="button button-secondary chat-load-older" data-chat-load-older hidden>Tải tin nhắn cũ hơn</button>
          <div class="chat-message-list" data-chat-messages role="log" aria-live="polite" aria-relevant="additions"></div>
        </section>
        <form class="chat-composer" data-chat-composer>
          <div class="chat-editor" data-chat-editor aria-label="Nội dung tin nhắn"></div>
          <div class="chat-attachment">
            <label class="button button-secondary" for="chat-image">Đính kèm ảnh</label>
            <input id="chat-image" type="file" accept="image/jpeg,image/png,image/webp" data-chat-image>
            <img class="chat-image-preview" data-chat-image-preview alt="Xem trước ảnh đính kèm" hidden>
            <button type="button" class="button button-secondary" data-chat-remove-image hidden>Gỡ ảnh</button>
            <span class="hint">JPEG, PNG hoặc WebP · tối đa 5 MB · một ảnh/tin nhắn</span>
          </div>
          <div class="chat-send-row">
            <span class="chat-feedback" data-chat-send-status role="status" aria-live="polite"></span>
            <div class="button-row">
              <button type="button" class="button button-secondary" data-chat-cancel hidden>Hủy tin đang chờ</button>
              <button type="submit" data-chat-send disabled>Gửi tin nhắn</button>
            </div>
          </div>
        </form>
      </section>
    </section>`;

  const sessionForm = main.querySelector('[data-chat-session]');
  const composerForm = main.querySelector('[data-chat-composer]');
  const roomSelect = sessionForm.elements.roomSlug;
  const nameInput = sessionForm.elements.displayName;
  const joinButton = sessionForm.querySelector('[data-chat-join]');
  const connectionStatus = main.querySelector('[data-chat-connection]');
  const feedback = main.querySelector('[data-chat-feedback]');
  const sendStatus = main.querySelector('[data-chat-send-status]');
  const messageList = main.querySelector('[data-chat-messages]');
  const sendButton = main.querySelector('[data-chat-send]');
  const cancelButton = main.querySelector('[data-chat-cancel]');
  const imageInput = main.querySelector('[data-chat-image]');
  const imagePreview = main.querySelector('[data-chat-image-preview]');
  const removeImageButton = main.querySelector('[data-chat-remove-image]');
  const loadOlderButton = main.querySelector('[data-chat-load-older]');

  let quill;
  let socket;
  let activeRoomSlug = null;
  let joinedRoomSlug = null;
  let lastSeenId = null;
  let syncGeneration = 0;
  let pending = null;
  let reconnectTimer;
  let reconnectDelay = 1000;
  let imagePreviewUrl = null;
  let historyHasMore = false;
  let disposed = false;
  const messages = new Map();
  const clientMessageIds = new Set();

  const setFeedback = (message, isError = false) => {
    feedback.textContent = message;
    feedback.classList.toggle('is-error', isError);
  };
  const setSendStatus = (message, isError = false) => {
    sendStatus.textContent = message;
    sendStatus.classList.toggle('is-error', isError);
  };
  const setConnection = (message, disconnected = false) => {
    connectionStatus.textContent = message;
    connectionStatus.classList.toggle('is-disconnected', disconnected);
  };
  const renderMessages = (shouldScroll = false) => {
    const nodes = [...messages.values()]
      .sort((left, right) => left.id - right.id)
      .map(messageNode);
    messageList.replaceChildren(...nodes);
    if (shouldScroll) messageList.scrollTop = messageList.scrollHeight;
  };
  const persistSeen = () => {
    if (!activeRoomSlug || lastSeenId === null) return;
    saveSeenId(activeRoomSlug, lastSeenId);
  };
  const setHistoryButton = () => { loadOlderButton.hidden = !historyHasMore; };

  function mergeMessage(message) {
    if (!message || message.room_slug !== activeRoomSlug) return false;
    if (!Number.isSafeInteger(message.id) || message.id < 1) return false;
    if (typeof message.client_msg_id !== 'string' || typeof message.sender_name !== 'string') return false;
    // Khử trùng theo id và client_msg_id để không lặp tin khi vừa WS vừa đồng bộ lịch sử.
    if (messages.has(message.id) || clientMessageIds.has(message.client_msg_id)) return false;
    messages.set(message.id, message);
    clientMessageIds.add(message.client_msg_id);
    return true;
  }

  function updateComposerState() {
    if (!pending) {
      quill?.enable(true);
      imageInput.disabled = false;
      removeImageButton.disabled = false;
      sendButton.disabled = !joinedRoomSlug;
      sendButton.textContent = 'Gửi tin nhắn';
      cancelButton.hidden = true;
      return;
    }
    quill?.enable(false);
    imageInput.disabled = true;
    removeImageButton.disabled = true;
    sendButton.textContent = pending.failed ? 'Thử lại' : (pending.inFlight ? 'Đang gửi…' : 'Gửi tin nhắn');
    sendButton.disabled = !pending.failed;
    cancelButton.hidden = !pending.failed;
  }

  function settlePending(message) {
    if (!pending) return;
    pending = null;
    quill?.setText('');
    imageInput.value = '';
    clearImagePreview();
    setFeedback('');
    setSendStatus('Đã gửi');
    updateComposerState();
  }

  function clearImagePreview() {
    if (imagePreviewUrl) URL.revokeObjectURL(imagePreviewUrl);
    imagePreviewUrl = null;
    imagePreview.removeAttribute('src');
    imagePreview.hidden = true;
    removeImageButton.hidden = true;
  }

  // Đổi phòng: rời phòng cũ trước rồi mới join phòng mới.
  function changeRoom() {
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeRoomSlug) return;
    if (joinedRoomSlug && joinedRoomSlug !== activeRoomSlug) {
      socket.send(JSON.stringify({ type: 'room:leave' }));
      joinedRoomSlug = null;
    }
    socket.send(JSON.stringify({ type: 'room:join', room_slug: activeRoomSlug }));
  }

  function ensureConnection() {
    if (disposed || !activeRoomSlug ||
        (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState))) {
      return;
    }
    setConnection('Đang kết nối…');
    socket = new WebSocket(webSocketUrl());
    socket.addEventListener('open', () => {
      reconnectDelay = 1000;
      changeRoom();
    });
    socket.addEventListener('message', (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        setConnection('Máy chủ gửi dữ liệu không hợp lệ.', true);
        return;
      }

      if (payload.type === 'room:joined' && payload.room?.slug === activeRoomSlug) {
        joinedRoomSlug = activeRoomSlug;
        joinButton.textContent = 'Đổi phòng';
        setConnection(`Đang ở ${payload.room.name}`);
        syncRoom(activeRoomSlug);
        return;
      }
      if (payload.type === 'message:new') {
        addMessage(payload.message);
        return;
      }
      if (payload.type === 'message:ack') {
        addMessage(payload.message);
        if (pending && pending.clientMsgId === payload.client_msg_id) settlePending(payload.message);
        return;
      }
      if (payload.type === 'error') {
        if (pending && pending.inFlight) {
          pending.inFlight = false;
          pending.failed = true;
          setSendStatus(`Gửi thất bại: ${payload.message || 'lỗi máy chủ'}`, true);
          updateComposerState();
        } else {
          setFeedback(payload.message || 'Không thể gửi tin nhắn.', true);
        }
      }
    });
    socket.addEventListener('close', () => {
      joinedRoomSlug = null;
      if (pending && pending.inFlight) {
        pending.inFlight = false;
        if (!pending.failed) setSendStatus('Đang chờ kết nối lại…');
        updateComposerState();
      }
      if (disposed || !activeRoomSlug) return;
      setConnection('Mất kết nối · đang thử kết nối lại…', true);
      reconnectTimer = window.setTimeout(() => {
        reconnectDelay = Math.min(reconnectDelay * 2, 30000);
        ensureConnection();
      }, reconnectDelay);
    });
    socket.addEventListener('error', () => {
      setConnection('Không kết nối được máy chủ chat.', true);
    });
  }

  function addMessage(message) {
    const stickToBottom = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 100;
    if (!mergeMessage(message)) return;
    renderMessages(stickToBottom);
  }

  async function fetchMessages(roomSlug, query) {
    return requestChat(`/rooms/${encodeURIComponent(roomSlug)}/messages?${query}`);
  }

  // Đồng bộ tin nhắn có id > lastSeenId của phòng hiện tại sau khi join/reconnect.
  async function syncRoom(roomSlug) {
    const generation = ++syncGeneration;
    const stale = () => disposed || generation !== syncGeneration || roomSlug !== activeRoomSlug;
    try {
      if (lastSeenId === null) {
        const latest = await fetchMessages(roomSlug, `limit=${CHAT_PAGE_SIZE}`);
        if (stale()) return;
        historyHasMore = latest.hasMore;
        for (const message of latest.items) mergeMessage(message);
        lastSeenId = latest.items.reduce((highest, message) => Math.max(highest, message.id), 0);
        persistSeen();
        renderMessages(true);
        setHistoryButton();
      }

      for (;;) {
        const page = await fetchMessages(roomSlug, `after_id=${lastSeenId}&limit=${CATCH_UP_PAGE_SIZE}`);
        if (stale()) return;
        for (const message of page.items) mergeMessage(message);
        if (page.items.length) {
          lastSeenId = page.items.reduce((highest, message) => Math.max(highest, message.id), lastSeenId);
          persistSeen();
          renderMessages(true);
        }
        if (!page.hasMore) break;
      }

      if (stale()) return;
      setFeedback('');
      if (pending?.roomSlug === roomSlug && joinedRoomSlug === roomSlug) {
        if (pending.failed) {
          setSendStatus('Gửi thất bại · bấm Thử lại để gửi lại.', true);
        } else {
          setSendStatus('Đang gửi…');
          sendPending();
        }
      }
      updateComposerState();
    } catch (error) {
      if (stale()) return;
      setConnection('Đã kết nối nhưng chưa đồng bộ xong.', true);
      setFeedback(error.message, true);
      window.setTimeout(() => {
        if (!disposed && joinedRoomSlug === roomSlug) syncRoom(roomSlug);
      }, 3000);
    }
  }

  async function uploadPendingImage(current) {
    if (!current.file || current.attachmentId) return;
    const form = new FormData();
    form.append('image', current.file);
    setSendStatus('Đang tải ảnh…');
    const uploaded = await requestChat('/uploads', { method: 'POST', body: form });
    if (pending === current) current.attachmentId = uploaded.attachment_id;
  }

  function sendPending() {
    if (!pending || disposed || pending.inFlight) return;
    if (!socket || socket.readyState !== WebSocket.OPEN || joinedRoomSlug !== pending.roomSlug) {
      setSendStatus('Đang chờ kết nối lại…');
      ensureConnection();
      updateComposerState();
      return;
    }

    const current = pending;
    current.inFlight = true;
    current.failed = false;
    setSendStatus(current.attachmentId && current.file ? 'Đang gửi…' : 'Đang gửi…');
    updateComposerState();

    uploadPendingImage(current)
      .then(() => {
        if (disposed || pending !== current) return;
        if (!socket || socket.readyState !== WebSocket.OPEN || joinedRoomSlug !== current.roomSlug) {
          current.inFlight = false;
          setSendStatus('Đang chờ kết nối lại…');
          updateComposerState();
          ensureConnection();
          return;
        }
        socket.send(JSON.stringify({
          type: 'message:send',
          room_slug: current.roomSlug,
          client_msg_id: current.clientMsgId,
          sender_name: current.senderName,
          body: current.body,
          attachment_id: current.attachmentId
        }));
      })
      .catch((error) => {
        if (pending !== current) return;
        current.inFlight = false;
        current.failed = true;
        setSendStatus(`Gửi thất bại: ${error.message}`, true);
        updateComposerState();
      });
  }

  function cancelPending() {
    if (!pending) return;
    pending = null;
    setSendStatus('');
    setFeedback('Tin chưa gửi đã được hủy. Nội dung vẫn còn trong trình soạn thảo.');
    updateComposerState();
  }

  sessionForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const roomSlug = roomSelect.value;
    const senderName = nameInput.value.trim();
    if (!senderName) {
      setFeedback('Vui lòng nhập tên hiển thị.', true);
      nameInput.focus();
      return;
    }
    if (pending && pending.roomSlug !== roomSlug) {
      roomSelect.value = activeRoomSlug;
      setFeedback('Hãy gửi hoặc hủy tin đang chờ trước khi đổi phòng.', true);
      return;
    }
    if (pending && pending.senderName !== senderName) {
      nameInput.value = pending.senderName;
      setFeedback('Hãy gửi hoặc hủy tin đang chờ trước khi đổi tên hiển thị.', true);
      return;
    }
    const changedRoom = roomSlug !== activeRoomSlug;
    activeRoomSlug = roomSlug;
    if (changedRoom) {
      syncGeneration += 1;
      messages.clear();
      clientMessageIds.clear();
      historyHasMore = false;
      lastSeenId = readSeenId(roomSlug);
      renderMessages();
      setHistoryButton();
      joinButton.textContent = 'Vào phòng';
    }
    sendButton.disabled = true;
    setFeedback('');
    ensureConnection();
    if (socket && socket.readyState === WebSocket.OPEN) changeRoom();
    if (pending) pending.senderName = senderName;
    setConnection(`Đang tham gia ${roomSelect.selectedOptions[0]?.textContent || 'phòng chat'}…`);
  });

  composerForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (pending) {
      sendPending();
      return;
    }
    if (!activeRoomSlug || !joinedRoomSlug) {
      setFeedback('Hãy nhập tên và tham gia phòng trước khi gửi.', true);
      return;
    }
    const body = quill.root.innerHTML;
    const text = quill.getText().trim();
    const file = imageInput.files?.[0] || null;
    if (!text && !file) {
      setFeedback('Hãy nhập nội dung hoặc đính kèm ảnh.', true);
      return;
    }
    if (file && file.size > MAX_IMAGE_BYTES) {
      setFeedback('Ảnh vượt quá dung lượng tối đa 5 MB. Nội dung soạn vẫn được giữ nguyên.', true);
      return;
    }
    pending = {
      clientMsgId: crypto.randomUUID(),
      roomSlug: activeRoomSlug,
      senderName: nameInput.value.trim(),
      body,
      file,
      attachmentId: null,
      inFlight: false,
      failed: false
    };
    setFeedback('');
    setSendStatus('Đang gửi…');
    updateComposerState();
    sendPending();
  });

  imageInput.addEventListener('change', () => {
    clearImagePreview();
    const file = imageInput.files?.[0];
    if (!file) return;
    imagePreviewUrl = URL.createObjectURL(file);
    imagePreview.src = imagePreviewUrl;
    imagePreview.hidden = false;
    removeImageButton.hidden = false;
    if (file.size > MAX_IMAGE_BYTES) {
      setFeedback('Ảnh vượt quá dung lượng tối đa 5 MB. Nội dung soạn vẫn được giữ nguyên.', true);
    } else {
      setFeedback('');
    }
  });

  removeImageButton.addEventListener('click', () => {
    imageInput.value = '';
    clearImagePreview();
    setFeedback('');
  });

  cancelButton.addEventListener('click', cancelPending);

  loadOlderButton.addEventListener('click', async () => {
    if (!activeRoomSlug || !messages.size) return;
    loadOlderButton.disabled = true;
    try {
      const oldest = Math.min(...messages.keys());
      const oldHeight = messageList.scrollHeight;
      const oldScrollTop = messageList.scrollTop;
      const page = await fetchMessages(activeRoomSlug, `before_id=${oldest}&limit=${CHAT_PAGE_SIZE}`);
      for (const message of page.items) mergeMessage(message);
      historyHasMore = page.hasMore;
      setHistoryButton();
      renderMessages(false);
      messageList.scrollTop = oldScrollTop + messageList.scrollHeight - oldHeight;
    } catch (error) {
      setFeedback(error.message, true);
    } finally {
      loadOlderButton.disabled = false;
    }
  });

  try {
    const Quill = await loadQuill();
    if (!isCurrent() || disposed) return () => {};
    quill = new Quill(main.querySelector('[data-chat-editor]'), {
      theme: 'snow',
      placeholder: 'Viết tin nhắn…',
      formats: ['bold', 'italic', 'list', 'link'],
      modules: {
        toolbar: [
          ['bold', 'italic'],
          [{ list: 'ordered' }, { list: 'bullet' }],
          ['link'],
          ['clean']
        ]
      }
    });
    sendButton.disabled = true;
  } catch (error) {
    setFeedback(error.message, true);
    sendButton.disabled = true;
  }

  return () => {
    disposed = true;
    syncGeneration += 1;
    window.clearTimeout(reconnectTimer);
    if (socket && socket.readyState < WebSocket.CLOSING) {
      socket.send(JSON.stringify({ type: 'room:leave' }));
      socket.close();
    }
    clearImagePreview();
  };
}
