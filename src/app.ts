import http from 'node:http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import jwt from 'jsonwebtoken';
import { Server as SocketServer } from 'socket.io';
import { apiRouter } from './routes/index.js';
import { errorMiddleware } from './middlewares/error.middleware.js';
import { setNotificationSocketEmitter } from './modules/notifications/notifications.service.js';
import { env } from './config/env.js';

export const app = express();
export const httpServer = http.createServer(app);

export const io = new SocketServer(httpServer, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

setNotificationSocketEmitter((room, event, payload) => {
  io.to(room).emit(event, payload);
});

const STAFF_ROLES = new Set([
  'SUPER_ADMIN',
  'COMMERCIAL_AGENT',
  'DOCUMENT_AGENT',
  'CIRCUIT_MANAGER',
  'SUPPORT',
]);

io.use((socket, next) => {
  const rawToken =
    (socket.handshake.auth?.token as string | undefined) ||
    socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');

  if (!rawToken) {
    return next(new Error('Authentification socket requise'));
  }

  try {
    const secret =
      (env as { jwtSecret?: string }).jwtSecret ||
      process.env.JWT_SECRET ||
      'dev-secret';
    const decoded = jwt.verify(rawToken, secret) as {
      id?: string;
      sub?: string;
      userId?: string;
      role?: string;
    };
    const userId = decoded.id || decoded.sub || decoded.userId;

    if (!userId) {
      return next(new Error('Token socket invalide'));
    }

    socket.data.userId = String(userId);
    socket.data.role = String(decoded.role || 'CLIENT').toUpperCase();
    return next();
  } catch {
    return next(new Error('Token socket expiré ou invalide'));
  }
});

io.on('connection', (socket) => {
  const userId = String(socket.data.userId);
  const role = String(socket.data.role || 'CLIENT').toUpperCase();

  socket.join(`user:${userId}`);

  if (STAFF_ROLES.has(role)) {
    socket.join('support:staff');
  }

  const joinUserRoom = (requestedUserId?: unknown) => {
    const targetId =
      typeof requestedUserId === 'string' && requestedUserId.trim()
        ? requestedUserId.trim()
        : userId;
    if (targetId === userId) {
      socket.join(`user:${userId}`);
    }
  };

  socket.on('user:join', joinUserRoom);
  socket.on('notifications:join', joinUserRoom);

  socket.on('support:join', (conversationId: unknown) => {
    if (typeof conversationId === 'string' && conversationId.trim()) {
      socket.join(`conversation:${conversationId.trim()}`);
    }
  });

  socket.on('support:leave', (conversationId: unknown) => {
    if (typeof conversationId === 'string' && conversationId.trim()) {
      socket.leave(`conversation:${conversationId.trim()}`);
    }
  });
});

app.use(
  express.json({
    verify: (req: express.Request & { rawBody?: Buffer }, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(cors());
app.use(helmet());

app.use('/api/v1', apiRouter);

app.use(errorMiddleware);