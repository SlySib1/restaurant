const { WebSocket, WebSocketServer } = require('ws');
const { ChatInputError, isRoomSlug } = require('./content');
const { createChatMessage } = require('./messages');
const { startChatUploadCleanup } = require('./storage');

const HEARTBEAT_INTERVAL = 30000;
const MAX_PAYLOAD_BYTES = 64 * 1024;

function send(socket, payload) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function isAllowedOrigin(request, allowedOrigins) {
  const origin = request.headers.origin;
  if (!origin) return true;
  if (allowedOrigins.has(origin)) return true;
  try {
    const parsedOrigin = new URL(origin);
    return ['http:', 'https:'].includes(parsedOrigin.protocol) &&
      parsedOrigin.host === request.headers.host;
  } catch {
    return false;
  }
}

function removeFromRoom(socket, roomMembers) {
  if (!socket.roomSlug) return;
  const members = roomMembers.get(socket.roomSlug);
  if (members) {
    members.delete(socket);
    if (!members.size) roomMembers.delete(socket.roomSlug);
  }
  socket.roomSlug = null;
}

function broadcast(roomMembers, roomSlug, payload) {
  const members = roomMembers.get(roomSlug);
  if (!members) return;
  const encoded = JSON.stringify(payload);
  for (const socket of members) {
    if (socket.readyState === WebSocket.OPEN) socket.send(encoded);
  }
}

function attachChatWebSocket(server, {
  prisma,
  allowedOrigins = new Set(),
  logger = console,
  cleanupUploads = true
} = {}) {
  if (!prisma) throw new TypeError('A Prisma client is required for chat WebSocket.');

  const webSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES
  });
  // Mỗi room_slug là một room riêng; mỗi kết nối chỉ ở trong một room tại một thời điểm.
  const roomMembers = new Map();
  const stopCleanup = cleanupUploads ? startChatUploadCleanup(prisma, logger) : () => {};

  function handleUpgrade(request, socket, head) {
    let pathname;
    try {
      pathname = new URL(request.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws/chat') {
      socket.destroy();
      return;
    }
    if (!isAllowedOrigin(request, allowedOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    webSocketServer.handleUpgrade(request, socket, head, (client) => {
      webSocketServer.emit('connection', client, request);
    });
  }

  server.on('upgrade', handleUpgrade);
  webSocketServer.on('connection', (socket) => {
    socket.isAlive = true;
    socket.roomSlug = null;
    let eventQueue = Promise.resolve();
    socket.on('pong', () => { socket.isAlive = true; });

    socket.on('message', (buffer) => {
      let event;
      try {
        event = JSON.parse(buffer.toString('utf8'));
      } catch {
        send(socket, {
          type: 'error',
          code: 'INVALID_EVENT',
          message: 'Thông điệp WebSocket không hợp lệ.'
        });
        return;
      }

      eventQueue = eventQueue.then(() => handleEvent(socket, event)).catch((error) => {
        if (error instanceof ChatInputError) {
          send(socket, { type: 'error', code: error.code, message: error.message });
          return;
        }
        logger.error('Chat WebSocket request failed:', error);
        send(socket, {
          type: 'error',
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Không thể xử lý tin nhắn lúc này.'
        });
      });
    });

    socket.on('close', () => removeFromRoom(socket, roomMembers));
    socket.on('error', (error) => logger.error('Chat WebSocket connection failed:', error));
  });

  async function handleEvent(socket, event) {
    if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string') {
      throw new ChatInputError(400, 'INVALID_EVENT', 'Thông điệp WebSocket không hợp lệ.');
    }

    if (event.type === 'room:join') {
      if (!isRoomSlug(event.room_slug)) {
        throw new ChatInputError(400, 'INVALID_ROOM', 'Phòng chat không hợp lệ.');
      }
      removeFromRoom(socket, roomMembers);
      const room = await prisma.chatRoom.findUnique({
        where: { slug: event.room_slug },
        select: { slug: true, name: true }
      });
      if (!room) throw new ChatInputError(404, 'ROOM_NOT_FOUND', 'Không tìm thấy phòng chat.');

      socket.roomSlug = room.slug;
      if (!roomMembers.has(room.slug)) roomMembers.set(room.slug, new Set());
      roomMembers.get(room.slug).add(socket);
      // Client tự gọi REST after_id=lastSeenId để bù các tin bị bỏ lỡ trong lúc mất kết nối.
      send(socket, {
        type: 'room:joined',
        room: { slug: room.slug, name: room.name }
      });
      return;
    }

    if (event.type === 'room:leave') {
      removeFromRoom(socket, roomMembers);
      send(socket, { type: 'room:left' });
      return;
    }

    if (event.type === 'message:send') {
      if (!socket.roomSlug || event.room_slug !== socket.roomSlug) {
        throw new ChatInputError(403, 'ROOM_NOT_JOINED', 'Hãy tham gia phòng trước khi gửi tin nhắn.');
      }
      // Tin chỉ được phát sau khi server đã lưu thành công vào CSDL.
      const result = await createChatMessage(prisma, { ...event, room_slug: socket.roomSlug, body: event.body });
      broadcast(roomMembers, socket.roomSlug, { type: 'message:new', message: result.message });
      send(socket, {
        type: 'message:ack',
        client_msg_id: result.message.client_msg_id,
        message: result.message
      });
      return;
    }

    throw new ChatInputError(400, 'UNKNOWN_EVENT', 'Loại sự kiện WebSocket không được hỗ trợ.');
  }

  const heartbeat = setInterval(() => {
    for (const socket of webSocketServer.clients) {
      if (!socket.isAlive) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      socket.ping();
    }
  }, HEARTBEAT_INTERVAL);
  heartbeat.unref();

  return {
    close() {
      clearInterval(heartbeat);
      stopCleanup();
      server.off('upgrade', handleUpgrade);
      webSocketServer.close();
    },
    webSocketServer
  };
}

module.exports = { attachChatWebSocket };
