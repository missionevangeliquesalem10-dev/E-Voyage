import { NotificationType, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';

export interface CreateAndDispatchNotificationInput {
  userId: string;
  type?: NotificationType;
  title: string;
  body: string;
  targetScreen?: 'WALLET' | 'CASES' | 'EXPLORE' | 'SUPPORT';
  metadata?: Record<string, unknown>;
}

type SocketEmitter = (room: string, event: string, payload: unknown) => void;
let externalSocketEmit: SocketEmitter | null = null;

export function setNotificationSocketEmitter(emitter: SocketEmitter): void {
  externalSocketEmit = emitter;
}

export async function registerUserPushToken(
  userId: string,
  pushToken: string
): Promise<void> {
  const cleaned = String(pushToken || '').trim();
  if (!cleaned) return;

  await prisma.user.update({
    where: { id: userId },
    data: { expoPushToken: cleaned },
  });
}

export async function listUserNotifications(userId: string) {
  const items = await prisma.notification.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  const unreadCount = items.filter((n) => !n.readAt).length;
  return { notifications: items, unreadCount };
}

export async function markNotificationAsRead(
  userId: string,
  notificationId: string
): Promise<void> {
  await prisma.notification.updateMany({
    where: { id: notificationId, userId, readAt: null },
    data: { readAt: new Date() },
  });
}

export async function markAllNotificationsAsRead(userId: string): Promise<void> {
  await prisma.notification.updateMany({
    where: { userId, readAt: null },
    data: { readAt: new Date() },
  });
}

export async function deleteUserNotification(
  userId: string,
  notificationId: string
): Promise<number> {
  const result = await prisma.notification.deleteMany({
    where: { id: notificationId, userId },
  });
  return result.count;
}

export async function deleteAllUserNotifications(userId: string): Promise<number> {
  const result = await prisma.notification.deleteMany({
    where: { userId },
  });
  return result.count;
}

async function sendExpoPushIfConfigured(
  expoPushToken: string | null | undefined,
  payload: {
    title: string;
    body: string;
    data: Record<string, unknown>;
  }
): Promise<void> {
  const token = String(expoPushToken || '').trim();
  if (!token) return;

  const endpoint =
    process.env.EXPO_PUSH_ENDPOINT || 'https://exp.host/--/api/v2/push/send';
  const accessToken = process.env.EXPO_ACCESS_TOKEN;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  try {
    await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        to: token,
        sound: 'default',
        title: payload.title,
        body: payload.body,
        data: payload.data,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    console.error('[EXPO PUSH] Erreur envoi notification push:', err);
  }
}

export async function createAndDispatchNotification(
  input: CreateAndDispatchNotificationInput
) {
  const type = input.type ?? NotificationType.SYSTEM;

  const [created, user] = await Promise.all([
    prisma.notification.create({
      data: {
        userId: input.userId,
        type,
        title: input.title,
        body: input.body,
        targetScreen: input.targetScreen ?? null,
        metadata: input.metadata
          ? (input.metadata as Prisma.InputJsonValue)
          : undefined,
      },
    }),
    prisma.user.findUnique({
      where: { id: input.userId },
      select: { expoPushToken: true },
    }),
  ]);

  if (externalSocketEmit) {
    externalSocketEmit(`user:${input.userId}`, 'notification:new', {
      notification: created,
    });
    if (type === NotificationType.WALLET_DEPOSIT) {
      externalSocketEmit(`user:${input.userId}`, 'wallet:deposit', {
        id: created.id,
        title: created.title,
        body: created.body,
        createdAt: created.createdAt,
        ...(input.metadata || {}),
      });
    }
  }

  await sendExpoPushIfConfigured(user?.expoPushToken, {
    title: created.title,
    body: created.body,
    data: {
      notificationId: created.id,
      type: created.type,
      targetScreen: created.targetScreen,
      ...(input.metadata || {}),
    },
  });

  return created;
}

export async function notifyDepositConfirmed(params: {
  userId: string;
  amount: number;
  currency?: string;
  method?: string;
  intentId?: string;
}) {
  const formattedAmount = `${Math.round(params.amount).toLocaleString('fr-FR')} ${params.currency || 'XOF'}`;
  return createAndDispatchNotification({
    userId: params.userId,
    type: NotificationType.WALLET_DEPOSIT,
    title: 'Dépôt confirmé',
    body: `Votre dépôt de ${formattedAmount} a été crédité sur votre portefeuille.`,
    targetScreen: 'WALLET',
    metadata: {
      amount: params.amount,
      currency: params.currency || 'XOF',
      method: params.method,
      intentId: params.intentId,
    },
  });
}