import type { NextFunction, Request, Response } from 'express';
import type { PaymentMethodType } from '@prisma/client';
import type { AuthenticatedRequest } from '../../middlewares/auth.middleware.js';
import {
  deleteAllUserNotifications,
  deleteUserNotification,
} from '../notifications/notifications.service.js';
import {
  calculateDepositQuote,
  getWalletSummary,
  handleGeniusPayWebhook,
  initiateGeniusPayDeposit,
  verifyDepositStatus,
  verifyGeniusPaySignature,
} from './wallet.service.js';

const ALLOWED_METHODS: PaymentMethodType[] = [
  'WAVE',
  'ORANGE_MONEY',
  'MTN_MOMO',
  'MOOV_MONEY',
  'CARD',
  'CASH_AGENCY',
];

export async function getMyWallet(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const data = await getWalletSummary(req.user!.id);
    res.json({ success: true, data });
  } catch (err) {
    if (err instanceof Error && err.message.includes('introuvable')) {
      res.status(404).json({ success: false, message: err.message });
      return;
    }
    next(err);
  }
}

export async function postDepositQuote(req: Request, res: Response) {
  try {
    const { amount } = req.body as { amount?: number };
    const quote = calculateDepositQuote(Number(amount));
    res.json({ success: true, data: quote });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: err instanceof Error ? err.message : 'Montant invalide',
    });
  }
}

export async function postInitiateDeposit(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const { amount, idempotencyKey, method } = req.body as {
      amount?: number;
      idempotencyKey?: string;
      method?: string;
    };

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      res.status(400).json({
        success: false,
        message: 'Le montant du dépôt doit être un nombre supérieur à 0',
      });
      return;
    }

    const normalizedMethod =
      method && ALLOWED_METHODS.includes(method.toUpperCase() as PaymentMethodType)
        ? (method.toUpperCase() as PaymentMethodType)
        : 'WAVE';

    const data = await initiateGeniusPayDeposit(
      req.user!.id,
      numericAmount,
      idempotencyKey,
      normalizedMethod
    );
    res.status(201).json({ success: true, data });
  } catch (err) {
    if (err instanceof Error && err.message.includes('minimum')) {
      res.status(400).json({ success: false, message: err.message });
      return;
    }
    if (err instanceof Error && err.message.includes('introuvable')) {
      res.status(404).json({ success: false, message: err.message });
      return;
    }
    next(err);
  }
}

export async function postVerifyDeposit(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const intentId = String(req.params.intentId || '').trim();
    if (!intentId) {
      res.status(400).json({
        success: false,
        message: 'Identifiant de dépôt requis',
      });
      return;
    }

    const data = await verifyDepositStatus(req.user!.id, intentId);
    res.json({ success: true, data });
  } catch (err) {
    if (err instanceof Error && err.message.includes('introuvable')) {
      res.status(404).json({ success: false, message: err.message });
      return;
    }
    next(err);
  }
}

export async function postGeniusPayWebhook(
  req: Request & { rawBody?: Buffer },
  res: Response,
  next: NextFunction
) {
  try {
    const sig = req.headers['x-geniuspay-signature'] as string | undefined;
    if (!verifyGeniusPaySignature(req.rawBody, sig)) {
      res.status(401).json({ success: false, message: 'Signature webhook invalide' });
      return;
    }
    const result = await handleGeniusPayWebhook(req.body || {});
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
}

export async function deleteNotification(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const notificationId = String(
      req.params.notificationId || req.params.id || ''
    ).trim();
    if (!notificationId) {
      res.status(400).json({
        success: false,
        message: 'Identifiant de notification requis',
      });
      return;
    }

    const deletedCount = await deleteUserNotification(req.user!.id, notificationId);
    if (deletedCount === 0) {
      res.status(404).json({
        success: false,
        message: 'Notification introuvable',
      });
      return;
    }

    res.json({
      success: true,
      data: { deletedId: notificationId, deletedCount },
    });
  } catch (err) {
    next(err);
  }
}

export async function deleteAllNotifications(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const deletedCount = await deleteAllUserNotifications(req.user!.id);
    res.json({
      success: true,
      data: { deletedCount },
    });
  } catch (err) {
    next(err);
  }
}