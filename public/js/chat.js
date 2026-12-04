const CHAT_PAGE_SIZE = 50;
const CATCH_UP_PAGE_SIZE = 100;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ROOM_SEQUENCE_KEY = 'restaurant-chat:last-sequence:';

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

function appendFormattedText(parent, text, attributes) {
  let node = document.createTextNode(text);
  const link = safeLink(attributes?.link);
  if (link) {
    const anchor = document.createElement('a');
    anchor.href = link;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.append(node);
    node = anchor;
  }
  if (attributes?.italic === true) {
    const emphasis = document.createElement('em');
    emphasis.append(node);
    node = emphasis;
  }
  if (attributes?.bold === true) {
    const strong = document.createElement('strong');
    strong.append(node);
    node = strong;
  }
  parent.append(node);
}

function createRichText(content) {
  const fragment = document.createDocumentFragment();
  const lines = [];
  let runs = [];
  for (const operation of Array.isArray(content?.ops) ? content.ops : []) {
    if (typeof operation?.insert !== 'string') continue;
    for (const character of Array.from(operation.insert)) {
      const attributes = operation.attributes || {};
      if (character === '\n') {
        lines.push({ runs, list: attributes.list === 'ordered' || attributes.list === 'bullet'
          ? attributes.list
          : null });
        runs = [];
        continue;
      }
      const inlineAttributes = {
        bold: attributes.bold === true,
        italic: attributes.italic === true,
        link: safeLink(attributes.link)
      };
      const previous = runs[runs.length - 1];
      if (previous && JSON.stringify(previous.attributes) === JSON.stringify(inlineAttributes)) {
        previous.text += character;
      } else {
        runs.push({ text: character, attributes: inlineAttributes });
      }
    }
  }
  if (runs.length) lines.push({ runs, list: null });
  if (!lines.length) lines.push({ runs: [], list: null });

  let activeList = null;
  let activeListType = null;
  for (const line of lines) {
    if (line.list) {
      if (activeListType !== line.list) {
        activeList = document.createElement(line.list === 'ordered' ? 'ol' : 'ul');
        fragment.append(activeList);
        activeListType = line.list;
      }
      const item = document.createElement('li');
      for (const run of line.runs) appendFormattedText(item, run.text, run.attributes);
      activeList.append(item);
      continue;
    }

    activeList = null;
    activeListType = null;
    const paragraph = document.createElement('p');
    for (const run of line.runs) appendFormattedText(paragraph, run.text, run.attributes);
    fragment.append(paragraph);
  }
  return fragment;
}

function cursorFromStorage(roomId) {
  try {
    const value = localStorage.getItem(`${ROOM_SEQUENCE_KEY}${roomId}`);
    return value !== null && /^(0|[1-9]\d{0,18})$/.test(value) ? BigInt(value) : null;
  } catch {
    return null;
  }
}

function saveCursor(roomId, sequence) {
  try {
    localStorage.setItem(`${ROOM_SEQUENCE_KEY}${roomId}`, sequence.toString());
  } catch {
    return;
  }
}

function messageNode(message) {
  const article = document.createElement('article');
  article.className = 'chat-message';
  article.dataset.sequence = message.sequence;

  const header = document.createElement('header');
  header.className = 'chat-message-header';
  const sender = document.createElement('strong');
  sender.textContent = message.senderName;
  const time = document.createElement('time');
  const date = new Date(message.createdAt);
  time.dateTime = Number.isNaN(date.getTime()) ? '' : date.toISOString();
  time.textContent = Number.isNaN(date.getTime())
    ? ''
    : new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' }).format(date);
  header.append(sender, time);
  article.append(header);

  const content = document.createElement('div');
  content.className = 'chat-message-content';
  content.append(createRichText(message.content));
  article.append(content);

  if (typeof message.imageUrl === 'string' &&
      /^\/media\/chat\/[0-9a-f-]+\.webp$/i.test(message.imageUrl)) {
    const image = document.createElement('img');
    image.src = new URL(message.imageUrl, apiBase()).href;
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
            <select id="chat-room" name="roomId" required>${rooms.map((room) =>
    `<option value="${escapeHtml(room.id)}">${escapeHtml(room.name)}</option>`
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
  const roomSelect = sessionForm.elements.roomId;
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
  let activeRoomId = null;
  let joinedRoomId = null;
  let lastSequence = null;
  let syncGeneration = 0;
  let pending = null;
  let reconnectTimer;
  let reconnectDelay = 1000;
  let imagePreviewUrl = null;
  let historyHasMore = false;
  let disposed = false;
  const messages = new Map();
  const clientMessageIds = new Set();
  const cursors = new Map();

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
      .sort((left, right) => BigInt(left.sequence) < BigInt(right.sequence) ? -1 : 1)
      .map(messageNode);
    messageList.replaceChildren(...nodes);
    if (shouldScroll) messageList.scrollTop = messageList.scrollHeight;
  };
  const persistCursor = () => {
    if (!activeRoomId || lastSequence === null) return;
    cursors.set(activeRoomId, lastSequence);
    saveCursor(activeRoomId, lastSequence);
  };
  const advanceCursor = () => {
    if (lastSequence === null) return;
    let next = lastSequence + 1n;
    while (messages.has(next.toString())) {
      lastSequence = next;
      next += 1n;
    }
    persistCursor();
  };
  const setHistoryButton = () => { loadOlderButton.hidden = !historyHasMore; };

  function updateComposerState() {
    if (!pending) {
      quill?.enable(true);
      imageInput.disabled = false;
      removeImageButton.disabled = false;
      sendButton.disabled = !joinedRoomId;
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

  function settlePending() {
    if (!pending) return;
    pending = null;
    quill?.setText('');
    imageInput.value = '';
    clearImagePreview();
    setFeedback('');
    setSendStatus('Đã gửi');
    updateComposerState();
  }

  function addMessage(message) {
    if (!message || message.roomId !== activeRoomId ||
        typeof message.sequence !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(message.sequence)) {
      return;
    }
    if (messages.has(message.sequence) || clientMessageIds.has(message.clientMessageId)) return;
    const stickToBottom = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 100;
    messages.set(message.sequence, message);
    clientMessageIds.add(message.clientMessageId);
    renderMessages(stickToBottom);
    if (pending && message.clientMessageId === pending.clientMessageId) settlePending();
    if (lastSequence !== null) advanceCursor();
  }

  function getCursorFromStorage(roomId) {
    if (cursors.has(roomId)) return cursors.get(roomId);
    const stored = cursorFromStorage(roomId);
    if (stored !== null) cursors.set(roomId, stored);
    return stored;
  }

  function clearImagePreview() {
    if (imagePreviewUrl) URL.revokeObjectURL(imagePreviewUrl);
    imagePreviewUrl = null;
    imagePreview.removeAttribute('src');
    imagePreview.hidden = true;
    removeImageButton.hidden = true;
  }

  function sendJoin() {
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeRoomId) return;
    socket.send(JSON.stringify({ type: 'room:join', roomId: activeRoomId }));
  }

  function ensureConnection() {
    if (disposed || !activeRoomId ||
        (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState))) {
      return;
    }
    setConnection('Đang kết nối…');
    socket = new WebSocket(webSocketUrl());
    socket.addEventListener('open', () => {
      reconnectDelay = 1000;
      sendJoin();
    });
    socket.addEventListener('message', (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        setConnection('Máy chủ gửi dữ liệu không hợp lệ.', true);
        return;
      }

      if (payload.type === 'room:joined' && payload.room?.id === activeRoomId) {
        joinedRoomId = activeRoomId;
        joinButton.textContent = 'Đổi phòng';
        setConnection(`Đang ở ${payload.room.name}`);
        syncRoom(activeRoomId, payload.lastSequence);
        return;
      }
      if (payload.type === 'message:new') {
        addMessage(payload.message);
        return;
      }
      if (payload.type === 'message:ack') {
        addMessage(payload.message);
        if (pending && pending.clientMessageId === payload.clientMessageId) settlePending();
        return;
      }
      if (payload.type === 'error') {
        if (pending) {
          pending.inFlight = false;
          updateSendFailure(payload.message || 'Gửi thất bại.');
        } else {
          setFeedback(payload.message || 'Không thể gửi tin nhắn.', true);
        }
      }
    });
    socket.addEventListener('close', () => {
      joinedRoomId = null;
      if (pending) pending.inFlight = false;
      if (disposed || !activeRoomId) return;
      setConnection('Mất kết nối · đang thử kết nối lại…', true);
      if (pending) {
        setSendStatus('Đang chờ kết nối lại…');
        updateComposerState();
      }
      reconnectTimer = window.setTimeout(() => {
        reconnectDelay = Math.min(reconnectDelay * 2, 30000);
        ensureConnection();
      }, reconnectDelay);
    });
    socket.addEventListener('error', () => {
      setConnection('Không kết nối được máy chủ chat.', true);
    });
  }

  function updateSendFailure(message) {
    pending.failed = true;
    setSendStatus(`Gửi thất bại: ${message}`, true);
    updateComposerState();
  }

  async function fetchMessages(roomId, query) {
    return requestChat(`/rooms/${encodeURIComponent(roomId)}/messages?${query}`);
  }

  async function syncRoom(roomId, targetValue) {
    const generation = ++syncGeneration;
    const target = BigInt(targetValue);
    const stale = () => disposed || generation !== syncGeneration || roomId !== activeRoomId;
    try {
      const latest = await fetchMessages(roomId, `limit=${CHAT_PAGE_SIZE}`);
      if (stale()) return;
      historyHasMore = latest.hasMore;
      setHistoryButton();

      const stored = getCursorFromStorage(roomId);
      for (const message of latest.items) {
        addMessage(message);
      }
      renderMessages(true);
      if (stored === null || stored > target) {
        lastSequence = target;
        persistCursor();
        advanceCursor();
      } else {
        lastSequence = stored;
        advanceCursor();
        while (lastSequence < target) {
          const page = await fetchMessages(
            roomId,
            `after=${lastSequence}&through=${target}&limit=${CATCH_UP_PAGE_SIZE}`
          );
          if (stale()) return;
          if (!page.items.length) throw new ChatApiError('Không thể đồng bộ đầy đủ lịch sử tin nhắn.');
          const previous = lastSequence;
          for (const message of page.items) addMessage(message);
          advanceCursor();
          if (lastSequence === previous) {
            throw new ChatApiError('Lịch sử chat có khoảng trống sequence; chưa thể xác nhận đồng bộ.');
          }
        }
      }

      if (stale()) return;
      setFeedback('');
      if (pending?.roomId === roomId && joinedRoomId === roomId) {
        sendPending();
      } else {
        sendButton.disabled = false;
      }
      updateComposerState();
    } catch (error) {
      if (stale()) return;
      setConnection('Đã kết nối nhưng chưa đồng bộ xong.', true);
      setFeedback(error.message, true);
      window.setTimeout(() => {
        if (!disposed && joinedRoomId === roomId) syncRoom(roomId, target.toString());
      }, 3000);
    }
  }

  async function uploadPendingImage(current) {
    if (!current.file || current.imageUploadId) return;
    const form = new FormData();
    form.append('image', current.file);
    setSendStatus('Đang tải ảnh…');
    const uploaded = await requestChat('/uploads', { method: 'POST', body: form });
    if (pending === current) current.imageUploadId = uploaded.id;
  }

  function sendPending() {
    if (!pending || disposed || pending.inFlight) return;
    if (!socket || socket.readyState !== WebSocket.OPEN || joinedRoomId !== pending.roomId) {
      setSendStatus('Đang chờ kết nối lại…');
      ensureConnection();
      updateComposerState();
      return;
    }

    const current = pending;
    current.inFlight = true;
    current.failed = false;
    setSendStatus(current.imageUploadId && current.file ? 'Đang gửi…' : 'Đang gửi…');
    updateComposerState();

    uploadPendingImage(current)
      .then(() => {
        if (disposed || pending !== current) return;
        if (!socket || socket.readyState !== WebSocket.OPEN || joinedRoomId !== current.roomId) {
          current.inFlight = false;
          setSendStatus('Đang chờ kết nối lại…');
          updateComposerState();
          ensureConnection();
          return;
        }
        socket.send(JSON.stringify({
          type: 'message:send',
          roomId: current.roomId,
          clientMessageId: current.clientMessageId,
          senderName: current.senderName,
          content: current.content,
          imageUploadId: current.imageUploadId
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
    const roomId = roomSelect.value;
    const senderName = nameInput.value.trim();
    if (!senderName) {
      setFeedback('Vui lòng nhập tên hiển thị.', true);
      nameInput.focus();
      return;
    }
    if (pending && pending.roomId !== roomId) {
      roomSelect.value = activeRoomId;
      setFeedback('Hãy gửi hoặc hủy tin đang chờ trước khi đổi phòng.', true);
      return;
    }
    if (pending && pending.senderName !== senderName) {
      nameInput.value = pending.senderName;
      setFeedback('Hãy gửi hoặc hủy tin đang chờ trước khi đổi tên hiển thị.', true);
      return;
    }
    const changedRoom = roomId !== activeRoomId;
    activeRoomId = roomId;
    joinedRoomId = null;
    if (changedRoom) {
      syncGeneration += 1;
      lastSequence = null;
      messages.clear();
      clientMessageIds.clear();
      historyHasMore = false;
      renderMessages();
      setHistoryButton();
      joinButton.textContent = 'Vào phòng';
    }
    sendButton.disabled = true;
    setFeedback('');
    ensureConnection();
    sendJoin();
    if (pending) pending.senderName = senderName;
    setConnection(`Đang tham gia ${roomSelect.selectedOptions[0]?.textContent || 'phòng chat'}…`);
  });

  composerForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (pending) {
      sendPending();
      return;
    }
    if (!activeRoomId || !joinedRoomId) {
      setFeedback('Hãy nhập tên và tham gia phòng trước khi gửi.', true);
      return;
    }
    const content = quill.getContents();
    const hasVisibleText = content.ops.some((operation) =>
      typeof operation.insert === 'string' && operation.insert.replace(/\s/g, '').length > 0
    );
    const file = imageInput.files?.[0] || null;
    if (!hasVisibleText && !file) {
      setFeedback('Hãy nhập nội dung hoặc đính kèm ảnh.', true);
      return;
    }
    if (file && file.size > MAX_IMAGE_BYTES) {
      setFeedback('Ảnh vượt quá dung lượng tối đa 5 MB. Nội dung soạn vẫn được giữ nguyên.', true);
      return;
    }
    pending = {
      clientMessageId: crypto.randomUUID(),
      roomId: activeRoomId,
      senderName: nameInput.value.trim(),
      content,
      file,
      imageUploadId: null,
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
    if (!activeRoomId || !messages.size) return;
    loadOlderButton.disabled = true;
    try {
      const oldest = [...messages.keys()].reduce((minimum, sequence) =>
        BigInt(sequence) < BigInt(minimum) ? sequence : minimum
      );
      const oldHeight = messageList.scrollHeight;
      const oldScrollTop = messageList.scrollTop;
      const page = await fetchMessages(activeRoomId, `before=${oldest}&limit=${CHAT_PAGE_SIZE}`);
      for (const message of page.items) addMessage(message);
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
      socket.close();
    }
    clearImagePreview();
  };
}
