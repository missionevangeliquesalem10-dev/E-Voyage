import { Router } from 'express';
import { authRoutes } from '../modules/auth/auth.routes.js';
import { walletRoutes } from '../modules/wallet/wallet.routes.js';
import { circuitsRoutes } from '../modules/circuits/circuits.routes.js';
import { casesRoutes } from '../modules/cases/cases.routes.js';
import { adminRoutes } from '../modules/admin/admin.routes.js';
import { getActiveMobileAds } from '../modules/admin/admin.controller.js';
import { supportRoutes } from '../modules/support/support.routes.js';
import { uploadsRoutes } from '../modules/uploads/uploads.routes.js';
import { notificationsRoutes } from '../modules/notifications/notifications.routes.js';
import { setNotificationSocketEmitter } from '../modules/notifications/notifications.service.js';
import { io } from '../app.js';

export const apiRouter = Router();

setNotificationSocketEmitter((room, event, payload) => {
  io.to(room).emit(event, payload);
});

apiRouter.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'bolou-hk-api',
    realtime: {
      engine: 'socket.io',
      connectedClients: io.engine.clientsCount,
    },
  });
});

// Route publique / application mobile pour récupérer les publicités actives (bannières & pop-ups)
apiRouter.get('/ads/active', getActiveMobileAds);

apiRouter.use('/auth', authRoutes);
apiRouter.use('/wallet', walletRoutes);
apiRouter.use('/wallets', walletRoutes);
apiRouter.use('/circuits', circuitsRoutes);
apiRouter.use('/cases', casesRoutes);
apiRouter.use('/admin', adminRoutes);
apiRouter.use('/support', supportRoutes);
apiRouter.use('/uploads', uploadsRoutes);
apiRouter.use('/notifications', notificationsRoutes);