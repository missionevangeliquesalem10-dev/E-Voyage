import crypto from 'node:crypto';
import type { PaymentMethodType } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { env } from '../../config/env.js';
import { notifyDepositConfirmed } from '../notifications/notifications.service.js';

export const MIN_DEPOSIT_XOF = 5000;
const AGGREGATOR_FEE_RATE = 0.025; // 2,5 % indicatif, transparent côté client

const SUCCESS_STATUSES = new Set([
  'SUCCEEDED',
  'SUCCESS',
  'PAID',
  'COMPLETED',
  'CONFIRMED',
  'SETTLED',
]);

const FAILED_STATUSES = new Set([
  'FAILED',
  'CANCELLED',
  'CANCELED',
  'EXPIRED',
  'DECLINED',
]);

function toNonEmptyString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  return str.length > 0 ? str : null;
}

function extractSandboxRefFromPayload(rawPayload: unknown): string | null {
  if (!rawPayload || typeof rawPayload !== 'object') return null;
  const p = rawPayload as Record<string, any>;
  const candidates = [
    p.data?.reference,
    p.reference,
    p.data?.sandbox_reference,
    p.sandbox_reference,
  ];
  for (const c of candidates) {
    const str = toNonEmptyString(c);
    if (str) return str;
  }
  const checkout = toNonEmptyString(p.data?.checkout_url ?? p.checkout_url);
  if (checkout) {
    const lastSeg = checkout.split('/').filter(Boolean).pop();
    if (lastSeg) return lastSeg;
  }
  return null;
}

export function extractGeniusPayRemoteStatus(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const p = payload as Record<string, any>;
  const raw =
    p.status ??
    p.state ??
    p.payment_status ??
    p.scenario_status ??
    p.data?.status ??
    p.data?.state ??
    p.data?.payment_status ??
    p.data?.payment?.status ??
    p.payment?.status ??
    '';
  return String(raw).trim().toUpperCase();
}

export async function queryGeniusPayRemoteStatus(
  baseUrl: string,
  apiKey: string,
  identifiers: string[]
): Promise<{
  outcome: 'CONFIRMED' | 'FAILED' | 'PENDING';
  remoteStatus: string;
  rawPayload: unknown;
}> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const uniqueIds = Array.from(
    new Set(identifiers.map((v) => String(v || '').trim()).filter(Boolean))
  );

  for (const idToCheck of uniqueIds) {
    const url = `${cleanBase}/payments/${encodeURIComponent(idToCheck)}`;
    try {
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      });

      const textBody = await res.text();
      let json: unknown = null;
      try {
        json = textBody ? JSON.parse(textBody) : null;
      } catch {
        json = { raw: textBody };
      }

      if (!res.ok) {
        console.warn(
          `[GENIUSPAY CHECK] ${url} -> HTTP ${res.status} (${textBody.slice(0, 200)})`
        );
        continue;
      }

      const remoteStatus = extractGeniusPayRemoteStatus(json);
      console.log(
        `[GENIUSPAY CHECK] ${url} -> statut distant: "${remoteStatus}"`
      );

      if (SUCCESS_STATUSES.has(remoteStatus)) {
        return { outcome: 'CONFIRMED', remoteStatus, rawPayload: json };
      }
      if (FAILED_STATUSES.has(remoteStatus)) {
        return { outcome: 'FAILED', remoteStatus, rawPayload: json };
      }
    } catch (err) {
      console.error(`[GENIUSPAY CHECK] Erreur réseau sur ${url}:`, err);
    }
  }

  return { outcome: 'PENDING', remoteStatus: '', rawPayload: null };
}

export function calculateDepositQuote(amountXof: number) {
  const amount = Math.round(amountXof);
  if (!Number.isFinite(amount) || amount < MIN_DEPOSIT_XOF) {
    throw new Error(
      `Le dépôt minimum est de ${MIN_DEPOSIT_XOF.toLocaleString('fr-FR')} FCFA`
    );
  }
  const aggregatorFee = Math.round(amount * AGGREGATOR_FEE_RATE);
  const netCredited = amount;
  const totalPayable = amount + aggregatorFee;

  return {
    currency: 'XOF',
    amount,
    aggregatorFee,
    netCredited,
    totalPayable,
  };
}

export async function getWalletSummary(userId: string) {
  const wallet = await prisma.travelWallet.findUnique({
    where: { userId },
    include: {
      ledgerEntries: {
        orderBy: { createdAt: 'desc' },
        take: 30,
      },
      paymentIntents: {
        orderBy: { createdAt: 'desc' },
        take: 15,
      },
    },
  });

  if (!wallet) {
    throw new Error('Portefeuille voyage introuvable');
  }

  const agg = await prisma.ledgerEntry.aggregate({
    where: { walletId: wallet.id },
    _sum: { amount: true },
  });

  const balance = agg._sum.amount ?? 0;

  return {
    id: wallet.id,
    currency: wallet.currency,
    firstDepositAt: wallet.firstDepositAt,
    balance,
    ledgerEntries: wallet.ledgerEntries,
    paymentIntents: wallet.paymentIntents,
  };
}

export async function initiateGeniusPayDeposit(
  userId: string,
  amountXof: number,
  idempotencyKey?: string,
  method: PaymentMethodType = 'WAVE'
) {
  const quote = calculateDepositQuote(amountXof);

  const wallet = await prisma.travelWallet.findUnique({ where: { userId } });
  if (!wallet) {
    throw new Error('Portefeuille voyage introuvable');
  }

  if (idempotencyKey) {
    const existing = await prisma.paymentIntent.findFirst({
      where: { walletId: wallet.id, reference: idempotencyKey },
    });
    if (existing) {
      return { intent: existing, quote, idempotentReplay: true };
    }
  }

  const reference =
    idempotencyKey ||
    `BHK-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  let checkoutUrl: string | null = null;
  let externalReference: string | null = null;
  let createPayload: Record<string, any> | null = null;

  if (env.geniusPayApiKey) {
    const baseUrl = String(env.geniusPayApiUrl || '').replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.geniusPayApiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        amount: quote.totalPayable,
        currency: 'XOF',
        reference,
        metadata: {
          userId,
          walletId: wallet.id,
          method,
          netCredited: quote.netCredited,
          aggregatorFee: quote.aggregatorFee,
        },
      }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.error(
        `[GENIUSPAY] HTTP ${res.status} lors de la création du paiement:`,
        errBody
      );
      throw new Error(
        `Erreur GeniusPay (${res.status}) lors de l'initiation du dépôt`
      );
    }

    const payload = (await res.json()) as Record<string, any>;
    createPayload = payload;
    console.log('[GENIUSPAY CREATE PAYMENT PAYLOAD]:', JSON.stringify(payload));

    const sandboxRef = extractSandboxRefFromPayload(payload);
    externalReference =
      sandboxRef ??
      toNonEmptyString(
        payload?.data?.uuid ??
          payload?.data?.payment_uuid ??
          payload?.uuid ??
          payload?.payment_uuid ??
          payload?.data?.id ??
          payload?.id
      );

    checkoutUrl = toNonEmptyString(
      payload?.data?.checkout_url ??
        payload?.data?.payment_url ??
        payload?.data?.url ??
        payload?.checkout_url ??
        payload?.payment_url ??
        payload?.url
    );
  }

  const intent = await prisma.paymentIntent.create({
    data: {
      walletId: wallet.id,
      method,
      reference,
      externalReference,
      grossAmount: quote.totalPayable,
      aggregatorFee: quote.aggregatorFee,
      netCreditedAmount: quote.netCredited,
      currency: 'XOF',
      status: 'INITIATED',
      checkoutUrl,
      ...(createPayload ? { rawWebhookPayload: createPayload as object } : {}),
    },
  });

  return { intent, quote, idempotentReplay: false };
}

export async function settlePaymentIntent(
  intentId: string,
  status: 'CONFIRMED' | 'FAILED',
  rawWebhookPayload?: unknown
) {
  let shouldNotify = false;

  const settled = await prisma.$transaction(async (tx) => {
    const intent = await tx.paymentIntent.findUnique({
      where: { id: intentId },
      include: { wallet: true },
    });
    if (!intent) {
      throw new Error('PaymentIntent introuvable');
    }

    if (intent.status === 'CONFIRMED' || intent.status === 'FAILED') {
      return intent;
    }

    const now = new Date();
    const updated = await tx.paymentIntent.update({
      where: { id: intent.id },
      data: {
        status,
        confirmedAt: status === 'CONFIRMED' ? now : null,
        rawWebhookPayload: rawWebhookPayload
          ? (rawWebhookPayload as object)
          : undefined,
      },
    });

    if (status === 'CONFIRMED') {
      if (!intent.wallet.firstDepositAt) {
        await tx.travelWallet.update({
          where: { id: intent.walletId },
          data: { firstDepositAt: now },
        });
      }

      const receiptNumber = `GP-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      await tx.ledgerEntry.create({
        data: {
          walletId: intent.walletId,
          paymentIntentId: intent.id,
          type: 'DEPOSIT_ONLINE',
          amount: intent.netCreditedAmount,
          receiptNumber,
          note: `Dépôt GeniusPay (${intent.reference})`,
          createdByUserId: intent.wallet.userId,
        },
      });

      shouldNotify = true;
    }

    return { ...updated, wallet: intent.wallet };
  });

  if (shouldNotify && 'wallet' in settled && settled.wallet) {
    await notifyDepositConfirmed({
      userId: settled.wallet.userId,
      amount: settled.netCreditedAmount,
      currency: settled.currency,
      method: settled.method,
      intentId: settled.id,
    }).catch((err) => {
      console.error('[NOTIFICATIONS] Échec notification dépôt confirmé:', err);
    });
  }

  return settled;
}

export async function verifyDepositStatus(userId: string, intentId: string) {
  const wallet = await prisma.travelWallet.findUnique({ where: { userId } });
  if (!wallet) {
    throw new Error('Portefeuille voyage introuvable');
  }

  const intent = await prisma.paymentIntent.findFirst({
    where: { id: intentId, walletId: wallet.id },
  });
  if (!intent) {
    throw new Error('PaymentIntent introuvable');
  }

  let currentIntent = intent;

  if (
    currentIntent.status !== 'CONFIRMED' &&
    currentIntent.status !== 'FAILED' &&
    env.geniusPayApiKey &&
    env.geniusPayApiUrl &&
    currentIntent.method !== 'CASH_AGENCY'
  ) {
    const sandboxRef = extractSandboxRefFromPayload(currentIntent.rawWebhookPayload);
    const candidates = [
      toNonEmptyString(currentIntent.externalReference),
      sandboxRef,
      toNonEmptyString(currentIntent.reference),
    ].filter((v): v is string => Boolean(v));

    const checkResult = await queryGeniusPayRemoteStatus(
      env.geniusPayApiUrl,
      env.geniusPayApiKey,
      candidates
    );

    if (checkResult.outcome === 'CONFIRMED') {
      currentIntent = await settlePaymentIntent(
        currentIntent.id,
        'CONFIRMED',
        checkResult.rawPayload
      );
    } else if (checkResult.outcome === 'FAILED') {
      currentIntent = await settlePaymentIntent(
        currentIntent.id,
        'FAILED',
        checkResult.rawPayload
      );
    }
  }

  const walletSummary = await getWalletSummary(userId);
  return {
    intent: currentIntent,
    wallet: walletSummary,
  };
}

export function verifyGeniusPaySignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined
): boolean {
  if (!env.geniusPayWebhookSecret) {
    return env.nodeEnv !== 'production';
  }
  if (!rawBody || !signatureHeader) return false;

  const expected = crypto
    .createHmac('sha256', env.geniusPayWebhookSecret)
    .update(rawBody)
    .digest('hex');

  const cleanSig = signatureHeader.replace(/^sha256=/i, '').trim();
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(cleanSig));
  } catch {
    return false;
  }
}

export async function handleGeniusPayWebhook(payload: {
  reference?: string;
  intentId?: string;
  externalReference?: string | number;
  providerIntentId?: string | number;
  status?: string;
  event?: string;
  data?: {
    id?: string | number;
    uuid?: string;
    reference?: string;
    status?: string;
  };
}) {
  const rawStatus =
    payload.status ?? payload.data?.status ?? payload.event ?? '';
  const normalizedStatus = String(rawStatus).trim().toUpperCase();

  const isSuccess =
    SUCCESS_STATUSES.has(normalizedStatus) ||
    normalizedStatus.includes('SUCCEEDED') ||
    normalizedStatus.includes('COMPLETED') ||
    normalizedStatus.includes('PAID') ||
    normalizedStatus.includes('CONFIRMED');

  const isFailed =
    FAILED_STATUSES.has(normalizedStatus) ||
    normalizedStatus.includes('FAILED') ||
    normalizedStatus.includes('CANCELLED') ||
    normalizedStatus.includes('EXPIRED');

  if (!isSuccess && !isFailed) {
    return { ignored: true, reason: 'Statut non final' };
  }

  const intentIdStr = toNonEmptyString(payload.intentId);
  const refStr = toNonEmptyString(payload.reference ?? payload.data?.reference);
  const extRef = toNonEmptyString(
    payload.externalReference ??
      payload.providerIntentId ??
      payload.data?.uuid ??
      payload.data?.id
  );

  const intent = await prisma.paymentIntent.findFirst({
    where: {
      OR: [
        ...(intentIdStr ? [{ id: intentIdStr }] : []),
        ...(refStr ? [{ reference: refStr }] : []),
        ...(extRef ? [{ externalReference: extRef }] : []),
      ],
    },
  });

  if (!intent) {
    return { ignored: true, reason: 'PaymentIntent introuvable' };
  }

  const settled = await settlePaymentIntent(
    intent.id,
    isSuccess ? 'CONFIRMED' : 'FAILED',
    payload
  );
  return { ignored: false, intent: settled };
}