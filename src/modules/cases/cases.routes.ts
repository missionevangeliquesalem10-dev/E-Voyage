import { Router } from 'express';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import {
  addMyCaseDocument,
  cancelOrPostponeCase,
  createAdminCase,
  deleteAdminCase,
  deleteMyCaseDocument,
  listAdminCases,
  listMyCases,
  listWithdrawalsAdmin,
  openCase,
  processWithdrawalAdmin,
  updateAdminCase,
  updateMyCase,
} from './cases.controller.js';

export const casesRoutes = Router();

const STAFF_ROLES = [
  'SUPER_ADMIN',
  'COMMERCIAL_AGENT',
  'DOCUMENT_AGENT',
  'CIRCUIT_MANAGER',
  'SUPPORT',
] as const;

const CASE_DELETE_ROLES = ['SUPER_ADMIN', 'DOCUMENT_AGENT'] as const;

// Routes Client (dossier personnel)
casesRoutes.get('/', requireAuth, listMyCases);
casesRoutes.post('/', requireAuth, openCase);
casesRoutes.patch('/:id', requireAuth, updateMyCase);
casesRoutes.post('/:id/documents', requireAuth, addMyCaseDocument);
casesRoutes.delete('/:id/documents/:docId', requireAuth, deleteMyCaseDocument);
casesRoutes.post('/:id/cancel', requireAuth, cancelOrPostponeCase);

// Routes Staff / Admin - Retraits, résiliations & reports de dossiers
casesRoutes.get(
  '/admin/withdrawals',
  requireAuth,
  requireRole(...STAFF_ROLES),
  listWithdrawalsAdmin
);
casesRoutes.post(
  '/admin/withdrawals/:id/process',
  requireAuth,
  requireRole(...STAFF_ROLES),
  processWithdrawalAdmin
);

// Routes Staff / Admin - Dossiers clients
casesRoutes.get('/admin', requireAuth, requireRole(...STAFF_ROLES), listAdminCases);
casesRoutes.post('/admin', requireAuth, requireRole(...STAFF_ROLES), createAdminCase);
casesRoutes.patch('/admin/:id', requireAuth, requireRole(...STAFF_ROLES), updateAdminCase);
casesRoutes.delete(
  '/admin/:id',
  requireAuth,
  requireRole(...CASE_DELETE_ROLES),
  deleteAdminCase
);