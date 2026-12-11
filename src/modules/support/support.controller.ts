import crypto from 'node:crypto';
import type { NextFunction, Response } from 'express';
import { io } from '../../app.js';
import { prisma } from '../../config/prisma.js';
import type { AuthenticatedRequest } from '../../middlewares/auth.middleware.js';

export type SupportMode =
  | 'AI_ACTIVE'
  | 'ESCALATED_TO_HUMAN'
  | 'HUMAN_ACTIVE'
  | 'RESOLVED';

export type SupportSenderRole = 'CLIENT' | 'AI' | 'HUMAN_AGENT';

export type SupportFeedbackChoice = 'LIKE' | 'DISLIKE';

export interface SupportFeedback {
  choice: SupportFeedbackChoice;
  stars?: number | null;
  submittedAt: string;
}

export interface SupportMsg {
  id: string;
  conversationId: string;
  senderRole: SupportSenderRole;
  senderUserId?: string | null;
  content: string;
  escalated?: boolean;
  escalationReason?: string | null;
  isFeedbackPrompt?: boolean;
  createdAt: string;
}

export interface SupportConv {
  id: string;
  userId: string;
  subject: string;
  mode: SupportMode;
  assignedAgentId?: string | null;
  escalationReason?: string | null;
  feedbackPromptSentAt?: string | null;
  feedback?: SupportFeedback | null;
  lastResetAt?: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
  user?: {
    id: string;
    email: string;
    phone?: string | null;
    role: string;
    profile?: {
      firstName?: string | null;
      lastName?: string | null;
      clientType?: string | null;
    } | null;
  } | null;
  messages: SupportMsg[];
}

const STAFF_ROLES: ReadonlySet<string> = new Set([
  'SUPER_ADMIN',
  'COMMERCIAL_AGENT',
  'DOCUMENT_AGENT',
  'CIRCUIT_MANAGER',
  'SUPPORT',
]);

const INACTIVITY_FEEDBACK_MS = 25 * 60 * 1000; // 25 minutes
const INACTIVITY_RESET_MS = 2 * 60 * 60 * 1000; // 2 heures

// Stockage de repli en mémoire si SupportConversation / SupportMessage ne sont pas migrés
const memoryConversations = new Map<string, SupportConv>();

function normalizeRole(role?: string | null): string {
  return String(role || '').trim().toUpperCase();
}

function isStaffRole(role?: string | null): boolean {
  return STAFF_ROLES.has(normalizeRole(role));
}

function toIsoString(val: string | Date | undefined): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function getLastActivityTimestamp(conv: SupportConv): number {
  const candidates: number[] = [];
  if (conv.messages && conv.messages.length > 0) {
    for (const m of conv.messages) {
      const ts = new Date(toIsoString(m.createdAt)).getTime();
      if (!Number.isNaN(ts)) candidates.push(ts);
    }
  }
  const updatedTs = new Date(toIsoString(conv.updatedAt)).getTime();
  if (!Number.isNaN(updatedTs)) candidates.push(updatedTs);

  if (candidates.length === 0) return Date.now();
  return Math.max(...candidates);
}

function getSupportDelegate() {
  const p = prisma as unknown as {
    supportConversation?: {
      findMany: (args?: unknown) => Promise<SupportConv[]>;
      findUnique: (args: unknown) => Promise<SupportConv | null>;
      create: (args: unknown) => Promise<SupportConv>;
      update: (args: unknown) => Promise<SupportConv>;
    };
    supportMessage?: {
      create: (args: unknown) => Promise<SupportMsg>;
      deleteMany: (args: unknown) => Promise<unknown>;
    };
  };
  return {
    conv: p.supportConversation,
    msg: p.supportMessage,
  };
}

function emitRealtimeConversationCreated(conversation: SupportConv) {
  io.to(`user:${conversation.userId}`).emit(
    'support:conversation_created',
    conversation
  );
  io.to(`conversation:${conversation.id}`).emit(
    'support:conversation_updated',
    conversation
  );
  io.to('support:staff').emit('support:conversation_created', conversation);
  io.to('support:staff').emit('support:conversation_updated', conversation);
}

function emitRealtimeMessage(payload: {
  conversation: SupportConv;
  mode: SupportMode;
  clientMessage?: SupportMsg | null;
  assistantMessage?: SupportMsg | null;
  humanMessage?: SupportMsg | null;
}) {
  const {
    conversation,
    mode,
    clientMessage = null,
    assistantMessage = null,
    humanMessage = null,
  } = payload;

  const eventPayload = {
    conversationId: conversation.id,
    mode,
    clientMessage,
    assistantMessage,
    humanMessage,
    conversation,
  };

  io.to(`user:${conversation.userId}`).emit('support:message', eventPayload);
  io.to(`conversation:${conversation.id}`).emit('support:message', eventPayload);
  io.to(`conversation:${conversation.id}`).emit(
    'support:conversation_updated',
    conversation
  );

  io.to('support:staff').emit('support:message', eventPayload);
  io.to('support:staff').emit('support:conversation_updated', conversation);
}

function emitRealtimeReset(conversation: SupportConv) {
  const resetPayload = {
    conversationId: conversation.id,
    resetAt: conversation.lastResetAt || new Date().toISOString(),
    conversation,
  };
  io.to(`user:${conversation.userId}`).emit(
    'support:conversation_reset',
    resetPayload
  );
  io.to(`conversation:${conversation.id}`).emit(
    'support:conversation_reset',
    resetPayload
  );
  io.to(`conversation:${conversation.id}`).emit(
    'support:conversation_updated',
    conversation
  );
  io.to('support:staff').emit('support:conversation_reset', resetPayload);
  io.to('support:staff').emit('support:conversation_updated', conversation);
}

/**
 * Applique les règles d'inactivité (25 min : relance IA + vote/étoiles/like ; 2h : effacement/réinitialisation).
 */
async function enforceInactivityRulesOnConversation(
  conversation: SupportConv,
  nowMs = Date.now()
): Promise<SupportConv> {
  if (!conversation.messages || conversation.messages.length === 0) {
    return conversation;
  }

  const lastActivityMs = getLastActivityTimestamp(conversation);
  const idleMs = nowMs - lastActivityMs;
  const { conv, msg } = getSupportDelegate();

  // 1) Après 2 heures sans échange : effacement automatique et réinitialisation de la conversation
  if (idleMs >= INACTIVITY_RESET_MS) {
    const resetIso = new Date(nowMs).toISOString();
    const resetConv: SupportConv = {
      ...conversation,
      mode: 'AI_ACTIVE',
      assignedAgentId: null,
      escalationReason: null,
      feedbackPromptSentAt: null,
      feedback: null,
      lastResetAt: resetIso,
      updatedAt: resetIso,
      messages: [],
    };

    if (conv) {
      if (msg) {
        await msg.deleteMany({ where: { conversationId: conversation.id } });
      }
      await conv.update({
        where: { id: conversation.id },
        data: {
          mode: 'AI_ACTIVE',
          assignedAgentId: null,
          escalationReason: null,
          updatedAt: new Date(resetIso),
        },
      });
    } else {
      memoryConversations.set(conversation.id, resetConv);
    }

    emitRealtimeReset(resetConv);
    return resetConv;
  }

  // 2) Après 25 minutes sans message entrant ou sortant : l'IA prend la parole pour demander un vote / étoiles / like
  const alreadyPromptedAfterLastActivity =
    conversation.feedbackPromptSentAt &&
    new Date(conversation.feedbackPromptSentAt).getTime() >= lastActivityMs;

  if (idleMs >= INACTIVITY_FEEDBACK_MS && !alreadyPromptedAfterLastActivity) {
    const promptIso = new Date(nowMs).toISOString();
    const aiPromptMsg: SupportMsg = {
      id: crypto.randomUUID(),
      conversationId: conversation.id,
      senderRole: 'AI',
      content:
        'Cela fait 25 minutes sans nouveau message. Avez-vous été bien assisté ? Laissez un vote (J’aime / Like ou note en étoiles de 1 à 5) pour indiquer si votre assistance a bien été prise en charge.',
      isFeedbackPrompt: true,
      createdAt: promptIso,
    };

    const updatedConv: SupportConv = {
      ...conversation,
      feedbackPromptSentAt: promptIso,
      updatedAt: promptIso,
      messages: [...conversation.messages, aiPromptMsg],
    };

    if (conv) {
      if (msg) {
        await msg.create({
          data: {
            id: aiPromptMsg.id,
            conversationId: aiPromptMsg.conversationId,
            senderRole: aiPromptMsg.senderRole,
            senderUserId: null,
            content: aiPromptMsg.content,
            escalated: false,
            escalationReason: null,
            createdAt: new Date(aiPromptMsg.createdAt),
          },
        });
      }
      await conv.update({
        where: { id: conversation.id },
        data: { updatedAt: new Date(promptIso) },
      });
    } else {
      memoryConversations.set(conversation.id, updatedConv);
    }

    emitRealtimeMessage({
      conversation: updatedConv,
      mode: updatedConv.mode,
      assistantMessage: aiPromptMsg,
    });

    return updatedConv;
  }

  return conversation;
}

/**
 * À appeler périodiquement (ex. toutes les 30s) pour déclencher la relance 25 min et la réinitialisation 2h
 * même lorsque l'utilisateur ne rafraîchit pas l'écran.
 */
export async function runSupportLifecycleMaintenance(): Promise<void> {
  const nowMs = Date.now();
  const { conv } = getSupportDelegate();

  const allConvs = conv
    ? await conv.findMany({
        include: { messages: { orderBy: { createdAt: 'asc' } } },
      })
    : Array.from(memoryConversations.values());

  for (const item of allConvs) {
    try {
      await enforceInactivityRulesOnConversation(item, nowMs);
    } catch (err) {
      console.error('[SUPPORT LIFECYCLE] Erreur maintenance conversation:', err);
    }
  }
}

/**
 * Détecte si la demande exige un passage à un conseiller humain BOLOU-HK.
 */
function detectHumanEscalation(text: string): {
  shouldEscalate: boolean;
  reason: string | null;
} {
  const lower = text.toLowerCase();

  const humanKeywords = [
    'humain',
    'agent',
    'conseiller',
    'responsable',
    'manager',
    'parler a quelqu',
    'parler à quelqu',
    'personne reelle',
    'personne réelle',
    'relais humain',
    'prendre le relais',
  ];

  const complexKeywords = [
    'litige',
    'arnaque',
    'plainte',
    'remboursement',
    'retrait bloque',
    'retrait bloqué',
    'paiement echoue',
    'paiement échoué',
    'geniuspay',
    'erreur debit',
    'erreur débit',
    'resiliation',
    'résiliation',
    'annulation dossier',
    'visa refuse',
    'visa refusé',
    'urgence',
    'mon dossier',
    'mon solde',
  ];

  if (humanKeywords.some((k) => lower.includes(k))) {
    return {
      shouldEscalate: true,
      reason: 'Demande explicite de transfert vers un conseiller humain BOLOU-HK',
    };
  }

  if (complexKeywords.some((k) => lower.includes(k))) {
    return {
      shouldEscalate: true,
      reason:
        'Sujet sensible, financier ou dossier personnel nécessitant un conseiller humain',
    };
  }

  return { shouldEscalate: false, reason: null };
}

/**
 * Base de connaissances pré-définie (LLM local BOLOU-HK)
 */
const LOCAL_KNOWLEDGE_BASE: Array<{
  intent: string;
  keywords: string[];
  response: string;
}> = [
  {
    intent: 'OPENING_HOURS',
    keywords: [
      'horaire',
      'horaires',
      'ouvert',
      'ouverte',
      'ouverture',
      'ferme',
      'fermeture',
      'heure',
      'heures',
      'lundi',
      'vendredi',
      'samedi',
      'dimanche',
      'jour',
      'jours',
      'agence',
    ],
    response:
      'L’agence BOLOU-HK Sarl est ouverte 6j/7 : du lundi au vendredi de 08h30 à 17h30, et le samedi de 08h30 à 14h00 (fermée le dimanche). Si vous souhaitez planifier un passage ou parler à un conseiller, dites simplement « conseiller humain ».',
  },
  {
    intent: 'LOCAL_CIRCUIT_ID_DOCUMENTS',
    keywords: [
      'piece',
      'pièce',
      'identite',
      'identité',
      'cni',
      'passeport',
      'document',
      'documents',
      'papier',
      'papiers',
      'avion',
      'vol',
      'san pedro',
      'san-pedro',
      'abidjan',
      'local',
      'interieur',
      'intérieur',
    ],
    response:
      'Pour participer à nos circuits touristiques locaux (par exemple un trajet Abidjan → San-Pédro en avion), chaque participant doit obligatoirement être muni d’une pièce d’identité valide (CNI, passeport ou attestation d’identité en cours de validité). Souhaitez-vous qu’un conseiller humain vérifie votre réservation ?',
  },
  {
    intent: 'WALLET_DEPOSIT',
    keywords: [
      'depot',
      'dépôt',
      'recharger',
      'recharge',
      '5000',
      '5 000',
      'portefeuille',
      'wallet',
      'minimum',
      'wave',
      'orange money',
      'mtn',
      'moov',
    ],
    response:
      'Sur le portefeuille BOLOU-HK, le dépôt minimum est de 5 000 FCFA. Vous pouvez consulter votre solde, initier un dépôt (Wave, Orange Money, MTN MoMo, Moov Money, Carte ou Agence) et suivre vos opérations depuis l’onglet Portefeuille. Si un paiement rencontre un souci, je peux transférer votre échange à un conseiller humain.',
  },
  {
    intent: 'CASE_OPENING_AND_6_MONTHS',
    keywords: [
      'dossier',
      '30000',
      '30 000',
      '40000',
      '40 000',
      '6 mois',
      'six mois',
      '180 jours',
      'retrait',
      'resilier',
      'résilier',
      'arret',
      'arrêt',
    ],
    response:
      'Voici nos règles officielles de dossier chez BOLOU-HK Sarl : l’ouverture de dossier entraîne des frais de 30 000 FCFA non remboursables. En cas de résiliation, retrait ou arrêt après 6 mois (180 jours), une retenue fixe de 40 000 FCFA s’applique. Pour étudier un dossier précis, demandez à parler à un conseiller humain.',
  },
  {
    intent: 'CIRCUITS_VS_TRAVEL',
    keywords: [
      'circuit',
      'touristique',
      'tourisme',
      'voyage',
      'couple',
      'individuel',
      'guide',
      'balade',
      'repas',
      'tout compris',
      'offre',
      'destination',
    ],
    response:
      'Chez BOLOU-HK, un Circuit Touristique est une formule tout compris (aller-retour, repas, balades et guide touristique) disponible en forfait individuel ou couple — pensez à vous munir d’une pièce d’identité valide pour les circuits locaux (ex. Abidjan → San-Pédro en avion). Un Voyage simple correspond quant à lui à un déplacement hors circuit organisé. Souhaitez-vous qu’un conseiller humain vous accompagne ?',
  },
  {
    intent: 'BOOKING_PROCESS',
    keywords: [
      'reserver',
      'réserver',
      'reservation',
      'réservation',
      'comment ca marche',
      'comment ça marche',
      'etape',
      'étape',
      'inscription',
    ],
    response:
      'Pour réserver avec BOLOU-HK : connectez-vous à votre compte, alimentez votre portefeuille (minimum 5 000 FCFA), choisissez votre circuit touristique ou voyage et validez votre demande (munissez-vous d’une pièce d’identité valide pour les circuits locaux comme Abidjan → San-Pédro en avion). Un conseiller humain peut prendre le relais si besoin.',
  },
  {
    intent: 'GREETING_HELP',
    keywords: [
      'bonjour',
      'salut',
      'bonsoir',
      'hello',
      'coucou',
      'aide',
      'infos',
      'information',
    ],
    response:
      'Bonjour et bienvenue chez BOLOU-HK Sarl (ouverts 6j/7 : lundi au vendredi 08h30–17h30, samedi 08h30–14h00) ! Je peux vous renseigner sur le dépôt minimum (5 000 FCFA), les frais de dossier (30 000 FCFA non remboursables ; retenue de 40 000 FCFA après 6 mois en cas de résiliation/retrait), ainsi que nos Circuits Touristiques (pièce d’identité requise, ex. Abidjan → San-Pédro en avion) et Voyages. Vous pouvez aussi demander un conseiller humain à tout moment.',
  },
];

function scoreLocalKnowledge(userMessage: string): string {
  const lower = userMessage.toLowerCase();

  let bestScore = 0;
  let bestResponse: string | null = null;

  for (const entry of LOCAL_KNOWLEDGE_BASE) {
    let score = 0;
    for (const kw of entry.keywords) {
      if (lower.includes(kw)) {
        score += kw.includes(' ') ? 3 : 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestResponse = entry.response;
    }
  }

  if (bestResponse && bestScore > 0) {
    return bestResponse;
  }

  return 'J’ai bien pris note de votre message. L’agence BOLOU-HK Sarl est ouverte 6j/7 (lundi au vendredi de 08h30 à 17h30 et samedi de 08h30 à 14h00). Je peux vous renseigner sur le portefeuille (dépôt minimum 5 000 FCFA), les dossiers (30 000 FCFA d’ouverture non remboursables ; retenue de 40 000 FCFA après 6 mois en cas de résiliation/retrait) et nos Circuits Touristiques locaux (pièce d’identité requise, ex. Abidjan → San-Pédro en avion). Pour un suivi personnalisé, dites simplement « conseiller humain ».';
}

/**
 * Génère la réponse de l'assistant local pré-défini et détermine l'escalade humaine.
 */
async function generateAssistantReply(params: {
  userMessage: string;
  history: SupportMsg[];
  forceHumanRequest?: boolean;
}): Promise<{
  replyText: string;
  escalateToHuman: boolean;
  escalationReason: string | null;
}> {
  const { userMessage, history, forceHumanRequest } = params;

  const heuristic = forceHumanRequest
    ? {
        shouldEscalate: true,
        reason: 'Relais humain explicitement demandé par le client',
      }
    : detectHumanEscalation(userMessage);

  if (heuristic.shouldEscalate) {
    const previousTurnsCount = history.length;
    const contextNote =
      previousTurnsCount > 1
        ? ' (avec l’historique récent de votre échange)'
        : '';

    return {
      replyText: `Je transmets immédiatement votre conversation${contextNote} à un conseiller humain de BOLOU-HK Sarl. Un membre de l’équipe va prendre le relais ici même pour traiter votre demande (nos horaires : lundi à vendredi 08h30–17h30, samedi 08h30–14h00).`,
      escalateToHuman: true,
      escalationReason: heuristic.reason,
    };
  }

  const replyText = scoreLocalKnowledge(userMessage);

  return {
    replyText,
    escalateToHuman: false,
    escalationReason: null,
  };
}

/**
 * CLIENT : Liste ses conversations de support.
 */
export async function listMyConversations(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const userId = req.user!.id;
    const nowMs = Date.now();
    const { conv } = getSupportDelegate();

    if (conv) {
      const list = await conv.findMany({
        where: { userId },
        orderBy: { updatedAt: 'desc' },
        include: { messages: { orderBy: { createdAt: 'asc' } } },
      });
      const processed = await Promise.all(
        list.map((c) => enforceInactivityRulesOnConversation(c, nowMs))
      );
      res.json({ success: true, data: processed });
      return;
    }

    const list = Array.from(memoryConversations.values())
      .filter((c) => c.userId === userId)
      .sort((a, b) =>
        toIsoString(b.updatedAt).localeCompare(toIsoString(a.updatedAt))
      );
    const processed = await Promise.all(
      list.map((c) => enforceInactivityRulesOnConversation(c, nowMs))
    );
    res.json({ success: true, data: processed });
  } catch (err) {
    next(err);
  }
}

/**
 * CLIENT : Crée une conversation et obtient une première réponse de l'assistant local
 * (ou escalade immédiate vers un conseiller humain) en temps réel.
 */
export async function createConversation(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    const { subject, message, requestHuman } = req.body as {
      subject?: string;
      message?: string;
      requestHuman?: boolean;
    };

    const initialText = String(
      message || subject || 'Bonjour, j’ai besoin d’aide.'
    ).trim();
    const convId = crypto.randomUUID();
    const now = new Date().toISOString();

    const userRecord = await prisma.user.findUnique({
      where: { id: actor.id },
      select: {
        id: true,
        email: true,
        phone: true,
        role: true,
        profile: {
          select: { firstName: true, lastName: true, clientType: true },
        },
      },
    });

    const clientMsg: SupportMsg = {
      id: crypto.randomUUID(),
      conversationId: convId,
      senderRole: 'CLIENT',
      senderUserId: actor.id,
      content: initialText,
      createdAt: now,
    };

    const aiResult = await generateAssistantReply({
      userMessage: initialText,
      history: [clientMsg],
      forceHumanRequest: Boolean(requestHuman),
    });

    const nextMode: SupportMode = aiResult.escalateToHuman
      ? 'ESCALATED_TO_HUMAN'
      : 'AI_ACTIVE';

    const aiMsg: SupportMsg = {
      id: crypto.randomUUID(),
      conversationId: convId,
      senderRole: 'AI',
      content: aiResult.replyText,
      escalated: aiResult.escalateToHuman,
      escalationReason: aiResult.escalationReason,
      createdAt: new Date(Date.now() + 10).toISOString(),
    };

    const conversation: SupportConv = {
      id: convId,
      userId: actor.id,
      subject: String(subject || initialText).slice(0, 120),
      mode: nextMode,
      escalationReason: aiResult.escalationReason,
      feedbackPromptSentAt: null,
      feedback: null,
      lastResetAt: null,
      createdAt: now,
      updatedAt: aiMsg.createdAt,
      user: userRecord || {
        id: actor.id,
        email: actor.email || '',
        role: actor.role,
      },
      messages: [clientMsg, aiMsg],
    };

    const { conv, msg } = getSupportDelegate();
    if (conv) {
      await conv.create({
        data: {
          id: conversation.id,
          userId: conversation.userId,
          subject: conversation.subject,
          mode: conversation.mode,
          escalationReason: conversation.escalationReason,
        },
      });
      if (msg) {
        await msg.create({
          data: {
            id: clientMsg.id,
            conversationId: clientMsg.conversationId,
            senderRole: clientMsg.senderRole,
            senderUserId: clientMsg.senderUserId,
            content: clientMsg.content,
            escalated: false,
            escalationReason: null,
            createdAt: new Date(clientMsg.createdAt),
          },
        });
        await msg.create({
          data: {
            id: aiMsg.id,
            conversationId: aiMsg.conversationId,
            senderRole: aiMsg.senderRole,
            senderUserId: null,
            content: aiMsg.content,
            escalated: Boolean(aiMsg.escalated),
            escalationReason: aiMsg.escalationReason || null,
            createdAt: new Date(aiMsg.createdAt),
          },
        });
      }
    } else {
      memoryConversations.set(convId, conversation);
    }

    emitRealtimeConversationCreated(conversation);

    res.status(201).json({ success: true, data: conversation });
  } catch (err) {
    next(err);
  }
}

/**
 * CLIENT : Envoie un message dans une conversation existante.
 * Diffuse en temps réel aux clients et au staff/admin.
 */
export async function postClientMessage(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    const conversationId = String(req.params.id || '');
    const { content, requestHuman } = req.body as {
      content?: string;
      requestHuman?: boolean;
    };

    const text = String(content || '').trim();
    if (!text) {
      res
        .status(400)
        .json({ success: false, message: 'Le message ne peut pas être vide' });
      return;
    }

    const { conv, msg } = getSupportDelegate();
    const rawExisting = conv
      ? await conv.findUnique({
          where: { id: conversationId },
          include: { messages: { orderBy: { createdAt: 'asc' } } },
        })
      : memoryConversations.get(conversationId) || null;

    if (
      !rawExisting ||
      (rawExisting.userId !== actor.id && !isStaffRole(actor.role))
    ) {
      res
        .status(404)
        .json({ success: false, message: 'Conversation introuvable' });
      return;
    }

    const existing = await enforceInactivityRulesOnConversation(rawExisting);

    const now = new Date().toISOString();
    const clientMsg: SupportMsg = {
      id: crypto.randomUUID(),
      conversationId: existing.id,
      senderRole: 'CLIENT',
      senderUserId: actor.id,
      content: text,
      createdAt: now,
    };

    const messages = [...(existing.messages || []), clientMsg];
    let updatedMode: SupportMode = existing.mode;
    let updatedReason = existing.escalationReason || null;
    let aiMsg: SupportMsg | null = null;

    if (existing.mode === 'AI_ACTIVE') {
      const aiResult = await generateAssistantReply({
        userMessage: text,
        history: messages,
        forceHumanRequest: Boolean(requestHuman),
      });

      if (aiResult.escalateToHuman) {
        updatedMode = 'ESCALATED_TO_HUMAN';
        updatedReason = aiResult.escalationReason;
      }

      aiMsg = {
        id: crypto.randomUUID(),
        conversationId: existing.id,
        senderRole: 'AI',
        content: aiResult.replyText,
        escalated: aiResult.escalateToHuman,
        escalationReason: aiResult.escalationReason,
        createdAt: new Date(Date.now() + 10).toISOString(),
      };
      messages.push(aiMsg);
    } else if (requestHuman && existing.mode !== 'RESOLVED') {
      updatedMode = 'ESCALATED_TO_HUMAN';
      updatedReason = 'Relais humain confirmé par le client';
    }

    const updatedConv: SupportConv = {
      ...existing,
      mode: updatedMode,
      escalationReason: updatedReason,
      feedbackPromptSentAt: null,
      updatedAt: aiMsg?.createdAt || now,
      messages,
    };

    if (conv) {
      if (msg) {
        await msg.create({
          data: {
            id: clientMsg.id,
            conversationId: clientMsg.conversationId,
            senderRole: clientMsg.senderRole,
            senderUserId: clientMsg.senderUserId,
            content: clientMsg.content,
            escalated: false,
            escalationReason: null,
            createdAt: new Date(clientMsg.createdAt),
          },
        });
        if (aiMsg) {
          await msg.create({
            data: {
              id: aiMsg.id,
              conversationId: aiMsg.conversationId,
              senderRole: aiMsg.senderRole,
              senderUserId: null,
              content: aiMsg.content,
              escalated: Boolean(aiMsg.escalated),
              escalationReason: aiMsg.escalationReason || null,
              createdAt: new Date(aiMsg.createdAt),
            },
          });
        }
      }

      await conv.update({
        where: { id: existing.id },
        data: {
          mode: updatedMode,
          escalationReason: updatedReason,
          updatedAt: new Date(toIsoString(updatedConv.updatedAt)),
        },
      });
    } else {
      memoryConversations.set(existing.id, updatedConv);
    }

    emitRealtimeMessage({
      conversation: updatedConv,
      mode: updatedMode,
      clientMessage: clientMsg,
      assistantMessage: aiMsg,
    });

    res.status(201).json({
      success: true,
      data: {
        conversation: updatedConv,
        clientMessage: clientMsg,
        assistantMessage: aiMsg,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * CLIENT : Enregistre le vote (LIKE / DISLIKE) et/ou la note en étoiles (1 à 5)
 * pour confirmer si l'assistance a été bien prise en charge.
 */
export async function submitConversationFeedback(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    const conversationId = String(req.params.id || '');
    const { choice, stars } = req.body as {
      choice?: string;
      stars?: number | null;
    };

    const normalizedChoice: SupportFeedbackChoice | null =
      String(choice || '').toUpperCase() === 'LIKE'
        ? 'LIKE'
        : String(choice || '').toUpperCase() === 'DISLIKE'
          ? 'DISLIKE'
          : null;

    const parsedStars =
      typeof stars === 'number' && Number.isFinite(stars)
        ? Math.max(1, Math.min(5, Math.round(stars)))
        : null;

    if (!normalizedChoice && parsedStars === null) {
      res.status(400).json({
        success: false,
        message: 'Veuillez indiquer un vote (LIKE/DISLIKE) ou une note en étoiles (1 à 5)',
      });
      return;
    }

    const effectiveChoice: SupportFeedbackChoice =
      normalizedChoice || ((parsedStars ?? 0) >= 3 ? 'LIKE' : 'DISLIKE');

    const { conv, msg } = getSupportDelegate();
    const existing = conv
      ? await conv.findUnique({
          where: { id: conversationId },
          include: { messages: { orderBy: { createdAt: 'asc' } } },
        })
      : memoryConversations.get(conversationId) || null;

    if (!existing || existing.userId !== actor.id) {
      res
        .status(404)
        .json({ success: false, message: 'Conversation introuvable' });
      return;
    }

    const now = new Date().toISOString();
    const feedback: SupportFeedback = {
      choice: effectiveChoice,
      stars: parsedStars,
      submittedAt: now,
    };

    const starsLabel = parsedStars ? ` (${parsedStars}/5 ★)` : '';
    const summaryText =
      effectiveChoice === 'LIKE'
        ? `Vote enregistré : J’aime / Assistance bien prise en charge${starsLabel}.`
        : `Vote enregistré : Assistance à améliorer${starsLabel}.`;

    const feedbackClientMsg: SupportMsg = {
      id: crypto.randomUUID(),
      conversationId: existing.id,
      senderRole: 'CLIENT',
      senderUserId: actor.id,
      content: summaryText,
      createdAt: now,
    };

    const aiAckMsg: SupportMsg = {
      id: crypto.randomUUID(),
      conversationId: existing.id,
      senderRole: 'AI',
      content:
        effectiveChoice === 'LIKE'
          ? 'Merci pour votre retour ! Nous sommes ravis que votre assistance ait été bien prise en charge.'
          : 'Merci pour votre retour. Si vous avez encore besoin d’aide, écrivez-moi ou demandez un conseiller humain.',
      createdAt: new Date(Date.now() + 10).toISOString(),
    };

    const updatedConv: SupportConv = {
      ...existing,
      feedback,
      updatedAt: aiAckMsg.createdAt,
      messages: [...(existing.messages || []), feedbackClientMsg, aiAckMsg],
    };

    if (conv) {
      if (msg) {
        await msg.create({
          data: {
            id: feedbackClientMsg.id,
            conversationId: feedbackClientMsg.conversationId,
            senderRole: feedbackClientMsg.senderRole,
            senderUserId: feedbackClientMsg.senderUserId,
            content: feedbackClientMsg.content,
            escalated: false,
            escalationReason: null,
            createdAt: new Date(feedbackClientMsg.createdAt),
          },
        });
        await msg.create({
          data: {
            id: aiAckMsg.id,
            conversationId: aiAckMsg.conversationId,
            senderRole: aiAckMsg.senderRole,
            senderUserId: null,
            content: aiAckMsg.content,
            escalated: false,
            escalationReason: null,
            createdAt: new Date(aiAckMsg.createdAt),
          },
        });
      }
      await conv.update({
        where: { id: existing.id },
        data: { updatedAt: new Date(aiAckMsg.createdAt) },
      });
    } else {
      memoryConversations.set(existing.id, updatedConv);
    }

    emitRealtimeMessage({
      conversation: updatedConv,
      mode: updatedConv.mode,
      clientMessage: feedbackClientMsg,
      assistantMessage: aiAckMsg,
    });

    res.json({ success: true, data: updatedConv });
  } catch (err) {
    next(err);
  }
}

/**
 * STAFF / ADMIN : Liste les conversations clients pour supervision et prise en charge humaine.
 */
export async function listAdminConversations(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    if (!isStaffRole(actor.role)) {
      res
        .status(403)
        .json({ success: false, message: 'Réservé au personnel BOLOU-HK' });
      return;
    }

    const modeFilter = String(req.query.mode || 'ALL').trim().toUpperCase();
    const search = String(req.query.search || '').trim().toLowerCase();
    const nowMs = Date.now();

    const { conv } = getSupportDelegate();
    const rawList = conv
      ? await conv.findMany({
          orderBy: { updatedAt: 'desc' },
          include: {
            user: {
              select: {
                id: true,
                email: true,
                phone: true,
                role: true,
                profile: {
                  select: { firstName: true, lastName: true, clientType: true },
                },
              },
            },
            messages: { orderBy: { createdAt: 'asc' } },
          },
        })
      : Array.from(memoryConversations.values());

    const maintained = await Promise.all(
      rawList.map((c) => enforceInactivityRulesOnConversation(c, nowMs))
    );

    const filtered = maintained
      .filter((c) => normalizeRole(c.user?.role || 'CLIENT') === 'CLIENT')
      .filter((c) => (modeFilter !== 'ALL' ? c.mode === modeFilter : true))
      .filter((c) => {
        if (!search) return true;
        const fullName =
          `${c.user?.profile?.firstName || ''} ${c.user?.profile?.lastName || ''}`.toLowerCase();
        return (
          (c.subject || '').toLowerCase().includes(search) ||
          (c.user?.email || '').toLowerCase().includes(search) ||
          fullName.includes(search) ||
          c.messages.some((m) => m.content.toLowerCase().includes(search))
        );
      })
      .sort((a, b) =>
        toIsoString(b.updatedAt).localeCompare(toIsoString(a.updatedAt))
      );

    res.json({ success: true, data: filtered });
  } catch (err) {
    next(err);
  }
}

/**
 * STAFF / ADMIN : Prend le relais sur une conversation (HUMAN_ACTIVE), envoie une réponse
 * humaine ou change le mode, et diffuse en temps réel au client et au staff.
 */
export async function replyOrUpdateConversationAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    if (!isStaffRole(actor.role)) {
      res
        .status(403)
        .json({ success: false, message: 'Réservé au personnel BOLOU-HK' });
      return;
    }

    const conversationId = String(req.params.id || '');
    const { message, mode, takeOver } = req.body as {
      message?: string;
      mode?: SupportMode;
      takeOver?: boolean;
    };

    const { conv, msg } = getSupportDelegate();
    const rawExisting = conv
      ? await conv.findUnique({
          where: { id: conversationId },
          include: {
            user: {
              select: {
                id: true,
                email: true,
                phone: true,
                role: true,
                profile: {
                  select: { firstName: true, lastName: true, clientType: true },
                },
              },
            },
            messages: { orderBy: { createdAt: 'asc' } },
          },
        })
      : memoryConversations.get(conversationId) || null;

    if (!rawExisting) {
      res
        .status(404)
        .json({ success: false, message: 'Conversation introuvable' });
      return;
    }

    const existing = await enforceInactivityRulesOnConversation(rawExisting);

    const now = new Date().toISOString();
    const nextMode: SupportMode =
      mode || (takeOver || message?.trim() ? 'HUMAN_ACTIVE' : existing.mode);

    const messages = [...(existing.messages || [])];
    let humanMsg: SupportMsg | null = null;

    if (message?.trim()) {
      humanMsg = {
        id: crypto.randomUUID(),
        conversationId: existing.id,
        senderRole: 'HUMAN_AGENT',
        senderUserId: actor.id,
        content: message.trim(),
        createdAt: now,
      };
      messages.push(humanMsg);
    }

    const updatedConv: SupportConv = {
      ...existing,
      mode: nextMode,
      assignedAgentId:
        nextMode === 'HUMAN_ACTIVE' ? actor.id : existing.assignedAgentId || null,
      feedbackPromptSentAt: null,
      updatedAt: now,
      messages,
    };

    if (conv) {
      if (msg && humanMsg) {
        await msg.create({
          data: {
            id: humanMsg.id,
            conversationId: humanMsg.conversationId,
            senderRole: humanMsg.senderRole,
            senderUserId: humanMsg.senderUserId,
            content: humanMsg.content,
            escalated: false,
            escalationReason: null,
            createdAt: new Date(humanMsg.createdAt),
          },
        });
      }

      await conv.update({
        where: { id: existing.id },
        data: {
          mode: nextMode,
          assignedAgentId: updatedConv.assignedAgentId,
          updatedAt: new Date(now),
        },
      });
    } else {
      memoryConversations.set(existing.id, updatedConv);
    }

    await prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action: 'SUPPORT_CONVERSATION_UPDATED',
        entityType: 'SupportConversation',
        entityId: existing.id,
        newValue: {
          mode: nextMode,
          assignedAgentId: updatedConv.assignedAgentId,
          hasHumanMessage: Boolean(message?.trim()),
        },
        ipAddress: req.ip || null,
      },
    });

    emitRealtimeMessage({
      conversation: updatedConv,
      mode: nextMode,
      humanMessage: humanMsg,
    });

    res.json({ success: true, data: updatedConv });
  } catch (err) {
    next(err);
  }
}