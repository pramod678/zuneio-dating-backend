import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { env } from '../config/env.js';
import { logger } from '../common/logger.js';
import { redis } from '../common/redis.js';
import { metrics } from '../common/metrics.js';
import { restrictionOf, verifyMemberToken } from '../middleware/auth.js';

/**
 * Realtime gateway (FR-MSG-03, SRS §9). The server only pushes events; every write goes
 * through the REST API, so validation, limits and idempotency live in one place.
 *
 *   message:new        { conversationId, message }      ack expected: marks the message delivered
 *   message:delivered  { conversationId, messageIds, deliveredAt }
 *   message:read       { conversationId, upToMessageId, readAt }
 *   conversation:closed { conversationId }
 *   conversation:typing { conversationId, userId }   shown for a few seconds
 *   date:updated       { conversationId, messageId, date }   a "Plan a date" card was answered or called off
 *   call:incoming / call:ringing / call:accepted / call:answered_elsewhere / call:ended / call:signal
 *                      see modules/calls/calls.service.js
 *   voice:state / voice:signal   see modules/groups/voice.service.js
 *
 * Rooms: user:<id> (every device of a member) and session:<id> (one device), so logout and
 * remote sign-out can drop exactly the affected connections on every API instance.
 */
let io = null;
let adapterClients = [];

export function attachRealtime(httpServer) {
  const pub = redis.duplicate();
  const sub = redis.duplicate();
  adapterClients = [pub, sub];

  io = new Server(httpServer, {
    path: '/realtime',
    serveClient: false,
    cors: { origin: env.CORS_ORIGINS.split(',').map((o) => o.trim()), credentials: true },
    // Clients send nothing but acknowledgements.
    maxHttpBufferSize: 8 * 1024,
  });
  // Redis pub/sub is shared by every database index, so the channel is namespaced per environment.
  io.adapter(createAdapter(pub, sub, { key: `zuneio:${env.NODE_ENV}:realtime` }));

  io.use(async (socket, next) => {
    try {
      const { claims, session, user } = await verifyMemberToken(socket.handshake.auth?.token);
      if (restrictionOf(user) === 'banned' || restrictionOf(user) === 'suspended') throw new Error('ACCOUNT_SUSPENDED');
      socket.data.userId = user.user_id.toString();
      socket.data.sessionId = session.session_id.toString();
      // Access tokens are short-lived; the app reconnects with a fresh token after this.
      socket.data.expiry = setTimeout(() => socket.disconnect(true), Math.max(claims.exp * 1000 - Date.now(), 0));
      next();
    } catch (err) {
      next(new Error(err.code ?? err.message ?? 'AUTH_UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    socket.join([`user:${socket.data.userId}`, `session:${socket.data.sessionId}`]);
    metrics.realtimeConnections.inc();
    socket.on('disconnect', () => {
      clearTimeout(socket.data.expiry);
      metrics.realtimeConnections.dec();
    });
  });

  logger.info('realtime gateway attached at /realtime');
  return io;
}

/** Fire-and-forget event to every device of a member. No-op outside the API process. */
export function emitToUser(userId, event, payload) {
  io?.to(`user:${userId}`).emit(event, payload);
}

/**
 * Sends an event that recipient devices acknowledge; resolves with the number of devices
 * that acknowledged within the timeout (0 when the member is offline).
 */
export function deliverToUser(userId, event, payload, timeoutMs = 2000) {
  if (!io) return Promise.resolve(0);
  return new Promise((resolve) => {
    io.to(`user:${userId}`)
      .timeout(timeoutMs)
      .emit(event, payload, (err, responses) => resolve(responses?.length ?? 0));
  });
}

/** Event to one signed-in device (call signalling goes only to the device on the call). */
export function emitToSession(sessionId, event, payload) {
  io?.to(`session:${sessionId}`).emit(event, payload);
}

/** Event to every device of a member except one (e.g. "answered on another device"). */
export function emitToUserExcept(userId, sessionId, event, payload) {
  io?.to(`user:${userId}`).except(`session:${sessionId}`).emit(event, payload);
}

export function disconnectSession(sessionId) {
  io?.in(`session:${sessionId}`).disconnectSockets(true);
}

export function disconnectUser(userId) {
  io?.in(`user:${userId}`).disconnectSockets(true);
}

/**
 * Graceful shutdown: drops realtime clients (they reconnect to another instance) and closes the
 * adapter's Redis clients. The HTTP server is closed by its owner, unlike io.close().
 */
export async function closeRealtime() {
  if (!io) return;
  io.disconnectSockets(true);
  io.engine.close();
  for (const c of adapterClients) c.disconnect();
  adapterClients = [];
  io = null;
}
