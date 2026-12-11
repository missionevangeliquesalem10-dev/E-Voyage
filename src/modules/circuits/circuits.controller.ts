import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { BookingStatus, OfferCategory as PrismaOfferCategory, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import type { AuthenticatedRequest } from '../../middlewares/auth.middleware.js';
import { deleteFromCloudinary } from '../uploads/cloudinary.service.js';

export type OfferCategory = PrismaOfferCategory;
export type PricingFormula = 'INDIVIDUAL' | 'COUPLE' | 'STANDARD';

const FIRST_INSTALLMENT_MIN_XOF = 30_000;

const VALID_OFFER_CATEGORIES: ReadonlySet<OfferCategory> = new Set([
  'TOUR_CIRCUIT',
  'TRAVEL',
  'HOTEL_STAY',
  'TRAVEL_PACKAGE',
  'TICKETING_TRANSPORT',
  'ACTIVITY_EXCURSION',
]);

interface CircuitLikeShape {
  id: string;
  title?: string | null;
  destination?: string | null;
  description?: string | null;
  category?: string | null;
  imageUrl?: string | null;
  images?: string[] | null;
  price?: number | null;
  individualPrice?: number | null;
  couplePrice?: number | null;
  totalCapacity?: number | null;
  seatsAvailable?: number | null;
  registrationStartAt?: Date | string | null;
  registrationEndAt?: Date | string | null;
  circuitDate?: Date | string | null;
  roundTripTransport?: boolean | null;
  mealsIncluded?: boolean | null;
  guidedToursAndWalks?: boolean | null;
  tourGuideIncluded?: boolean | null;
  likesCount?: number | null;
}

const VALID_BOOKING_STATUSES: ReadonlySet<string> = new Set([
  'REQUESTED',
  'UNDER_REVIEW',
  'PARTIALLY_FUNDED',
  'CONFIRMED',
  'CANCELLED',
]);

// Cache de secours si les colonnes Prisma imageUrl / images ne sont pas encore régénérées
const fallbackCircuitGalleries = new Map<string, string[]>();

function normalizeImagesList(
  imagesInput?: unknown,
  imageUrlInput?: unknown,
  fallbackList?: string[]
): string[] {
  const collected: string[] = [];

  if (Array.isArray(imagesInput)) {
    for (const item of imagesInput) {
      const url = String(item || '').trim();
      if (url && !collected.includes(url)) {
        collected.push(url);
      }
    }
  } else if (typeof imagesInput === 'string' && imagesInput.trim()) {
    for (const part of imagesInput.split(',')) {
      const url = part.trim();
      if (url && !collected.includes(url)) {
        collected.push(url);
      }
    }
  }

  const primary = String(imageUrlInput || '').trim();
  if (primary && !collected.includes(primary)) {
    collected.unshift(primary);
  }

  if (collected.length === 0 && Array.isArray(fallbackList)) {
    for (const url of fallbackList) {
      const clean = String(url || '').trim();
      if (clean && !collected.includes(clean)) {
        collected.push(clean);
      }
    }
  }

  return collected;
}

function getCircuitImages(circuit: CircuitLikeShape): string[] {
  const fromDb = Array.isArray(circuit.images) ? circuit.images : [];
  const fromFallback = fallbackCircuitGalleries.get(circuit.id) || [];
  return normalizeImagesList(fromDb, circuit.imageUrl, fromFallback);
}

function extractCloudinaryPublicId(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.includes('res.cloudinary.com')) {
      return null;
    }
    const uploadMarker = '/upload/';
    const idx = parsed.pathname.indexOf(uploadMarker);
    if (idx === -1) return null;

    let afterUpload = parsed.pathname.slice(idx + uploadMarker.length);
    const parts = afterUpload.split('/');
    const versionIdx = parts.findIndex((p) => /^v\d+$/.test(p));
    if (versionIdx !== -1) {
      afterUpload = parts.slice(versionIdx + 1).join('/');
    } else {
      afterUpload = parts
        .filter((p) => !p.includes(',') && !/^[a-z]_/i.test(p))
        .join('/');
    }

    const withoutExt = afterUpload.replace(/\.[^/.]+$/, '');
    return withoutExt || null;
  } catch {
    return null;
  }
}

async function cleanupRemovedCloudinaryImages(
  previousUrls: string[],
  nextUrls: string[]
): Promise<void> {
  const keptSet = new Set(nextUrls.map((u) => u.trim()));
  const removed = previousUrls.filter((u) => !keptSet.has(u.trim()));

  for (const url of removed) {
    const publicId = extractCloudinaryPublicId(url);
    if (publicId) {
      await deleteFromCloudinary(publicId, 'image').catch((err: unknown) => {
        console.warn(
          '[Cloudinary Cleanup Warning] Impossible de supprimer',
          publicId,
          err
        );
      });
    }
  }
}

function generateReceiptNumber(prefix: string) {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

function generateBookingReference(prefix: string) {
  return `${prefix}-${new Date().getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function generatePickupTicketCode(reference: string): string {
  const cleanRef = reference.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(-6);
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `TKT-${cleanRef || 'OFF'}-${rand}`;
}

function parseOptionalDate(
  raw: unknown,
  fieldLabel: string
): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const parsed = new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Date invalide pour : ${fieldLabel}`);
  }
  return parsed;
}

function resolveTargetDeadline(
  rawDeadline?: string | Date | null,
  fallbackCircuitDate?: Date | string | null
): Date {
  const maxAllowedMs = Date.now() + 2 * 365 * 24 * 60 * 60 * 1000;
  const defaultDeadlineMs = Date.now() + 180 * 24 * 60 * 60 * 1000;

  const source = rawDeadline || fallbackCircuitDate;
  if (!source) {
    return new Date(defaultDeadlineMs);
  }

  const parsed = new Date(source);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('INVALID_DEADLINE');
  }

  if (parsed.getTime() > maxAllowedMs) {
    throw new Error('DEADLINE_TOO_FAR');
  }

  return parsed;
}

export function resolveOfferCategory(circuit: CircuitLikeShape): OfferCategory {
  const explicitCat = String(circuit.category || '').trim().toUpperCase() as OfferCategory;
  if (VALID_OFFER_CATEGORIES.has(explicitCat)) {
    return explicitCat;
  }

  const haystack = `${circuit.title || ''} ${circuit.destination || ''} ${circuit.description || ''}`
    .toLowerCase();

  const isTour =
    haystack.includes('circuit') ||
    haystack.includes('guide') ||
    haystack.includes('balade') ||
    haystack.includes('excursion') ||
    haystack.includes('tout compris') ||
    haystack.includes('pension');

  return isTour ? 'TOUR_CIRCUIT' : 'TRAVEL';
}

export function buildTourHighlights(circuit: CircuitLikeShape) {
  const category = resolveOfferCategory(circuit);
  const haystack = `${circuit.title || ''} ${circuit.destination || ''} ${circuit.description || ''}`
    .toLowerCase();

  const basePrice = Math.max(0, Math.round(Number(circuit.price ?? 0)));
  const individualPrice =
    circuit.individualPrice !== undefined && circuit.individualPrice !== null
      ? Math.max(0, Math.round(Number(circuit.individualPrice)))
      : basePrice;
  const couplePrice =
    circuit.couplePrice !== undefined && circuit.couplePrice !== null
      ? Math.max(0, Math.round(Number(circuit.couplePrice)))
      : individualPrice > 0
        ? individualPrice * 2
        : 0;

  const totalCapacity =
    circuit.totalCapacity !== undefined && circuit.totalCapacity !== null
      ? Math.max(0, Math.round(Number(circuit.totalCapacity)))
      : null;
  const seatsAvailable =
    circuit.seatsAvailable !== undefined && circuit.seatsAvailable !== null
      ? Math.max(0, Math.round(Number(circuit.seatsAvailable)))
      : totalCapacity;

  const roundTripTransport =
    circuit.roundTripTransport !== undefined && circuit.roundTripTransport !== null
      ? Boolean(circuit.roundTripTransport)
      : true;

  const mealsIncluded =
    circuit.mealsIncluded !== undefined && circuit.mealsIncluded !== null
      ? Boolean(circuit.mealsIncluded)
      : category === 'TOUR_CIRCUIT' ||
        haystack.includes('repas') ||
        haystack.includes('pension') ||
        haystack.includes('manger');

  const guidedToursAndWalks =
    circuit.guidedToursAndWalks !== undefined && circuit.guidedToursAndWalks !== null
      ? Boolean(circuit.guidedToursAndWalks)
      : category === 'TOUR_CIRCUIT' ||
        haystack.includes('balade') ||
        haystack.includes('excursion');

  const tourGuideIncluded =
    circuit.tourGuideIncluded !== undefined && circuit.tourGuideIncluded !== null
      ? Boolean(circuit.tourGuideIncluded)
      : category === 'TOUR_CIRCUIT' || haystack.includes('guide');

  const registrationStartAt = circuit.registrationStartAt
    ? new Date(circuit.registrationStartAt).toISOString()
    : null;
  const registrationEndAt = circuit.registrationEndAt
    ? new Date(circuit.registrationEndAt).toISOString()
    : null;
  const circuitDate = circuit.circuitDate
    ? new Date(circuit.circuitDate).toISOString()
    : null;

  if (category === 'TOUR_CIRCUIT') {
    return {
      offerTypeLabel: 'Circuit Touristique',
      featuredTourism: true,
      price: basePrice,
      individualPrice,
      couplePrice,
      totalCapacity,
      seatsAvailable,
      registrationStartAt,
      registrationEndAt,
      circuitDate,
      departureDate: circuitDate,
      inclusions: {
        roundTripTransport,
        mealsIncluded,
        guidedToursAndWalks,
        tourGuideIncluded,
      },
    };
  }

  return {
    offerTypeLabel: 'Voyage',
    featuredTourism: false,
    price: basePrice,
    individualPrice,
    couplePrice,
    totalCapacity,
    seatsAvailable,
    registrationStartAt,
    registrationEndAt,
    circuitDate,
    departureDate: circuitDate,
    inclusions: {
      roundTripTransport,
      mealsIncluded,
      guidedToursAndWalks,
      tourGuideIncluded,
    },
  };
}

function enrichCircuit<T extends CircuitLikeShape>(
  circuit: T,
  reaction?: {
    isLiked?: boolean;
    isFavorited?: boolean;
    likesCount?: number;
    favoritesCount?: number;
  }
) {
  const category = resolveOfferCategory(circuit);
  const highlights = buildTourHighlights(circuit);
  const images = getCircuitImages(circuit);
  const coverImage = images[0] || null;
  const isFavorited = Boolean(reaction?.isFavorited);
  const isLiked = Boolean(reaction?.isLiked);
  const likesCount =
    reaction?.likesCount !== undefined
      ? reaction.likesCount
      : Number(circuit.likesCount ?? 0);

  return {
    ...circuit,
    ...highlights,
    category,
    imageUrl: coverImage,
    coverImage,
    images,
    gallery: images.map((url, index) => ({
      id: `${circuit.id}-img-${index}`,
      url,
      position: index,
      isCover: index === 0,
    })),
    isLiked,
    isFavorited,
    favorite: isFavorited,
    liked: isLiked,
    likesCount,
    favoritesCount: reaction?.favoritesCount ?? 0,
  };
}

async function getUserReactionMaps(userId?: string): Promise<{
  likedIds: Set<string>;
  favoriteIds: Set<string>;
  likeCounts: Map<string, number>;
  favoriteCounts: Map<string, number>;
}> {
  const likedIds = new Set<string>();
  const favoriteIds = new Set<string>();
  const likeCounts = new Map<string, number>();
  const favoriteCounts = new Map<string, number>();

  const [allLikes, allFavorites] = await Promise.all([
    prisma.circuitLike.findMany({
      select: { circuitId: true, userId: true },
    }),
    prisma.circuitFavorite.findMany({
      select: { circuitId: true, userId: true },
    }),
  ]);

  for (const row of allLikes) {
    likeCounts.set(row.circuitId, (likeCounts.get(row.circuitId) ?? 0) + 1);
    if (userId && row.userId === userId) {
      likedIds.add(row.circuitId);
    }
  }

  for (const row of allFavorites) {
    favoriteCounts.set(row.circuitId, (favoriteCounts.get(row.circuitId) ?? 0) + 1);
    if (userId && row.userId === userId) {
      favoriteIds.add(row.circuitId);
    }
  }

  return { likedIds, favoriteIds, likeCounts, favoriteCounts };
}

function resolveBookingPriceAndPartySize(
  circuit: CircuitLikeShape,
  formulaRaw?: string,
  partySizeRaw?: number
) {
  const highlights = buildTourHighlights(circuit);
  const normalizedFormula = String(formulaRaw || '').trim().toUpperCase();

  let formula: PricingFormula = 'STANDARD';
  let unitPrice = highlights.price;
  let partySize = Math.max(1, Math.round(Number(partySizeRaw) || 1));

  if (normalizedFormula === 'COUPLE' && highlights.couplePrice > 0) {
    formula = 'COUPLE';
    unitPrice = highlights.couplePrice;
    partySize = partySizeRaw ? Math.max(2, Math.round(Number(partySizeRaw))) : 2;
  } else if (normalizedFormula === 'INDIVIDUAL' && highlights.individualPrice > 0) {
    formula = 'INDIVIDUAL';
    unitPrice = highlights.individualPrice;
    partySize = partySizeRaw ? Math.max(1, Math.round(Number(partySizeRaw))) : 1;
  } else if (highlights.individualPrice > 0 && !normalizedFormula) {
    formula = 'INDIVIDUAL';
    unitPrice = highlights.individualPrice;
  }

  const agreedPrice = unitPrice > 0 ? unitPrice : highlights.price;
  return {
    formula,
    partySize,
    agreedPrice,
  };
}

function computeStatusFromFunding(allocatedAmount: number, agreedPrice: number): BookingStatus {
  if (agreedPrice > 0 && allocatedAmount >= agreedPrice) {
    return 'CONFIRMED';
  }
  if (allocatedAmount > 0) {
    return 'PARTIALLY_FUNDED';
  }
  return 'REQUESTED';
}

function validateInstallmentAmount(
  debitAmount: number,
  agreedPrice: number,
  alreadyAllocatedOnOffer: number
): string | null {
  if (!Number.isFinite(debitAmount) || debitAmount <= 0) {
    return 'Montant de versement invalide';
  }

  const remainingOnOffer =
    agreedPrice > 0 ? Math.max(0, agreedPrice - alreadyAllocatedOnOffer) : debitAmount;

  if (agreedPrice > 0 && remainingOnOffer <= 0) {
    return 'Ce voyage ou circuit est déjà intégralement réglé';
  }

  if (agreedPrice > 0 && debitAmount > remainingOnOffer) {
    return `Le versement dépasse le reste à payer (${remainingOnOffer.toLocaleString('fr-FR')} XOF)`;
  }

  if (alreadyAllocatedOnOffer === 0) {
    const minFirst =
      agreedPrice > 0 ? Math.min(FIRST_INSTALLMENT_MIN_XOF, agreedPrice) : FIRST_INSTALLMENT_MIN_XOF;
    if (debitAmount < minFirst) {
      return `Le premier versement pour cette offre doit être d'au moins ${minFirst.toLocaleString('fr-FR')} XOF`;
    }
  }

  return null;
}

function validateRegistrationWindow(circuit: CircuitLikeShape): string | null {
  const now = Date.now();
  if (circuit.registrationStartAt) {
    const start = new Date(circuit.registrationStartAt).getTime();
    if (!Number.isNaN(start) && now < start) {
      return `Les inscriptions pour cette offre ouvrent le ${new Date(start).toLocaleDateString('fr-FR')}`;
    }
  }
  if (circuit.registrationEndAt) {
    const end = new Date(circuit.registrationEndAt).getTime();
    if (!Number.isNaN(end) && now > end) {
      return `Les inscriptions pour cette offre sont closes depuis le ${new Date(end).toLocaleDateString('fr-FR')}`;
    }
  }
  return null;
}

export async function listCircuits(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const categoryParam = String(req.query.category || 'ALL').trim().toUpperCase();
    const search = String(req.query.search || '').trim().toLowerCase();
    const userId = req.user?.id;

    const [circuits, reactions] = await Promise.all([
      prisma.circuit.findMany({
        orderBy: { createdAt: 'desc' },
      }),
      getUserReactionMaps(userId),
    ]);

    const enriched = circuits
      .map((c) =>
        enrichCircuit(c as unknown as CircuitLikeShape, {
          isLiked: reactions.likedIds.has(c.id),
          isFavorited: reactions.favoriteIds.has(c.id),
          likesCount: reactions.likeCounts.get(c.id) ?? Number(c.likesCount ?? 0),
          favoritesCount: reactions.favoriteCounts.get(c.id) ?? 0,
        })
      )
      .filter((item) => {
        if (VALID_OFFER_CATEGORIES.has(categoryParam as OfferCategory)) {
          if (item.category !== categoryParam) return false;
        }
        if (!search) return true;
        const text = `${item.title || ''} ${item.destination || ''} ${item.description || ''}`.toLowerCase();
        return text.includes(search);
      })
      .sort((a, b) => Number(b.featuredTourism) - Number(a.featuredTourism));

    res.json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
}

export async function getMyLikedAndFavoriteCircuits(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Authentification requise' });
      return;
    }

    const [userLikes, userFavorites, reactions] = await Promise.all([
      prisma.circuitLike.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        include: { circuit: true },
      }),
      prisma.circuitFavorite.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        include: { circuit: true },
      }),
      getUserReactionMaps(userId),
    ]);

    const likes = userLikes
      .filter((row) => Boolean(row.circuit))
      .map((row) =>
        enrichCircuit(row.circuit as unknown as CircuitLikeShape, {
          isLiked: true,
          isFavorited: reactions.favoriteIds.has(row.circuitId),
          likesCount: reactions.likeCounts.get(row.circuitId) ?? 0,
          favoritesCount: reactions.favoriteCounts.get(row.circuitId) ?? 0,
        })
      );

    const favorites = userFavorites
      .filter((row) => Boolean(row.circuit))
      .map((row) =>
        enrichCircuit(row.circuit as unknown as CircuitLikeShape, {
          isLiked: reactions.likedIds.has(row.circuitId),
          isFavorited: true,
          likesCount: reactions.likeCounts.get(row.circuitId) ?? 0,
          favoritesCount: reactions.favoriteCounts.get(row.circuitId) ?? 0,
        })
      );

    const likedCategories = Array.from(
      new Set([...favorites, ...likes].map((c) => c.category).filter(Boolean))
    );

    res.json({
      success: true,
      data: {
        favorites,
        likes,
        likedCategories,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function likeCircuit(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const circuitId = String(req.params.id || '').trim();
    const userId = req.user?.id;

    if (!userId) {
      res.status(401).json({ success: false, message: 'Authentification requise' });
      return;
    }
    if (!circuitId) {
      res.status(400).json({ success: false, message: 'Identifiant de circuit requis' });
      return;
    }

    const updatedCircuit = await prisma.$transaction(async (tx) => {
      const circuit = await tx.circuit.findUnique({ where: { id: circuitId } });
      if (!circuit) {
        return null;
      }

      const existing = await tx.circuitLike.findUnique({
        where: { userId_circuitId: { userId, circuitId } },
      });

      if (!existing) {
        await tx.circuitLike.create({
          data: { userId, circuitId },
        });
      }

      const count = await tx.circuitLike.count({ where: { circuitId } });
      return tx.circuit.update({
        where: { id: circuitId },
        data: { likesCount: count },
      });
    });

    if (!updatedCircuit) {
      res.status(404).json({ success: false, message: 'Circuit ou voyage introuvable' });
      return;
    }

    const reactions = await getUserReactionMaps(userId);
    const enriched = enrichCircuit(updatedCircuit as unknown as CircuitLikeShape, {
      isLiked: true,
      isFavorited: reactions.favoriteIds.has(circuitId),
      likesCount: reactions.likeCounts.get(circuitId) ?? updatedCircuit.likesCount,
      favoritesCount: reactions.favoriteCounts.get(circuitId) ?? 0,
    });

    res.json({
      success: true,
      data: {
        circuitId,
        isLiked: true,
        isFavorited: enriched.isFavorited,
        likesCount: enriched.likesCount,
        favoritesCount: enriched.favoritesCount,
        circuit: enriched,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function unlikeCircuit(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const circuitId = String(req.params.id || '').trim();
    const userId = req.user?.id;

    if (!userId) {
      res.status(401).json({ success: false, message: 'Authentification requise' });
      return;
    }
    if (!circuitId) {
      res.status(400).json({ success: false, message: 'Identifiant de circuit requis' });
      return;
    }

    const updatedCircuit = await prisma.$transaction(async (tx) => {
      const circuit = await tx.circuit.findUnique({ where: { id: circuitId } });
      if (!circuit) {
        return null;
      }

      await tx.circuitLike.deleteMany({
        where: { userId, circuitId },
      });

      const count = await tx.circuitLike.count({ where: { circuitId } });
      return tx.circuit.update({
        where: { id: circuitId },
        data: { likesCount: count },
      });
    });

    if (!updatedCircuit) {
      res.status(404).json({ success: false, message: 'Circuit ou voyage introuvable' });
      return;
    }

    const reactions = await getUserReactionMaps(userId);
    const enriched = enrichCircuit(updatedCircuit as unknown as CircuitLikeShape, {
      isLiked: false,
      isFavorited: reactions.favoriteIds.has(circuitId),
      likesCount: reactions.likeCounts.get(circuitId) ?? updatedCircuit.likesCount,
      favoritesCount: reactions.favoriteCounts.get(circuitId) ?? 0,
    });

    res.json({
      success: true,
      data: {
        circuitId,
        isLiked: false,
        isFavorited: enriched.isFavorited,
        likesCount: enriched.likesCount,
        favoritesCount: enriched.favoritesCount,
        circuit: enriched,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function favoriteCircuit(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const circuitId = String(req.params.id || '').trim();
    const userId = req.user?.id;

    if (!userId) {
      res.status(401).json({ success: false, message: 'Authentification requise' });
      return;
    }
    if (!circuitId) {
      res.status(400).json({ success: false, message: 'Identifiant de circuit requis' });
      return;
    }

    const circuit = await prisma.circuit.findUnique({ where: { id: circuitId } });
    if (!circuit) {
      res.status(404).json({ success: false, message: 'Circuit ou voyage introuvable' });
      return;
    }

    await prisma.circuitFavorite.upsert({
      where: { userId_circuitId: { userId, circuitId } },
      update: {},
      create: { userId, circuitId },
    });

    const reactions = await getUserReactionMaps(userId);
    const enriched = enrichCircuit(circuit as unknown as CircuitLikeShape, {
      isLiked: reactions.likedIds.has(circuitId),
      isFavorited: true,
      likesCount: reactions.likeCounts.get(circuitId) ?? Number(circuit.likesCount ?? 0),
      favoritesCount: reactions.favoriteCounts.get(circuitId) ?? 1,
    });

    res.json({
      success: true,
      data: {
        circuitId,
        isLiked: enriched.isLiked,
        isFavorited: true,
        likesCount: enriched.likesCount,
        favoritesCount: enriched.favoritesCount,
        circuit: enriched,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function unfavoriteCircuit(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const circuitId = String(req.params.id || '').trim();
    const userId = req.user?.id;

    if (!userId) {
      res.status(401).json({ success: false, message: 'Authentification requise' });
      return;
    }
    if (!circuitId) {
      res.status(400).json({ success: false, message: 'Identifiant de circuit requis' });
      return;
    }

    const circuit = await prisma.circuit.findUnique({ where: { id: circuitId } });
    if (!circuit) {
      res.status(404).json({ success: false, message: 'Circuit ou voyage introuvable' });
      return;
    }

    await prisma.circuitFavorite.deleteMany({
      where: { userId, circuitId },
    });

    const reactions = await getUserReactionMaps(userId);
    const enriched = enrichCircuit(circuit as unknown as CircuitLikeShape, {
      isLiked: reactions.likedIds.has(circuitId),
      isFavorited: false,
      likesCount: reactions.likeCounts.get(circuitId) ?? Number(circuit.likesCount ?? 0),
      favoritesCount: reactions.favoriteCounts.get(circuitId) ?? 0,
    });

    res.json({
      success: true,
      data: {
        circuitId,
        isLiked: enriched.isLiked,
        isFavorited: false,
        likesCount: enriched.likesCount,
        favoritesCount: enriched.favoritesCount,
        circuit: enriched,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function createCircuit(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const {
      title,
      destination,
      description,
      price,
      category,
      imageUrl,
      images,
      individualPrice,
      couplePrice,
      totalCapacity,
      seatsAvailable,
      registrationStartAt,
      registrationEndAt,
      circuitDate,
      departureDate,
      roundTripTransport,
      mealsIncluded,
      guidedToursAndWalks,
      tourGuideIncluded,
    } = req.body as Record<string, unknown>;

    const parsedIndividual =
      individualPrice !== undefined && individualPrice !== null && individualPrice !== ''
        ? Math.round(Number(individualPrice))
        : null;
    const parsedCouple =
      couplePrice !== undefined && couplePrice !== null && couplePrice !== ''
        ? Math.round(Number(couplePrice))
        : null;

    const basePrice = Math.round(Number(price ?? parsedIndividual ?? 0));
    if (
      !String(title || '').trim() ||
      !String(destination || '').trim() ||
      !Number.isFinite(basePrice) ||
      basePrice <= 0
    ) {
      res.status(400).json({
        success: false,
        message: 'Titre, destination et tarif valide (> 0) sont requis',
      });
      return;
    }

    const startDate = parseOptionalDate(registrationStartAt, 'date début inscription');
    const endDate = parseOptionalDate(registrationEndAt, 'date fin inscription');
    const eventDate = parseOptionalDate(
      circuitDate !== undefined ? circuitDate : departureDate,
      'date du circuit'
    );

    if (startDate && endDate && endDate.getTime() < startDate.getTime()) {
      res.status(400).json({
        success: false,
        message: 'La date de fin des inscriptions doit être postérieure ou égale à la date de début',
      });
      return;
    }

    const normalizedImages = normalizeImagesList(images, imageUrl);

    const parsedCapacity =
      totalCapacity !== undefined && totalCapacity !== null && totalCapacity !== ''
        ? Math.max(0, Math.round(Number(totalCapacity)))
        : null;

    const parsedSeats =
      seatsAvailable !== undefined && seatsAvailable !== null && seatsAvailable !== ''
        ? Math.max(0, Math.round(Number(seatsAvailable)))
        : parsedCapacity;

    const rawCategory = String(category || '').trim().toUpperCase() as OfferCategory;
    const dataPayload: Record<string, unknown> = {
      title: String(title).trim(),
      destination: String(destination).trim(),
      description:
        typeof description === 'string' && description.trim() ? description.trim() : null,
      price: basePrice,
      imageUrl: normalizedImages[0] || null,
      images: normalizedImages,
      ...(VALID_OFFER_CATEGORIES.has(rawCategory) ? { category: rawCategory } : {}),
      ...(parsedIndividual !== null && Number.isFinite(parsedIndividual)
        ? { individualPrice: parsedIndividual }
        : {}),
      ...(parsedCouple !== null && Number.isFinite(parsedCouple)
        ? { couplePrice: parsedCouple }
        : {}),
      ...(parsedCapacity !== null && Number.isFinite(parsedCapacity)
        ? { totalCapacity: parsedCapacity }
        : {}),
      ...(parsedSeats !== null && Number.isFinite(parsedSeats)
        ? { seatsAvailable: parsedSeats }
        : {}),
      ...(startDate !== undefined ? { registrationStartAt: startDate } : {}),
      ...(endDate !== undefined ? { registrationEndAt: endDate } : {}),
      ...(eventDate !== undefined ? { circuitDate: eventDate } : {}),
      ...(typeof roundTripTransport === 'boolean' ? { roundTripTransport } : {}),
      ...(typeof mealsIncluded === 'boolean' ? { mealsIncluded } : {}),
      ...(typeof guidedToursAndWalks === 'boolean' ? { guidedToursAndWalks } : {}),
      ...(typeof tourGuideIncluded === 'boolean' ? { tourGuideIncluded } : {}),
    };

    const created = await prisma.circuit.create({
      data: dataPayload as Prisma.CircuitCreateInput,
    });

    fallbackCircuitGalleries.set(created.id, normalizedImages);

    const formatted = enrichCircuit({
      ...(created as unknown as CircuitLikeShape),
      imageUrl: normalizedImages[0] || null,
      images: normalizedImages,
    });

    await prisma.auditLog.create({
      data: {
        actorId: req.user!.id,
        action: 'CIRCUIT_CREATED',
        entityType: 'Circuit',
        entityId: created.id,
        newValue: {
          title: formatted.title,
          destination: formatted.destination,
          price: formatted.price,
          individualPrice: formatted.individualPrice,
          couplePrice: formatted.couplePrice,
          totalCapacity: formatted.totalCapacity,
          seatsAvailable: formatted.seatsAvailable,
          registrationStartAt: formatted.registrationStartAt,
          registrationEndAt: formatted.registrationEndAt,
          circuitDate: formatted.circuitDate,
          category: formatted.category,
          imagesCount: formatted.images.length,
        },
        ipAddress: req.ip || null,
      },
    });

    res.status(201).json({
      success: true,
      data: formatted,
    });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Date invalide')) {
      res.status(400).json({ success: false, message: err.message });
      return;
    }
    next(err);
  }
}

export async function updateCircuit(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const circuitId = String(req.params.id || '');
    const {
      title,
      destination,
      description,
      price,
      category,
      imageUrl,
      images,
      individualPrice,
      couplePrice,
      totalCapacity,
      seatsAvailable,
      registrationStartAt,
      registrationEndAt,
      circuitDate,
      departureDate,
      roundTripTransport,
      mealsIncluded,
      guidedToursAndWalks,
      tourGuideIncluded,
    } = req.body as Record<string, unknown>;

    const existing = await prisma.circuit.findUnique({ where: { id: circuitId } });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Circuit ou voyage introuvable' });
      return;
    }

    const numericPrice =
      price !== undefined ? Math.round(Number(price)) : Number(existing.price ?? 0);

    if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
      res.status(400).json({ success: false, message: 'Tarif invalide' });
      return;
    }

    const startDate = parseOptionalDate(registrationStartAt, 'date début inscription');
    const endDate = parseOptionalDate(registrationEndAt, 'date fin inscription');
    const eventDate = parseOptionalDate(
      circuitDate !== undefined ? circuitDate : departureDate,
      'date du circuit'
    );

    const existingLike = existing as unknown as CircuitLikeShape;
    const effectiveStart = startDate !== undefined ? startDate : existingLike.registrationStartAt;
    const effectiveEnd = endDate !== undefined ? endDate : existingLike.registrationEndAt;
    if (
      effectiveStart &&
      effectiveEnd &&
      new Date(effectiveEnd).getTime() < new Date(effectiveStart).getTime()
    ) {
      res.status(400).json({
        success: false,
        message: 'La date de fin des inscriptions doit être postérieure ou égale à la date de début',
      });
      return;
    }

    const previousImages = getCircuitImages(existingLike);
    const shouldUpdateImages = images !== undefined || imageUrl !== undefined;
    const nextImages = shouldUpdateImages
      ? normalizeImagesList(
          images !== undefined ? images : previousImages,
          imageUrl !== undefined ? imageUrl : previousImages[0]
        )
      : previousImages;

    const parsedIndividual =
      individualPrice !== undefined
        ? individualPrice === null || individualPrice === ''
          ? null
          : Math.max(0, Math.round(Number(individualPrice)))
        : undefined;

    const parsedCouple =
      couplePrice !== undefined
        ? couplePrice === null || couplePrice === ''
          ? null
          : Math.max(0, Math.round(Number(couplePrice)))
        : undefined;

    const parsedCapacity =
      totalCapacity !== undefined
        ? totalCapacity === null || totalCapacity === ''
          ? null
          : Math.max(0, Math.round(Number(totalCapacity)))
        : undefined;

    const parsedSeats =
      seatsAvailable !== undefined
        ? seatsAvailable === null || seatsAvailable === ''
          ? null
          : Math.max(0, Math.round(Number(seatsAvailable)))
        : undefined;

    const rawCategory = String(category || '').trim().toUpperCase() as OfferCategory;
    const dataPayload: Record<string, unknown> = {
      title: typeof title === 'string' && title.trim() ? title.trim() : existing.title,
      destination:
        typeof destination === 'string' && destination.trim()
          ? destination.trim()
          : existing.destination,
      description:
        description !== undefined
          ? typeof description === 'string' && description.trim()
            ? description.trim()
            : null
          : existing.description,
      price: numericPrice,
      ...(shouldUpdateImages
        ? {
            imageUrl: nextImages[0] || null,
            images: nextImages,
          }
        : {}),
      ...(VALID_OFFER_CATEGORIES.has(rawCategory) ? { category: rawCategory } : {}),
      ...(parsedIndividual !== undefined ? { individualPrice: parsedIndividual } : {}),
      ...(parsedCouple !== undefined ? { couplePrice: parsedCouple } : {}),
      ...(parsedCapacity !== undefined ? { totalCapacity: parsedCapacity } : {}),
      ...(parsedSeats !== undefined ? { seatsAvailable: parsedSeats } : {}),
      ...(startDate !== undefined ? { registrationStartAt: startDate } : {}),
      ...(endDate !== undefined ? { registrationEndAt: endDate } : {}),
      ...(eventDate !== undefined ? { circuitDate: eventDate } : {}),
      ...(typeof roundTripTransport === 'boolean' ? { roundTripTransport } : {}),
      ...(typeof mealsIncluded === 'boolean' ? { mealsIncluded } : {}),
      ...(typeof guidedToursAndWalks === 'boolean' ? { guidedToursAndWalks } : {}),
      ...(typeof tourGuideIncluded === 'boolean' ? { tourGuideIncluded } : {}),
    };

    const updated = await prisma.circuit.update({
      where: { id: circuitId },
      data: dataPayload as Prisma.CircuitUpdateInput,
    });

    if (shouldUpdateImages) {
      fallbackCircuitGalleries.set(updated.id, nextImages);
      await cleanupRemovedCloudinaryImages(previousImages, nextImages);
    }

    const formatted = enrichCircuit({
      ...(updated as unknown as CircuitLikeShape),
      imageUrl: nextImages[0] || null,
      images: nextImages,
    });

    await prisma.auditLog.create({
      data: {
        actorId: req.user!.id,
        action: 'CIRCUIT_UPDATED',
        entityType: 'Circuit',
        entityId: updated.id,
        newValue: {
          title: formatted.title,
          destination: formatted.destination,
          price: formatted.price,
          individualPrice: formatted.individualPrice,
          couplePrice: formatted.couplePrice,
          totalCapacity: formatted.totalCapacity,
          seatsAvailable: formatted.seatsAvailable,
          registrationStartAt: formatted.registrationStartAt,
          registrationEndAt: formatted.registrationEndAt,
          circuitDate: formatted.circuitDate,
          category: formatted.category,
          imagesCount: formatted.images.length,
        },
        ipAddress: req.ip || null,
      },
    });

    res.json({
      success: true,
      data: formatted,
    });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Date invalide')) {
      res.status(400).json({ success: false, message: err.message });
      return;
    }
    next(err);
  }
}

export async function deleteCircuit(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const circuitId = String(req.params.id || '');
    const existing = await prisma.circuit.findUnique({ where: { id: circuitId } });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Circuit ou voyage introuvable' });
      return;
    }

    const existingImages = getCircuitImages(existing as unknown as CircuitLikeShape);

    await prisma.circuit.delete({ where: { id: circuitId } });
    fallbackCircuitGalleries.delete(circuitId);
    await cleanupRemovedCloudinaryImages(existingImages, []);

    await prisma.auditLog.create({
      data: {
        actorId: req.user!.id,
        action: 'CIRCUIT_DELETED',
        entityType: 'Circuit',
        entityId: circuitId,
        oldValue: {
          title: existing.title,
          destination: existing.destination,
          price: existing.price,
        },
        ipAddress: req.ip || null,
      },
    });

    res.json({ success: true, data: { deletedId: circuitId } });
  } catch (err) {
    next(err);
  }
}

export async function bookCircuit(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const circuitId = String(req.params.id || '');
    const userId = req.user!.id;
    const requestedAllocation =
      req.body?.allocationAmount ?? req.body?.installmentAmount ?? req.body?.amount;
    const formula = req.body?.formula as string | undefined;
    const partySizeInput = (req.body?.partySize ?? req.body?.travelersCount) as number | undefined;
    const targetDeadlineInput = req.body?.targetDeadline as string | undefined;

    if (!circuitId) {
      res.status(400).json({ success: false, message: 'Identifiant de circuit requis' });
      return;
    }

    const result = await prisma.$transaction(
      async (tx) => {
        const [user, circuit, wallet, existingBooking] = await Promise.all([
          tx.user.findUnique({
            where: { id: userId },
            select: { id: true, email: true, role: true },
          }),
          tx.circuit.findUnique({ where: { id: circuitId } }),
          tx.travelWallet.findUnique({ where: { userId } }),
          tx.booking.findFirst({
            where: {
              userId,
              circuitId,
              status: { not: 'CANCELLED' },
            },
            orderBy: { createdAt: 'desc' },
          }),
        ]);

        if (!user || String(user.role).toUpperCase() !== 'CLIENT') {
          throw new Error('Seuls les comptes clients peuvent effectuer une réservation');
        }

        if (!circuit) {
          throw new Error('Circuit ou voyage introuvable');
        }

        if (!wallet) {
          throw new Error('Portefeuille voyage introuvable');
        }

        const circuitLike = circuit as unknown as CircuitLikeShape;
        const regError = validateRegistrationWindow(circuitLike);
        if (regError) {
          throw new Error(regError);
        }

        const targetDeadline = resolveTargetDeadline(
          targetDeadlineInput,
          circuitLike.circuitDate
        );

        const highlights = buildTourHighlights(circuitLike);
        const { agreedPrice, partySize } = resolveBookingPriceAndPartySize(
          circuitLike,
          formula,
          partySizeInput
        );

        const alreadyAllocated = existingBooking ? Number(existingBooking.allocatedAmount ?? 0) : 0;

        const debitAmount =
          requestedAllocation !== undefined &&
          requestedAllocation !== null &&
          requestedAllocation !== ''
            ? Math.round(Number(requestedAllocation))
            : alreadyAllocated === 0
              ? Math.min(FIRST_INSTALLMENT_MIN_XOF, agreedPrice || FIRST_INSTALLMENT_MIN_XOF)
              : Math.max(0, agreedPrice - alreadyAllocated);

        const validationErr = validateInstallmentAmount(debitAmount, agreedPrice, alreadyAllocated);
        if (validationErr) {
          throw new Error(validationErr);
        }

        const agg = await tx.ledgerEntry.aggregate({
          where: { walletId: wallet.id },
          _sum: { amount: true },
        });
        const balance = agg._sum.amount ?? 0;

        if (balance < debitAmount) {
          throw new Error('Solde du portefeuille insuffisant pour cette réservation');
        }

        const hasCapacityLimit =
          highlights.seatsAvailable !== null && highlights.seatsAvailable !== undefined;

        if (!existingBooking && hasCapacityLimit) {
          if (highlights.seatsAvailable! < partySize) {
            throw new Error(
              `Places non disponibles : il ne reste que ${highlights.seatsAvailable} place(s) sur cette offre`
            );
          }

          const decremented = await tx.circuit.updateMany({
            where: {
              id: circuit.id,
              seatsAvailable: { gte: partySize },
            },
            data: {
              seatsAvailable: { decrement: partySize },
            },
          });

          if (decremented.count === 0) {
            throw new Error(
              "Cette offre n'est plus disponible pour le nombre de personnes demandé (places épuisées)"
            );
          }
        }

        const category = resolveOfferCategory(circuitLike);
        const labelPrefix = category === 'TOUR_CIRCUIT' ? 'Circuit touristique' : 'Voyage';
        const nextAllocated = alreadyAllocated + debitAmount;
        const nextStatus = computeStatusFromFunding(nextAllocated, agreedPrice);
        const reference =
          existingBooking?.reference ||
          generateBookingReference(category === 'TOUR_CIRCUIT' ? 'CIRC' : 'VOY');
        const ticketCode =
          nextStatus === 'CONFIRMED' ? generatePickupTicketCode(reference) : null;

        const booking = existingBooking
          ? await tx.booking.update({
              where: { id: existingBooking.id },
              data: {
                agreedPrice: agreedPrice > 0 ? agreedPrice : existingBooking.agreedPrice,
                allocatedAmount: nextAllocated,
                partySize,
                status: nextStatus,
                ...(ticketCode ? { ticketCode } : {}),
                ...(nextStatus === 'CONFIRMED' ? { confirmedById: userId } : {}),
              },
            })
          : await tx.booking.create({
              data: {
                reference,
                user: { connect: { id: userId } },
                circuit: { connect: { id: circuit.id } },
                targetDeadline,
                agreedPrice: agreedPrice > 0 ? agreedPrice : 0,
                allocatedAmount: nextAllocated,
                partySize,
                status: nextStatus,
                ...(ticketCode ? { ticketCode } : {}),
                ...(nextStatus === 'CONFIRMED' ? { confirmedById: userId } : {}),
              },
            });

        const receiptNumber = generateReceiptNumber(
          category === 'TOUR_CIRCUIT' ? 'CIRC-BOOK' : 'VOY-BOOK'
        );

        await Promise.all([
          tx.ledgerEntry.create({
            data: {
              walletId: wallet.id,
              bookingId: booking.id,
              type: 'BOOKING_ALLOCATION',
              amount: -debitAmount,
              receiptNumber,
              note: `${labelPrefix} : ${circuit.title ?? circuit.id} (${partySize} pers.)`,
              createdByUserId: userId,
            },
          }),
          tx.auditLog.create({
            data: {
              actorId: userId,
              action: existingBooking ? 'BOOKING_INSTALLMENT_ADDED' : 'CIRCUIT_BOOKING_CONFIRMED',
              entityType: 'Booking',
              entityId: booking.id,
              newValue: {
                reference,
                ticketCode,
                circuitId: circuit.id,
                category,
                partySize,
                agreedPrice,
                installmentAmount: debitAmount,
                allocatedAmount: nextAllocated,
                targetDeadline: booking.targetDeadline?.toISOString() ?? targetDeadline.toISOString(),
                status: nextStatus,
                receiptNumber,
              },
              ipAddress: req.ip || null,
            },
          }),
        ]);

        return {
          ...booking,
          category,
          offerTypeLabel: labelPrefix,
          partySize,
          installmentAmount: debitAmount,
          remainingAmount: agreedPrice > 0 ? Math.max(0, agreedPrice - nextAllocated) : 0,
          receiptNumber,
          ticketCode,
        };
      },
      {
        maxWait: 10000,
        timeout: 15000,
      }
    );

    res.status(201).json({ success: true, data: result });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: err instanceof Error ? err.message : 'Impossible de réserver cette offre',
    });
  }
}

export async function listAdminBookings(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const categoryParam = String(req.query.category || 'ALL').trim().toUpperCase();
    const statusParam = String(req.query.status || 'ALL').trim().toUpperCase();
    const search = String(req.query.search || '').trim().toLowerCase();

    const bookings = await prisma.booking.findMany({
      where: {
        user: { role: 'CLIENT' },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            role: true,
            profile: {
              select: {
                firstName: true,
                lastName: true,
                clientType: true,
              },
            },
          },
        },
        circuit: true,
        ledgerEntries: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const formatted = bookings
      .filter((b) => String(b.user?.role || '').toUpperCase() === 'CLIENT')
      .map((b) => {
        const enriched = b.circuit
          ? enrichCircuit(b.circuit as unknown as CircuitLikeShape)
          : null;
        return {
          ...b,
          category: enriched?.category ?? 'TRAVEL',
          offerTypeLabel: enriched?.offerTypeLabel ?? 'Voyage',
          featuredTourism: enriched?.featuredTourism ?? false,
          circuit: enriched,
        };
      })
      .filter((item) => {
        if (VALID_OFFER_CATEGORIES.has(categoryParam as OfferCategory)) {
          if (item.category !== categoryParam) return false;
        }
        if (statusParam !== 'ALL' && VALID_BOOKING_STATUSES.has(statusParam)) {
          if (String(item.status || '').toUpperCase() !== statusParam) return false;
        }
        if (!search) return true;
        const fullName = `${item.user?.profile?.firstName || ''} ${item.user?.profile?.lastName || ''}`.toLowerCase();
        const title = (item.circuit?.title || '').toLowerCase();
        const dest = (item.circuit?.destination || '').toLowerCase();
        return (
          (item.user?.email || '').toLowerCase().includes(search) ||
          (item.user?.phone || '').toLowerCase().includes(search) ||
          fullName.includes(search) ||
          title.includes(search) ||
          dest.includes(search) ||
          item.reference.toLowerCase().includes(search) ||
          item.id.toLowerCase().includes(search)
        );
      });

    res.json({ success: true, data: formatted });
  } catch (err) {
    next(err);
  }
}

export async function createAdminBooking(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const {
      userId,
      email,
      circuitId,
      formula,
      partySize,
      allocationAmount,
      targetDeadline: targetDeadlineInput,
      note,
    } = req.body as {
      userId?: string;
      email?: string;
      circuitId?: string;
      formula?: string;
      partySize?: number;
      allocationAmount?: number;
      targetDeadline?: string;
      note?: string;
    };

    if (!circuitId) {
      res.status(400).json({ success: false, message: 'Identifiant de circuit ou voyage requis' });
      return;
    }

    const result = await prisma.$transaction(
      async (tx) => {
        const circuit = await tx.circuit.findUnique({ where: { id: circuitId } });
        if (!circuit) {
          throw new Error('CIRCUIT_NOT_FOUND');
        }

        const circuitLike = circuit as unknown as CircuitLikeShape;
        const targetDeadline = resolveTargetDeadline(
          targetDeadlineInput,
          circuitLike.circuitDate
        );

        const targetUser = userId
          ? await tx.user.findUnique({ where: { id: userId }, include: { profile: true } })
          : email
            ? await tx.user.findUnique({
                where: { email: email.trim().toLowerCase() },
                include: { profile: true },
              })
            : null;

        if (!targetUser || String(targetUser.role).toUpperCase() !== 'CLIENT') {
          throw new Error('CLIENT_NOT_FOUND');
        }

        const highlights = buildTourHighlights(circuitLike);
        const { agreedPrice, partySize: resolvedPartySize } = resolveBookingPriceAndPartySize(
          circuitLike,
          formula,
          partySize
        );

        if (
          highlights.seatsAvailable !== null &&
          highlights.seatsAvailable !== undefined
        ) {
          if (highlights.seatsAvailable < resolvedPartySize) {
            throw new Error('INSUFFICIENT_SEATS');
          }

          const decremented = await tx.circuit.updateMany({
            where: {
              id: circuit.id,
              seatsAvailable: { gte: resolvedPartySize },
            },
            data: {
              seatsAvailable: { decrement: resolvedPartySize },
            },
          });

          if (decremented.count === 0) {
            throw new Error('INSUFFICIENT_SEATS');
          }
        }

        const wallet = await tx.travelWallet.findUnique({ where: { userId: targetUser.id } });
        if (!wallet) {
          throw new Error('WALLET_NOT_FOUND');
        }

        const agg = await tx.ledgerEntry.aggregate({
          where: { walletId: wallet.id },
          _sum: { amount: true },
        });
        const balance = agg._sum.amount ?? 0;

        const debitAmount =
          allocationAmount !== undefined && allocationAmount !== null
            ? Math.round(Number(allocationAmount))
            : agreedPrice;

        if (!Number.isFinite(debitAmount) || debitAmount < 0 || debitAmount > agreedPrice) {
          throw new Error('INVALID_ALLOCATION');
        }

        if (debitAmount > 0 && balance < debitAmount) {
          throw new Error('INSUFFICIENT_BALANCE');
        }

        const reference = generateBookingReference(highlights.featuredTourism ? 'CIRC' : 'VOY');
        const status = computeStatusFromFunding(debitAmount, agreedPrice);
        const ticketCode =
          status === 'CONFIRMED' ? generatePickupTicketCode(reference) : null;

        const booking = await tx.booking.create({
          data: {
            reference,
            user: { connect: { id: targetUser.id } },
            circuit: { connect: { id: circuit.id } },
            partySize: resolvedPartySize,
            agreedPrice,
            allocatedAmount: debitAmount,
            targetDeadline,
            status,
            ...(ticketCode ? { ticketCode } : {}),
            ...(status === 'CONFIRMED' ? { confirmedById: req.user!.id } : {}),
          },
        });

        let receiptNumber: string | null = null;
        if (debitAmount > 0) {
          receiptNumber = generateReceiptNumber(
            highlights.featuredTourism ? 'CIRC-ALLOC' : 'VOY-ALLOC'
          );
          await tx.ledgerEntry.create({
            data: {
              walletId: wallet.id,
              bookingId: booking.id,
              type: 'BOOKING_ALLOCATION',
              amount: -debitAmount,
              receiptNumber,
              note:
                note?.trim() ||
                `${highlights.offerTypeLabel} : ${circuit.title} (${resolvedPartySize} pers.)`,
              createdByUserId: req.user!.id,
            },
          });
        }

        await tx.auditLog.create({
          data: {
            actorId: req.user!.id,
            action: 'ADMIN_BOOKING_CREATED',
            entityType: 'Booking',
            entityId: booking.id,
            newValue: {
              reference,
              ticketCode,
              clientId: targetUser.id,
              clientEmail: targetUser.email,
              circuitId: circuit.id,
              category: highlights.featuredTourism ? 'TOUR_CIRCUIT' : 'TRAVEL',
              partySize: resolvedPartySize,
              agreedPrice,
              allocatedAmount: debitAmount,
              targetDeadline: targetDeadline.toISOString(),
              status,
              receiptNumber,
            },
            ipAddress: req.ip || null,
          },
        });

        return {
          ...booking,
          category: highlights.featuredTourism ? 'TOUR_CIRCUIT' : 'TRAVEL',
          offerTypeLabel: highlights.offerTypeLabel,
          partySize: resolvedPartySize,
          receiptNumber,
          ticketCode,
          user: targetUser,
          circuit: enrichCircuit(circuitLike),
        };
      },
      {
        maxWait: 10000,
        timeout: 15000,
      }
    );

    res.status(201).json({ success: true, data: result });
  } catch (err) {
    if (err instanceof Error) {
      const messages: Record<string, string> = {
        CLIENT_NOT_FOUND: 'Client introuvable ou rôle non autorisé',
        CIRCUIT_NOT_FOUND: 'Circuit touristique ou voyage introuvable',
        INSUFFICIENT_SEATS:
          "Nombre de places disponibles insuffisant : cette offre n'est plus disponible pour ce nombre de personnes",
        WALLET_NOT_FOUND: 'Portefeuille client introuvable',
        INVALID_ALLOCATION: "Montant d'affectation invalide",
        INSUFFICIENT_BALANCE: 'Solde disponible insuffisant sur le portefeuille client',
        INVALID_DEADLINE: "Date d'échéance invalide",
        DEADLINE_TOO_FAR: "L'échéance ne peut pas dépasser 2 ans",
      };
      if (messages[err.message]) {
        res.status(400).json({ success: false, message: messages[err.message] });
        return;
      }
    }
    next(err);
  }
}

export async function updateAdminBooking(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const bookingId = String(req.params.id || '');
    const { status, additionalAllocation, cancelledReason, note } = req.body as {
      status?: string;
      additionalAllocation?: number;
      cancelledReason?: string | null;
      note?: string;
    };

    const result = await prisma.$transaction(
      async (tx) => {
        const existing = await tx.booking.findUnique({
          where: { id: bookingId },
          include: {
            user: { select: { id: true, email: true, role: true } },
            circuit: true,
          },
        });

        if (!existing || String(existing.user?.role || '').toUpperCase() !== 'CLIENT') {
          throw new Error('BOOKING_NOT_FOUND');
        }

        let nextAllocated = Number(existing.allocatedAmount ?? 0);
        const agreedPrice = Number(existing.agreedPrice ?? existing.circuit?.price ?? 0);
        let receiptNumber: string | null = null;
        let refundReceiptNumber: string | null = null;

        if (additionalAllocation !== undefined && additionalAllocation !== null) {
          const extra = Math.round(Number(additionalAllocation));
          if (!Number.isFinite(extra) || extra <= 0) {
            throw new Error('INVALID_ALLOCATION');
          }
          if (agreedPrice > 0 && nextAllocated + extra > agreedPrice) {
            throw new Error('EXCEEDS_AGREED_PRICE');
          }

          const wallet = await tx.travelWallet.findUnique({ where: { userId: existing.userId } });
          if (!wallet) {
            throw new Error('WALLET_NOT_FOUND');
          }

          const agg = await tx.ledgerEntry.aggregate({
            where: { walletId: wallet.id },
            _sum: { amount: true },
          });
          const balance = agg._sum.amount ?? 0;
          if (balance < extra) {
            throw new Error('INSUFFICIENT_BALANCE');
          }

          receiptNumber = generateReceiptNumber('ALLOC-ADD');
          await tx.ledgerEntry.create({
            data: {
              walletId: wallet.id,
              bookingId: existing.id,
              type: 'BOOKING_ALLOCATION',
              amount: -extra,
              receiptNumber,
              note:
                note?.trim() ||
                `Complément d'affectation réservation : ${existing.circuit?.title ?? existing.id}`,
              createdByUserId: req.user!.id,
            },
          });

          nextAllocated += extra;
        }

        let nextStatus = existing.status;
        if (status) {
          const normalized = String(status).trim().toUpperCase();
          if (!VALID_BOOKING_STATUSES.has(normalized)) {
            throw new Error('INVALID_STATUS');
          }
          nextStatus = normalized as BookingStatus;
        } else if (additionalAllocation !== undefined && additionalAllocation !== null) {
          nextStatus = computeStatusFromFunding(nextAllocated, agreedPrice);
        }

        if (
          nextStatus === 'CANCELLED' &&
          existing.status !== 'CANCELLED' &&
          nextAllocated > 0
        ) {
          const wallet = await tx.travelWallet.findUnique({ where: { userId: existing.userId } });
          if (wallet) {
            refundReceiptNumber = generateReceiptNumber('REFUND-BOOK');
            await tx.ledgerEntry.create({
              data: {
                walletId: wallet.id,
                bookingId: existing.id,
                type: 'REFUND_OUT',
                amount: nextAllocated,
                receiptNumber: refundReceiptNumber,
                note:
                  note?.trim() ||
                  `Remboursement réservation annulée : ${existing.circuit?.title ?? existing.reference}`,
                createdByUserId: req.user!.id,
              },
            });
          }

          const existingParty = Number(existing.partySize ?? 1);
          if (
            existing.circuit &&
            existing.circuit.seatsAvailable !== null &&
            existing.circuit.seatsAvailable !== undefined
          ) {
            await tx.circuit.update({
              where: { id: existing.circuit.id },
              data: {
                seatsAvailable: { increment: Math.max(1, existingParty) },
              },
            });
          }

          nextAllocated = 0;
        }

        const ticketCode =
          nextStatus === 'CONFIRMED'
            ? existing.ticketCode || generatePickupTicketCode(existing.reference)
            : null;

        const updated = await tx.booking.update({
          where: { id: existing.id },
          data: {
            allocatedAmount: nextAllocated,
            status: nextStatus,
            ...(ticketCode ? { ticketCode } : {}),
            ...(cancelledReason !== undefined ? { cancelledReason: cancelledReason?.trim() || null } : {}),
            ...(nextStatus === 'CONFIRMED' ? { confirmedById: req.user!.id } : {}),
          },
          include: {
            user: {
              select: {
                id: true,
                email: true,
                phone: true,
                role: true,
                profile: true,
              },
            },
            circuit: true,
            ledgerEntries: { orderBy: { createdAt: 'desc' } },
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: req.user!.id,
            action: 'BOOKING_UPDATED',
            entityType: 'Booking',
            entityId: existing.id,
            oldValue: {
              status: existing.status,
              allocatedAmount: existing.allocatedAmount,
            },
            newValue: {
              status: updated.status,
              allocatedAmount: updated.allocatedAmount,
              ticketCode,
              receiptNumber,
              refundReceiptNumber,
            },
            ipAddress: req.ip || null,
          },
        });

        return {
          ...updated,
          ticketCode,
          category: updated.circuit
            ? resolveOfferCategory(updated.circuit as unknown as CircuitLikeShape)
            : 'TRAVEL',
          offerTypeLabel: updated.circuit
            ? buildTourHighlights(updated.circuit as unknown as CircuitLikeShape).offerTypeLabel
            : 'Voyage',
          circuit: updated.circuit
            ? enrichCircuit(updated.circuit as unknown as CircuitLikeShape)
            : null,
          receiptNumber: refundReceiptNumber || receiptNumber,
          refundReceiptNumber,
        };
      },
      {
        maxWait: 10000,
        timeout: 15000,
      }
    );

    res.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof Error) {
      const messages: Record<string, string> = {
        BOOKING_NOT_FOUND: 'Réservation client introuvable',
        INVALID_ALLOCATION: "Montant d'affectation invalide",
        EXCEEDS_AGREED_PRICE: 'Le montant affecté dépasse le prix validé par l’agence',
        WALLET_NOT_FOUND: 'Portefeuille client introuvable',
        INSUFFICIENT_BALANCE: 'Solde disponible insuffisant sur le portefeuille client',
        INVALID_STATUS: 'Statut de réservation invalide',
      };
      if (messages[err.message]) {
        res.status(400).json({ success: false, message: messages[err.message] });
        return;
      }
    }
    next(err);
  }
}

export async function getCircuitDetail(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const circuitId = String(req.params.id || '');
    if (!circuitId) {
      res.status(400).json({ success: false, message: 'Identifiant requis' });
      return;
    }

    const userId = req.user?.id;

    const [circuit, contributorsGroup, reactions] = await Promise.all([
      prisma.circuit.findUnique({ where: { id: circuitId } }),
      prisma.booking.groupBy({
        by: ['userId'],
        where: {
          circuitId,
          status: { not: 'CANCELLED' },
          allocatedAmount: { gt: 0 },
        },
      }),
      getUserReactionMaps(userId),
    ]);

    if (!circuit) {
      res.status(404).json({ success: false, message: 'Voyage ou circuit introuvable' });
      return;
    }

    const contributorsCount = contributorsGroup.length;
    const baseData = enrichCircuit(circuit as unknown as CircuitLikeShape, {
      isLiked: reactions.likedIds.has(circuitId),
      isFavorited: reactions.favoriteIds.has(circuitId),
      likesCount: reactions.likeCounts.get(circuitId) ?? Number(circuit.likesCount ?? 0),
      favoritesCount: reactions.favoriteCounts.get(circuitId) ?? 0,
    });

    res.json({
      success: true,
      data: {
        ...baseData,
        contributorsCount,
        payersCount: contributorsCount,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getMyCircuitBooking(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const circuitId = String(req.params.id || '');
    const userId = req.user!.id;

    if (!circuitId) {
      res.status(400).json({ success: false, message: 'Identifiant de circuit requis' });
      return;
    }

    const [circuit, booking, contributorsGroup] = await Promise.all([
      prisma.circuit.findUnique({ where: { id: circuitId } }),
      prisma.booking.findFirst({
        where: {
          userId,
          circuitId,
          status: { not: 'CANCELLED' },
        },
        orderBy: { createdAt: 'desc' },
        include: {
          ledgerEntries: {
            where: {
              type: 'BOOKING_ALLOCATION',
            },
            orderBy: { createdAt: 'desc' },
          },
        },
      }),
      prisma.booking.groupBy({
        by: ['userId'],
        where: {
          circuitId,
          status: { not: 'CANCELLED' },
          allocatedAmount: { gt: 0 },
        },
      }),
    ]);

    if (!circuit) {
      res.status(404).json({ success: false, message: 'Voyage ou circuit introuvable' });
      return;
    }

    const contributorsCount = contributorsGroup.length;

    if (!booking) {
      res.json({
        success: true,
        data: {
          booking: null,
          allocatedAmount: 0,
          paidAmount: 0,
          installments: [],
          contributorsCount,
        },
      });
      return;
    }

    const installments = (booking.ledgerEntries || []).map((entry) => ({
      id: entry.id,
      amount: Math.abs(Number(entry.amount || 0)),
      createdAt: entry.createdAt.toISOString(),
      note: entry.note || undefined,
      receiptNumber: entry.receiptNumber || undefined,
    }));

    const sumFromEntries = installments.reduce((acc, item) => acc + item.amount, 0);
    const allocatedAmount = Math.max(
      Number(booking.allocatedAmount || 0),
      sumFromEntries
    );
    const agreedPrice = Number(booking.agreedPrice || circuit.price || 0);
    const remainingAmount =
      agreedPrice > 0 ? Math.max(0, agreedPrice - allocatedAmount) : 0;
    const progressPercent =
      agreedPrice > 0
        ? Math.min(100, Math.max(0, Math.round((allocatedAmount / agreedPrice) * 100)))
        : 0;

    res.json({
      success: true,
      data: {
        ...booking,
        booking,
        allocatedAmount,
        paidAmount: allocatedAmount,
        remainingAmount,
        progressPercent,
        installments,
        contributorsCount,
      },
    });
  } catch (err) {
    next(err);
  }
}
