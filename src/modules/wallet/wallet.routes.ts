import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware.js';
import {
  deleteAllNotifications,
  deleteNotification,
  getMyWallet,
  postDepositQuote,
  postGeniusPayWebhook,
  postInitiateDeposit,
  postVerifyDeposit,
} from './wallet.controller.js';

export const walletRoutes = Router();

// Webhook public (vérifié par signature)
walletRoutes.post('/webhooks/geniuspay', postGeniusPayWebhook);

// Routes protégées utilisateur
walletRoutes.post('/quote', requireAuth, postDepositQuote);
walletRoutes.get('/me', requireAuth, getMyWallet);
walletRoutes.post('/deposits', requireAuth, postInitiateDeposit);
walletRoutes.post('/deposits/:intentId/verify', requireAuth, postVerifyDeposit);

// Routes notifications utilisateur
walletRoutes.delete('/notifications', requireAuth, deleteAllNotifications);
walletRoutes.delete('/notifications/:notificationId', requireAuth, deleteNotification);