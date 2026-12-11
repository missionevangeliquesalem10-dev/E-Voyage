import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware.js';
import {
  getNotifications,
  patchMarkAllRead,
  patchMarkRead,
  postPushToken,
} from './notifications.controller.js';

export const notificationsRoutes = Router();

notificationsRoutes.get('/', requireAuth, getNotifications);
notificationsRoutes.get('/me', requireAuth, getNotifications);
notificationsRoutes.post('/push-token', requireAuth, postPushToken);
notificationsRoutes.patch('/:id/read', requireAuth, patchMarkRead);
notificationsRoutes.patch('/read-all', requireAuth, patchMarkAllRead);
notificationsRoutes.post('/mark-all-read', requireAuth, patchMarkAllRead);