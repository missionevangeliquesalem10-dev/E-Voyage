import { Router } from 'express';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import {
  createConversation,
  listAdminConversations,
  listMyConversations,
  postClientMessage,
  replyOrUpdateConversationAdmin,
  submitConversationFeedback,
} from './support.controller.js';

export const supportRoutes = Router();

const STAFF_ROLES = [
  'SUPER_ADMIN',
  'COMMERCIAL_AGENT',
  'DOCUMENT_AGENT',
  'CIRCUIT_MANAGER',
  'SUPPORT',
] as const;

// Routes Client (assistant local -> relais humain, vote & réinitialisation)
supportRoutes.get('/conversations', requireAuth, listMyConversations);
supportRoutes.post('/conversations', requireAuth, createConversation);
supportRoutes.post('/conversations/:id/messages', requireAuth, postClientMessage);
supportRoutes.post(
  '/conversations/:id/feedback',
  requireAuth,
  submitConversationFeedback
);

// Routes Staff / Admin (supervision, prise en charge humaine & réponse)
supportRoutes.get(
  '/admin/conversations',
  requireAuth,
  requireRole(...STAFF_ROLES),
  listAdminConversations
);
supportRoutes.post(
  '/admin/conversations/:id/reply',
  requireAuth,
  requireRole(...STAFF_ROLES),
  replyOrUpdateConversationAdmin
);