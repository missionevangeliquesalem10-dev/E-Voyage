import { prisma } from '../config/prisma.js';
import { env } from '../config/env.js';
import {
  queryGeniusPayRemoteStatus,
  settlePaymentIntent,
} from '../modules/wallet/wallet.service.js';

let intervalId: NodeJS.Timeout | null = null;
let isPolling = false;

async function pollPendingIntents() {
  if (!env.geniusPayApiKey || !env.geniusPayApiUrl || isPolling) return;
  isPolling = true;

  try {
    const pending = await prisma.paymentIntent.findMany({
      where: {
        status: { in: ['INITIATED', 'PENDING'] },
        method: { not: 'CASH_AGENCY' },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      take: 25,
    });

    for (const intent of pending) {
      const candidates = Array.from(
        new Set(
          [intent.externalReference, intent.reference]
            .map((v) => String(v || '').trim())
            .filter(Boolean)
        )
      );
      if (candidates.length === 0) continue;

      try {
        const result = await queryGeniusPayRemoteStatus(
          env.geniusPayApiUrl,
          env.geniusPayApiKey,
          candidates
        );

        if (result.outcome === 'CONFIRMED') {
          await settlePaymentIntent(intent.id, 'CONFIRMED', result.rawPayload);
        } else if (result.outcome === 'FAILED') {
          await settlePaymentIntent(intent.id, 'FAILED', result.rawPayload);
        }
      } catch (err) {
        console.error(`[POLLING GENIUSPAY] Erreur sur ${intent.reference}:`, err);
      }
    }
  } catch (err) {
    console.error('[POLLING GENIUSPAY] Erreur de lecture des paiements en attente:', err);
  } finally {
    isPolling = false;
  }
}

export function startGeniusPayPollingJob() {
  if (intervalId) return;
  console.log('[JOB] GeniusPay polling initialisé (intervalle 60s)');
  void pollPendingIntents();
  intervalId = setInterval(() => {
    void pollPendingIntents();
  }, 60_000);
}