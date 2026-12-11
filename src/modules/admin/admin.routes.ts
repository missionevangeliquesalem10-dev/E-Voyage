import { Router } from 'express';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import {
  createAdminAd,
  deleteAdminAd,
  getActiveMobileAds,
  getAdminAds,
  getAdminClients,
  getAdminOverview,
  getAdminSystemStatus,
  getAdminTeamPermissions,
  getAdminWalletDetail,
  getAdminWalletLedger,
  getAdminWallets,
  postCashDeposit,
  postWalletOperation,
  updateAdminAd,
  updateAdminClientStatus,
  updateAdminTeamPermissions,
} from './admin.controller.js';

export const adminRoutes = Router();

// Endpoint public / mobile : publicités actives non expirées (avant requireRole staff)
adminRoutes.get('/ads/active', getActiveMobileAds);

adminRoutes.use(
  requireAuth,
  requireRole(
    'SUPER_ADMIN',
    'COMMERCIAL_AGENT',
    'DOCUMENT_AGENT',
    'CIRCUIT_MANAGER',
    'SUPPORT'
  )
);

// Vue globale (KPIs likes, favoris, avis, catégories & mouvements portefeuille) + statut système
adminRoutes.get('/overview', getAdminOverview);
adminRoutes.get('/system/status', getAdminSystemStatus);

// Liste & suivi des utilisateurs clients (comptes créés sur l'app mobile)
adminRoutes.get('/clients', getAdminClients);
adminRoutes.patch('/clients/:userId/status', updateAdminClientStatus);

// Portefeuilles & Grand Livre clients
adminRoutes.get('/wallets', getAdminWallets);
adminRoutes.get('/wallets/ledger', getAdminWalletLedger);
adminRoutes.get('/wallets/:userId', getAdminWalletDetail);
adminRoutes.post('/cash-deposits', postCashDeposit);
adminRoutes.post('/wallets/operations', postWalletOperation);

// Permissions dynamiques & attribution de tâches par membre d'équipe
adminRoutes.get('/team/permissions', getAdminTeamPermissions);
adminRoutes.put('/team/permissions/:id', updateAdminTeamPermissions);

// Campagnes & publicités destinées à l'application mobile
adminRoutes.get('/ads', getAdminAds);
adminRoutes.post('/ads', createAdminAd);
adminRoutes.patch('/ads/:id', updateAdminAd);
adminRoutes.delete('/ads/:id', deleteAdminAd);