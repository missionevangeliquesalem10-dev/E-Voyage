import type { NextFunction, Response } from 'express';
import type { AuthenticatedRequest } from '../../middlewares/auth.middleware.js';
import {
  listUserNotifications,
  markAllNotificationsAsRead,
  markNotificationAsRead,
  registerUserPushToken,
} from './notifications.service.js';

export async function getNotifications(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const data = await listUserNotifications(req.user!.id);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function postPushToken(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const body = req.body as { token?: string; pushToken?: string };
    const token = String(body.token ?? body.pushToken ?? '').trim();
    if (!token) {
      res.status(400).json({
        success: false,
        message: 'Token push requis',
      });
      return;
    }

    await registerUserPushToken(req.user!.id, token);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function patchMarkRead(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({
        success: false,
        message: 'Identifiant de notification requis',
      });
      return;
    }

    await markNotificationAsRead(req.user!.id, id);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

export async function patchMarkAllRead(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    await markAllNotificationsAsRead(req.user!.id);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}