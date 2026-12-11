import { Router } from 'express';
import { requireAuth, requireRole } from '../../middlewares/auth.middleware.js';
import {
  bookCircuit,
  createAdminBooking,
  createCircuit,
  deleteCircuit,
  favoriteCircuit,
  getCircuitDetail,
  getMyCircuitBooking,
  getMyLikedAndFavoriteCircuits,
  likeCircuit,
  listAdminBookings,
  listCircuits,
  unfavoriteCircuit,
  unlikeCircuit,
  updateAdminBooking,
  updateCircuit,
} from './circuits.controller.js';

export const circuitsRoutes = Router();

const STAFF_ROLES = [
  'SUPER_ADMIN',
  'COMMERCIAL_AGENT',
  'DOCUMENT_AGENT',
  'CIRCUIT_MANAGER',
  'SUPPORT',
] as const;

// Catalogue public & création back-office (avec dates d'inscription, date du circuit et places)
circuitsRoutes.get('/', listCircuits);
circuitsRoutes.post('/', requireAuth, requireRole(...STAFF_ROLES), createCircuit);

// Favoris & likes de l'utilisateur connecté (déclarés avant /:id)
circuitsRoutes.get('/me/favorites-likes', requireAuth, getMyLikedAndFavoriteCircuits);
circuitsRoutes.get('/me/favorites', requireAuth, getMyLikedAndFavoriteCircuits);
circuitsRoutes.get('/me/likes', requireAuth, getMyLikedAndFavoriteCircuits);

// Réservations gérées depuis le back-office (déclarées avant /:id)
circuitsRoutes.get('/bookings/admin', requireAuth, requireRole(...STAFF_ROLES), listAdminBookings);
circuitsRoutes.post('/bookings/admin', requireAuth, requireRole(...STAFF_ROLES), createAdminBooking);
circuitsRoutes.patch('/bookings/admin/:id', requireAuth, requireRole(...STAFF_ROLES), updateAdminBooking);

// Détail complet d'un voyage ou circuit (galerie multi-images, dates, tarifs, places, stats)
circuitsRoutes.get('/:id', getCircuitDetail);
circuitsRoutes.put('/:id', requireAuth, requireRole(...STAFF_ROLES), updateCircuit);
circuitsRoutes.delete('/:id', requireAuth, requireRole(...STAFF_ROLES), deleteCircuit);

// Likes & favoris sur un voyage ou circuit (ajout et suppression)
circuitsRoutes.post('/:id/like', requireAuth, likeCircuit);
circuitsRoutes.delete('/:id/like', requireAuth, unlikeCircuit);
circuitsRoutes.post('/:id/favorite', requireAuth, favoriteCircuit);
circuitsRoutes.delete('/:id/favorite', requireAuth, unfavoriteCircuit);

// Réservation, versements progressifs et suivi sur un voyage ou circuit
circuitsRoutes.get('/:id/my-booking', requireAuth, getMyCircuitBooking);
circuitsRoutes.get('/:id/installments', requireAuth, getMyCircuitBooking);
circuitsRoutes.post('/:id/installments', requireAuth, bookCircuit);
circuitsRoutes.get('/:id/ticket', requireAuth, getMyCircuitBooking);
circuitsRoutes.post('/:id/book', requireAuth, bookCircuit);