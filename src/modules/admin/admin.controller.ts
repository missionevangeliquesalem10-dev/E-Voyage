import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type {
  AccountStatus,
  LedgerEntryType,
  PaymentStatus,
  Prisma,
  UserRole,
} from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import type { AuthenticatedRequest } from '../../middlewares/auth.middleware.js';
import { MIN_DEPOSIT_XOF } from '../wallet/wallet.service.js';

const OPENING_FEE_XOF = 30000;
const PENALTY_FEE_XOF = 40000;
const SIX_MONTHS_MS = 183 * 24 * 60 * 60 * 1000;

const STAFF_ROLES: ReadonlySet<string> = new Set([
  'SUPER_ADMIN',
  'COMMERCIAL_AGENT',
  'DOCUMENT_AGENT',
  'CIRCUIT_MANAGER',
  'SUPPORT',
]);

const VALID_LEDGER_TYPES: ReadonlySet<string> = new Set([
  'DEPOSIT_CASH',
  'DEPOSIT_ONLINE',
  'BOOKING_ALLOCATION',
  'OPENING_FEE',
  'PROJECT_TRANSFER',
  'PENALTY_FEE',
  'REFUND_OUT',
  'ADJUSTMENT',
]);

const VALID_PAYMENT_STATUSES: ReadonlySet<string> = new Set([
  'INITIATED',
  'PENDING',
  'CONFIRMED',
  'FAILED',
  'EXPIRED',
  'REFUNDED',
]);

export type PermissionKey =
  | 'VIEW_WALLET'
  | 'MANAGE_WALLET_DEPOSITS'
  | 'VIEW_CIRCUITS'
  | 'MANAGE_CIRCUITS'
  | 'VIEW_BOOKINGS'
  | 'MANAGE_BOOKINGS'
  | 'VIEW_CASES'
  | 'MANAGE_CASES'
  | 'PROCESS_WITHDRAWALS'
  | 'VIEW_SUPPORT'
  | 'REPLY_SUPPORT'
  | 'VIEW_ADS'
  | 'MANAGE_ADS'
  | 'MANAGE_TEAM_PERMISSIONS';

export interface StaffPermissionRecord {
  userId: string;
  grantedPermissions: PermissionKey[];
  revokedPermissions: PermissionKey[];
  assignedTasks: string[];
  updatedAt: string;
}

export type AdPlacementType =
  | 'HOME_BANNER'
  | 'TOURISM_SPOTLIGHT'
  | 'WALLET_PROMO'
  | 'POPUP_MODAL';

export interface MobileAdRecord {
  id: string;
  title: string;
  subtitle?: string | null;
  imageUrl: string;
  placement: AdPlacementType | string;
  targetUrl?: string | null;
  isActive: boolean;
  priority: number;
  startsAt?: string | null;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

const ALL_PERMISSIONS: PermissionKey[] = [
  'VIEW_WALLET',
  'MANAGE_WALLET_DEPOSITS',
  'VIEW_CIRCUITS',
  'MANAGE_CIRCUITS',
  'VIEW_BOOKINGS',
  'MANAGE_BOOKINGS',
  'VIEW_CASES',
  'MANAGE_CASES',
  'PROCESS_WITHDRAWALS',
  'VIEW_SUPPORT',
  'REPLY_SUPPORT',
  'VIEW_ADS',
  'MANAGE_ADS',
  'MANAGE_TEAM_PERMISSIONS',
];

const ROLE_DEFAULT_PERMISSIONS: Record<string, PermissionKey[]> = {
  SUPER_ADMIN: [...ALL_PERMISSIONS],
  COMMERCIAL_AGENT: ['VIEW_CIRCUITS', 'VIEW_BOOKINGS', 'MANAGE_BOOKINGS', 'VIEW_CASES', 'VIEW_ADS'],
  DOCUMENT_AGENT: ['VIEW_CASES', 'MANAGE_CASES', 'PROCESS_WITHDRAWALS', 'VIEW_SUPPORT'],
  CIRCUIT_MANAGER: ['VIEW_CIRCUITS', 'MANAGE_CIRCUITS', 'VIEW_BOOKINGS', 'VIEW_ADS', 'MANAGE_ADS'],
  SUPPORT: ['VIEW_SUPPORT', 'REPLY_SUPPORT', 'VIEW_CASES', 'VIEW_BOOKINGS'],
};

const memoryTeamPermissions = new Map<string, StaffPermissionRecord>();
const memoryMobileAds = new Map<string, MobileAdRecord>();

export function isClientAccount(role: UserRole | string | null | undefined): boolean {
  const normalized = String(role || '').trim().toUpperCase();
  return normalized === 'CLIENT' && !STAFF_ROLES.has(normalized);
}

function generateReceiptNumber(prefix: string) {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

function hasSixMonthsSeniority(firstDepositAt: Date | null | undefined, now = new Date()) {
  if (!firstDepositAt) return false;
  return now.getTime() - new Date(firstDepositAt).getTime() >= SIX_MONTHS_MS;
}

function getDynamicDelegates() {
  const p = prisma as unknown as {
    teamPermission?: {
      findMany: (args?: unknown) => Promise<StaffPermissionRecord[]>;
      findUnique: (args: unknown) => Promise<StaffPermissionRecord | null>;
      upsert: (args: unknown) => Promise<StaffPermissionRecord>;
    };
    mobileAd?: {
      findMany: (args?: unknown) => Promise<MobileAdRecord[]>;
      findUnique: (args?: unknown) => Promise<MobileAdRecord | null>;
      create: (args: unknown) => Promise<MobileAdRecord>;
      update: (args: unknown) => Promise<MobileAdRecord>;
      delete: (args: unknown) => Promise<MobileAdRecord>;
    };
    circuitLike?: {
      count: (args?: unknown) => Promise<number>;
    };
    circuitFavorite?: {
      count: (args?: unknown) => Promise<number>;
    };
    circuitReview?: {
      count: (args?: unknown) => Promise<number>;
      aggregate: (args?: unknown) => Promise<{ _avg?: { rating?: number | null } }>;
    };
  };
  return {
    teamPermission: p.teamPermission,
    mobileAd: p.mobileAd,
    circuitLike: p.circuitLike,
    circuitFavorite: p.circuitFavorite,
    circuitReview: p.circuitReview,
  };
}

export async function getStaffPermissionRecord(userId: string): Promise<StaffPermissionRecord> {
  const { teamPermission } = getDynamicDelegates();
  if (teamPermission) {
    const found = await teamPermission.findUnique({ where: { userId } });
    if (found) {
      return {
        userId: found.userId,
        grantedPermissions: Array.isArray(found.grantedPermissions) ? found.grantedPermissions : [],
        revokedPermissions: Array.isArray(found.revokedPermissions) ? found.revokedPermissions : [],
        assignedTasks: Array.isArray(found.assignedTasks) ? found.assignedTasks : [],
        updatedAt: found.updatedAt || new Date().toISOString(),
      };
    }
  }

  return (
    memoryTeamPermissions.get(userId) || {
      userId,
      grantedPermissions: [],
      revokedPermissions: [],
      assignedTasks: [],
      updatedAt: new Date().toISOString(),
    }
  );
}

export async function evaluateStaffPermission(
  userId: string,
  role: string | null | undefined,
  permission: PermissionKey
): Promise<boolean> {
  const upperRole = String(role || '').trim().toUpperCase();
  if (upperRole === 'SUPER_ADMIN') return true;
  if (!STAFF_ROLES.has(upperRole)) return false;

  const record = await getStaffPermissionRecord(userId);
  const allowed = new Set<PermissionKey>(ROLE_DEFAULT_PERMISSIONS[upperRole] || []);
  for (const g of record.grantedPermissions) allowed.add(g);
  for (const r of record.revokedPermissions) allowed.delete(r);
  return allowed.has(permission);
}

function getCloudinaryConfigStatus() {
  const hasCloudinaryUrl = Boolean(process.env.CLOUDINARY_URL && process.env.CLOUDINARY_URL.trim());
  const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = String(process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = String(process.env.CLOUDINARY_API_SECRET || '').trim();

  const configured = hasCloudinaryUrl || Boolean(cloudName && apiKey && apiSecret);
  return {
    provider: 'cloudinary',
    configured,
    cloudName: cloudName || (hasCloudinaryUrl ? 'configured_via_url' : null),
  };
}

export async function getAdminSystemStatus(
  _req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    let dbConnected = false;
    try {
      await prisma.$queryRaw`SELECT 1`;
      dbConnected = true;
    } catch {
      dbConnected = false;
    }

    const cloudinary = getCloudinaryConfigStatus();

    res.json({
      success: true,
      data: {
        appActive: true,
        service: 'bolou-hk-api',
        environment: process.env.NODE_ENV || 'development',
        database: {
          connected: dbConnected,
          provider: 'postgresql-supabase',
        },
        storage: cloudinary,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Retourne la liste des utilisateurs clients (comptes créés sur l'application mobile).
 * Supporte : ?search=..., ?status=..., ?limit=50, ?offset=0
 */
export async function getAdminClients(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const search = String(req.query.search || '').trim();
    const statusFilter = String(req.query.status || '').trim().toUpperCase();
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const where: Prisma.UserWhereInput = {
      role: 'CLIENT' as UserRole,
    };

    if (statusFilter && statusFilter !== 'ALL') {
      where.status = statusFilter as AccountStatus;
    }

    if (search) {
      where.OR = [
        { email: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } },
        {
          profile: {
            is: {
              OR: [
                { firstName: { contains: search, mode: 'insensitive' } },
                { lastName: { contains: search, mode: 'insensitive' } },
              ],
            },
          },
        },
      ];
    }

    const [totalCount, clients, wallets] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
        select: {
          id: true,
          email: true,
          phone: true,
          role: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          profile: {
            select: {
              firstName: true,
              lastName: true,
              clientType: true,
            },
          },
          _count: {
            select: {
              bookings: true,
              adminCases: true,
            },
          },
        },
      }),
      prisma.travelWallet.findMany({
        where: {
          user: { role: 'CLIENT' },
        },
        select: {
          userId: true,
          currency: true,
          firstDepositAt: true,
          ledgerEntries: {
            select: { amount: true },
          },
        },
      }),
    ]);

    const walletByUserId = new Map<
      string,
      {
        currency: string;
        balance: number;
        firstDepositAt: Date | null;
      }
    >();

    for (const w of wallets) {
      const balance = w.ledgerEntries.reduce((sum, entry) => sum + entry.amount, 0);
      walletByUserId.set(w.userId, {
        currency: w.currency,
        balance,
        firstDepositAt: w.firstDepositAt,
      });
    }

    const formattedClients = clients
      .filter((u) => isClientAccount(u.role))
      .map((u) => {
        const walletInfo = walletByUserId.get(u.id) || null;
        const firstName = u.profile?.firstName || '';
        const lastName = u.profile?.lastName || '';
        const fullName = `${firstName} ${lastName}`.trim() || null;

        return {
          id: u.id,
          email: u.email,
          phone: u.phone,
          role: u.role,
          status: u.status,
          fullName,
          profile: u.profile,
          wallet: walletInfo,
          counts: {
            bookings: u._count.bookings,
            adminCases: u._count.adminCases,
          },
          createdAt: u.createdAt,
          updatedAt: u.updatedAt,
        };
      });

    res.json({
      success: true,
      data: {
        total: totalCount,
        limit,
        offset,
        clients: formattedClients,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminTeamPermissions(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    const upperRole = String(actor.role || '').trim().toUpperCase();
    const canManage =
      upperRole === 'SUPER_ADMIN' ||
      (await evaluateStaffPermission(actor.id, actor.role, 'MANAGE_TEAM_PERMISSIONS'));

    if (!canManage) {
      res.status(403).json({
        success: false,
        message: 'Accès réservé à SUPER_ADMIN ou aux membres autorisés à gérer l’équipe',
      });
      return;
    }

    const staffUsers = await prisma.user.findMany({
      where: {
        role: { in: Array.from(STAFF_ROLES) as UserRole[] },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        email: true,
        phone: true,
        role: true,
        status: true,
        profile: {
          select: {
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    const enriched = await Promise.all(
      staffUsers.map(async (member) => {
        const perm = await getStaffPermissionRecord(member.id);
        return {
          ...member,
          grantedPermissions: perm.grantedPermissions,
          revokedPermissions: perm.revokedPermissions,
          assignedTasks: perm.assignedTasks,
          permissionsUpdatedAt: perm.updatedAt,
        };
      })
    );

    res.json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminTeamPermissions(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    const upperRole = String(actor.role || '').trim().toUpperCase();
    const canManage =
      upperRole === 'SUPER_ADMIN' ||
      (await evaluateStaffPermission(actor.id, actor.role, 'MANAGE_TEAM_PERMISSIONS'));

    if (!canManage) {
      res.status(403).json({
        success: false,
        message: 'Seul SUPER_ADMIN (ou un gestionnaire autorisé) peut modifier les permissions',
      });
      return;
    }

    const targetUserId = String(req.params.id || '');
    const targetUser = await prisma.user.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        email: true,
        phone: true,
        role: true,
        status: true,
        profile: { select: { firstName: true, lastName: true } },
      },
    });

    if (!targetUser || !STAFF_ROLES.has(String(targetUser.role).toUpperCase())) {
      res.status(404).json({ success: false, message: 'Membre du personnel introuvable' });
      return;
    }

    const { grantedPermissions, revokedPermissions, assignedTasks } = req.body as {
      grantedPermissions?: PermissionKey[];
      revokedPermissions?: PermissionKey[];
      assignedTasks?: string[];
    };

    const validSet = new Set<PermissionKey>(ALL_PERMISSIONS);
    const cleanGranted = Array.from(
      new Set((grantedPermissions || []).filter((k) => validSet.has(k)))
    );
    const cleanRevoked = Array.from(
      new Set((revokedPermissions || []).filter((k) => validSet.has(k)))
    );
    const cleanTasks = Array.from(
      new Set((assignedTasks || []).map((t) => String(t).trim()).filter(Boolean))
    );

    const record: StaffPermissionRecord = {
      userId: targetUser.id,
      grantedPermissions: cleanGranted,
      revokedPermissions: cleanRevoked,
      assignedTasks: cleanTasks,
      updatedAt: new Date().toISOString(),
    };

    const { teamPermission } = getDynamicDelegates();
    if (teamPermission) {
      await teamPermission.upsert({
        where: { userId: targetUser.id },
        update: {
          grantedPermissions: cleanGranted,
          revokedPermissions: cleanRevoked,
          assignedTasks: cleanTasks,
        },
        create: {
          userId: targetUser.id,
          grantedPermissions: cleanGranted,
          revokedPermissions: cleanRevoked,
          assignedTasks: cleanTasks,
        },
      });
    } else {
      memoryTeamPermissions.set(targetUser.id, record);
    }

    await prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action: 'TEAM_PERMISSIONS_UPDATED',
        entityType: 'User',
        entityId: targetUser.id,
        newValue: {
          targetEmail: targetUser.email,
          targetRole: targetUser.role,
          grantedPermissions: cleanGranted,
          revokedPermissions: cleanRevoked,
          assignedTasks: cleanTasks,
        },
        ipAddress: req.ip || null,
      },
    });

    res.json({
      success: true,
      data: {
        ...targetUser,
        grantedPermissions: cleanGranted,
        revokedPermissions: cleanRevoked,
        assignedTasks: cleanTasks,
        permissionsUpdatedAt: record.updatedAt,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminAds(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const actor = req.user!;
    const allowed =
      String(actor.role).toUpperCase() === 'SUPER_ADMIN' ||
      (await evaluateStaffPermission(actor.id, actor.role, 'VIEW_ADS')) ||
      (await evaluateStaffPermission(actor.id, actor.role, 'MANAGE_ADS'));

    if (!allowed) {
      res.status(403).json({ success: false, message: 'Accès aux publicités non autorisé' });
      return;
    }

    const { mobileAd } = getDynamicDelegates();
    const list = mobileAd
      ? await mobileAd.findMany({ orderBy: [{ priority: 'asc' }, { createdAt: 'desc' }] })
      : Array.from(memoryMobileAds.values()).sort(
          (a, b) => a.priority - b.priority || b.createdAt.localeCompare(a.createdAt)
        );

    res.json({ success: true, data: list });
  } catch (err) {
    next(err);
  }
}

export async function createAdminAd(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const actor = req.user!;
    const allowed =
      String(actor.role).toUpperCase() === 'SUPER_ADMIN' ||
      (await evaluateStaffPermission(actor.id, actor.role, 'MANAGE_ADS'));

    if (!allowed) {
      res.status(403).json({
        success: false,
        message: 'Permission MANAGE_ADS requise pour publier une publicité',
      });
      return;
    }

    const {
      title,
      subtitle,
      imageUrl,
      placement,
      targetUrl,
      priority,
      isActive,
      startsAt,
      expiresAt,
    } = req.body as {
      title?: string;
      subtitle?: string | null;
      imageUrl?: string;
      placement?: AdPlacementType | string;
      targetUrl?: string | null;
      priority?: number;
      isActive?: boolean;
      startsAt?: string | null;
      expiresAt?: string | null;
    };

    if (!title?.trim() || !imageUrl?.trim()) {
      res.status(400).json({
        success: false,
        message: 'Le titre et l’URL de l’image sont obligatoires',
      });
      return;
    }

    const now = new Date().toISOString();
    const record: MobileAdRecord = {
      id: crypto.randomUUID(),
      title: title.trim(),
      subtitle: subtitle?.trim() || null,
      imageUrl: imageUrl.trim(),
      placement: String(placement || 'HOME_BANNER').trim().toUpperCase(),
      targetUrl: targetUrl?.trim() || null,
      isActive: isActive !== false,
      priority: Math.max(1, Math.round(Number(priority) || 1)),
      startsAt: startsAt ? new Date(startsAt).toISOString() : null,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      createdAt: now,
      updatedAt: now,
    };

    const { mobileAd } = getDynamicDelegates();
    if (mobileAd) {
      await mobileAd.create({ data: record });
    } else {
      memoryMobileAds.set(record.id, record);
    }

    await prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action: 'MOBILE_AD_CREATED',
        entityType: 'MobileAd',
        entityId: record.id,
        newValue: {
          title: record.title,
          placement: record.placement,
          isActive: record.isActive,
          startsAt: record.startsAt,
          expiresAt: record.expiresAt,
        },
        ipAddress: req.ip || null,
      },
    });

    res.status(201).json({ success: true, data: record });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminAd(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const actor = req.user!;
    const allowed =
      String(actor.role).toUpperCase() === 'SUPER_ADMIN' ||
      (await evaluateStaffPermission(actor.id, actor.role, 'MANAGE_ADS'));

    if (!allowed) {
      res.status(403).json({
        success: false,
        message: 'Permission MANAGE_ADS requise pour modifier une publicité',
      });
      return;
    }

    const adId = String(req.params.id || '');
    const { mobileAd } = getDynamicDelegates();
    const existing = mobileAd
      ? await mobileAd.findUnique({ where: { id: adId } })
      : memoryMobileAds.get(adId) || null;

    if (!existing) {
      res.status(404).json({ success: false, message: 'Publicité introuvable' });
      return;
    }

    const body = req.body as Partial<MobileAdRecord>;
    const updated: MobileAdRecord = {
      ...existing,
      ...(body.title !== undefined ? { title: String(body.title).trim() } : {}),
      ...(body.subtitle !== undefined ? { subtitle: body.subtitle?.trim() || null } : {}),
      ...(body.imageUrl !== undefined ? { imageUrl: String(body.imageUrl).trim() } : {}),
      ...(body.placement !== undefined
        ? { placement: String(body.placement).trim().toUpperCase() }
        : {}),
      ...(body.targetUrl !== undefined ? { targetUrl: body.targetUrl?.trim() || null } : {}),
      ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
      ...(body.priority !== undefined
        ? { priority: Math.max(1, Math.round(Number(body.priority) || 1)) }
        : {}),
      ...(body.startsAt !== undefined
        ? { startsAt: body.startsAt ? new Date(body.startsAt).toISOString() : null }
        : {}),
      ...(body.expiresAt !== undefined
        ? { expiresAt: body.expiresAt ? new Date(body.expiresAt).toISOString() : null }
        : {}),
      updatedAt: new Date().toISOString(),
    };

    if (mobileAd) {
      await mobileAd.update({ where: { id: adId }, data: updated });
    } else {
      memoryMobileAds.set(adId, updated);
    }

    await prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action: 'MOBILE_AD_UPDATED',
        entityType: 'MobileAd',
        entityId: adId,
        newValue: {
          title: updated.title,
          placement: updated.placement,
          isActive: updated.isActive,
          expiresAt: updated.expiresAt,
        },
        ipAddress: req.ip || null,
      },
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminAd(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const actor = req.user!;
    const allowed =
      String(actor.role).toUpperCase() === 'SUPER_ADMIN' ||
      (await evaluateStaffPermission(actor.id, actor.role, 'MANAGE_ADS'));

    if (!allowed) {
      res.status(403).json({
        success: false,
        message: 'Permission MANAGE_ADS requise pour supprimer une publicité',
      });
      return;
    }

    const adId = String(req.params.id || '');
    const { mobileAd } = getDynamicDelegates();
    const existing = mobileAd
      ? await mobileAd.findUnique({ where: { id: adId } })
      : memoryMobileAds.get(adId) || null;

    if (!existing) {
      res.status(404).json({ success: false, message: 'Publicité introuvable' });
      return;
    }

    if (mobileAd) {
      await mobileAd.delete({ where: { id: adId } });
    } else {
      memoryMobileAds.delete(adId);
    }

    await prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action: 'MOBILE_AD_DELETED',
        entityType: 'MobileAd',
        entityId: adId,
        oldValue: { title: existing.title, placement: existing.placement },
        ipAddress: req.ip || null,
      },
    });

    res.json({ success: true, data: { deletedId: adId } });
  } catch (err) {
    next(err);
  }
}

/**
 * Endpoint consommé par l'application mobile : retourne uniquement les publicités actives,
 * dans leur période de validité (supprimées/exclues automatiquement dès que expiresAt est passé).
 */
export async function getActiveMobileAds(req: Request, res: Response, next: NextFunction) {
  try {
    const placementFilter = String(req.query.placement || '').trim().toUpperCase();
    const nowMs = Date.now();

    const { mobileAd } = getDynamicDelegates();
    const allAds = mobileAd
      ? await mobileAd.findMany({ orderBy: [{ priority: 'asc' }, { createdAt: 'desc' }] })
      : Array.from(memoryMobileAds.values());

    if (mobileAd) {
      for (const ad of allAds) {
        if (ad.expiresAt && new Date(ad.expiresAt).getTime() <= nowMs) {
          await mobileAd.delete({ where: { id: ad.id } }).catch(() => {});
        }
      }
    } else {
      for (const [id, ad] of memoryMobileAds.entries()) {
        if (ad.expiresAt && new Date(ad.expiresAt).getTime() <= nowMs) {
          memoryMobileAds.delete(id);
        }
      }
    }

    const activeAds = allAds
      .filter((ad) => {
        if (!ad.isActive) return false;
        if (ad.startsAt && new Date(ad.startsAt).getTime() > nowMs) return false;
        if (ad.expiresAt && new Date(ad.expiresAt).getTime() <= nowMs) return false;
        if (placementFilter && String(ad.placement).toUpperCase() !== placementFilter) return false;
        return true;
      })
      .sort((a, b) => a.priority - b.priority || b.createdAt.localeCompare(a.createdAt));

    res.json({
      success: true,
      data: {
        all: activeAds,
        popups: activeAds.filter((a) => String(a.placement).toUpperCase() === 'POPUP_MODAL'),
        banners: activeAds.filter((a) => String(a.placement).toUpperCase() !== 'POPUP_MODAL'),
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminOverview(_req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const { circuitLike, circuitFavorite, circuitReview } = getDynamicDelegates();

    const [
      clientsCount,
      totalAccountsCount,
      casesCount,
      bookingsCount,
      circuitsCount,
      recentEntriesRaw,
      allCircuits,
      likesCount,
      favoritesCount,
      reviewsCount,
      reviewAvgAgg,
    ] = await Promise.all([
      prisma.user.count({
        where: { role: 'CLIENT' },
      }),
      prisma.user.count(),
      prisma.adminCase.count({
        where: { user: { role: 'CLIENT' } },
      }),
      prisma.booking.count({
        where: { user: { role: 'CLIENT' } },
      }),
      prisma.circuit.count(),
      prisma.ledgerEntry.findMany({
        where: {
          wallet: {
            user: { role: 'CLIENT' },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 40,
        include: {
          wallet: {
            select: {
              currency: true,
              user: {
                select: {
                  id: true,
                  email: true,
                  phone: true,
                  profile: {
                    select: {
                      firstName: true,
                      lastName: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.circuit.findMany({
        select: {
          id: true,
          title: true,
          destination: true,
          category: true,
          status: true,
          price: true,
        },
      }),
      circuitLike ? circuitLike.count().catch(() => 0) : Promise.resolve(0),
      circuitFavorite ? circuitFavorite.count().catch(() => 0) : Promise.resolve(0),
      circuitReview ? circuitReview.count().catch(() => 0) : Promise.resolve(0),
      circuitReview
        ? circuitReview.aggregate({ _avg: { rating: true } }).catch(() => ({ _avg: { rating: 0 } }))
        : Promise.resolve({ _avg: { rating: 0 } }),
    ]);

    const categoryBreakdown: Record<string, number> = {
      TOUR_CIRCUIT: 0,
      TRAVEL: 0,
      HOTEL_STAY: 0,
      TRAVEL_PACKAGE: 0,
      TICKETING_TRANSPORT: 0,
      ACTIVITY_EXCURSION: 0,
    };

    for (const c of allCircuits) {
      const cat = String(c.category || 'TOUR_CIRCUIT');
      categoryBreakdown[cat] = (categoryBreakdown[cat] || 0) + 1;
    }

    const recentEntries = recentEntriesRaw.map((entry) => {
      const u = entry.wallet?.user;
      const fullName = `${u?.profile?.firstName || ''} ${u?.profile?.lastName || ''}`.trim() || null;
      return {
        id: entry.id,
        walletId: entry.walletId,
        bookingId: entry.bookingId,
        adminCaseId: entry.adminCaseId,
        type: entry.type,
        amount: entry.amount,
        currency: entry.wallet?.currency || 'XOF',
        receiptNumber: entry.receiptNumber,
        note: entry.note,
        createdAt: entry.createdAt,
        clientEmail: u?.email || null,
        clientPhone: u?.phone || null,
        clientName: fullName,
      };
    });

    const cloudinary = getCloudinaryConfigStatus();
    const avgRating = Number(reviewAvgAgg?._avg?.rating ?? 0);

    res.json({
      success: true,
      data: {
        appActive: true,
        storage: cloudinary,
        usersCount: clientsCount,
        clientsCount,
        totalAccountsCount,
        casesCount,
        bookingsCount,
        circuitsCount,
        likesCount,
        favoritesCount,
        reviewsCount,
        averageRating: Number.isFinite(avgRating) ? Number(avgRating.toFixed(1)) : 0,
        categoryBreakdown,
        recentEntries,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminWallets(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const search = String(req.query.search || '').trim().toLowerCase();

    const [wallets, pendingIntentsCount, recentLedger, recentIntents] = await Promise.all([
      prisma.travelWallet.findMany({
        where: {
          user: { role: 'CLIENT' },
        },
        orderBy: { updatedAt: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              phone: true,
              role: true,
              status: true,
              profile: {
                select: {
                  firstName: true,
                  lastName: true,
                  clientType: true,
                },
              },
            },
          },
          ledgerEntries: {
            select: { amount: true },
          },
        },
      }),
      prisma.paymentIntent.count({
        where: {
          status: { in: ['INITIATED', 'PENDING'] },
          wallet: { user: { role: 'CLIENT' } },
        },
      }),
      prisma.ledgerEntry.findMany({
        where: {
          wallet: { user: { role: 'CLIENT' } },
        },
        orderBy: { createdAt: 'desc' },
        take: 40,
        include: {
          wallet: {
            include: {
              user: { select: { id: true, email: true, role: true } },
            },
          },
        },
      }),
      prisma.paymentIntent.findMany({
        where: {
          wallet: { user: { role: 'CLIENT' } },
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
        include: {
          wallet: {
            include: {
              user: { select: { id: true, email: true, role: true } },
            },
          },
        },
      }),
    ]);

    const now = new Date();
    const formattedWallets = wallets
      .filter((w) => isClientAccount(w.user.role))
      .map((w) => {
        const balance = w.ledgerEntries.reduce((acc, item) => acc + item.amount, 0);
        const sixMonthsReached = hasSixMonthsSeniority(w.firstDepositAt, now);
        return {
          id: w.id,
          userId: w.userId,
          currency: w.currency,
          balance,
          firstDepositAt: w.firstDepositAt,
          sixMonthsReached,
          updatedAt: w.updatedAt,
          user: w.user,
        };
      })
      .filter((w) => {
        if (!search) return true;
        const fullName = `${w.user.profile?.firstName || ''} ${w.user.profile?.lastName || ''}`.toLowerCase();
        return (
          w.user.email.toLowerCase().includes(search) ||
          (w.user.phone || '').toLowerCase().includes(search) ||
          fullName.includes(search)
        );
      });

    const totalBalance = formattedWallets.reduce((sum, w) => sum + w.balance, 0);

    res.json({
      success: true,
      data: {
        summary: {
          totalWallets: formattedWallets.length,
          totalBalance,
          pendingIntentsCount,
          sixMonthsEligibleCount: formattedWallets.filter((w) => w.sixMonthsReached).length,
        },
        wallets: formattedWallets,
        recentLedger: recentLedger.filter((item) => isClientAccount(item.wallet?.user?.role)),
        recentIntents: recentIntents.filter((item) => isClientAccount(item.wallet?.user?.role)),
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminWalletLedger(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const search = String(req.query.search || '').trim().toLowerCase();
    const flow = String(req.query.flow || 'ALL').trim().toUpperCase();
    const type = String(req.query.type || 'ALL').trim().toUpperCase();
    const status = String(req.query.status || 'ALL').trim().toUpperCase();
    const take = Math.min(Math.max(Number(req.query.limit) || 100, 1), 300);

    const ledgerWhere: Prisma.LedgerEntryWhereInput = {
      wallet: { user: { role: 'CLIENT' } },
    };

    if (type !== 'ALL' && VALID_LEDGER_TYPES.has(type)) {
      ledgerWhere.type = type as LedgerEntryType;
    }

    if (flow === 'INFLOW') {
      ledgerWhere.amount = { gte: 0 };
    } else if (flow === 'OUTFLOW') {
      ledgerWhere.amount = { lt: 0 };
    }

    const intentWhere: Prisma.PaymentIntentWhereInput = {
      wallet: { user: { role: 'CLIENT' } },
    };

    if (status !== 'ALL' && VALID_PAYMENT_STATUSES.has(status)) {
      intentWhere.status = status as PaymentStatus;
    }

    const [rawEntries, rawIntents] = await Promise.all([
      prisma.ledgerEntry.findMany({
        where: ledgerWhere,
        orderBy: { createdAt: 'desc' },
        take,
        include: {
          wallet: {
            include: {
              user: { select: { id: true, email: true, role: true } },
            },
          },
        },
      }),
      prisma.paymentIntent.findMany({
        where: intentWhere,
        orderBy: { createdAt: 'desc' },
        take,
        include: {
          wallet: {
            include: {
              user: { select: { id: true, email: true, role: true } },
            },
          },
        },
      }),
    ]);

    const entries = rawEntries
      .filter((item) => isClientAccount(item.wallet?.user?.role))
      .filter((item) => {
        if (!search) return true;
        const email = (item.wallet?.user?.email || '').toLowerCase();
        const receipt = (item.receiptNumber || '').toLowerCase();
        const note = (item.note || '').toLowerCase();
        return (
          item.type.toLowerCase().includes(search) ||
          email.includes(search) ||
          receipt.includes(search) ||
          note.includes(search) ||
          item.id.toLowerCase().includes(search)
        );
      });

    const intents = rawIntents
      .filter((item) => isClientAccount(item.wallet?.user?.role))
      .filter((item) => {
        if (!search) return true;
        const email = (item.wallet?.user?.email || '').toLowerCase();
        const extRef = (item.externalReference || '').toLowerCase();
        return (
          item.reference.toLowerCase().includes(search) ||
          extRef.includes(search) ||
          email.includes(search) ||
          item.status.toLowerCase().includes(search)
        );
      });

    let inflows = 0;
    let outflows = 0;
    for (const e of entries) {
      if (e.amount >= 0) inflows += e.amount;
      else outflows += Math.abs(e.amount);
    }

    res.json({
      success: true,
      data: {
        summary: {
          inflows,
          outflows,
          net: inflows - outflows,
          entriesCount: entries.length,
          intentsCount: intents.length,
        },
        entries,
        intents,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getAdminWalletDetail(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const userId = String(req.params.userId || '');
    const wallet = await prisma.travelWallet.findUnique({
      where: { userId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            role: true,
            status: true,
            profile: true,
            bookings: {
              orderBy: { createdAt: 'desc' },
              include: { circuit: { select: { title: true, destination: true } } },
            },
            adminCases: {
              orderBy: { createdAt: 'desc' },
              select: {
                id: true,
                reference: true,
                type: true,
                status: true,
                openingFeePaid: true,
              },
            },
          },
        },
        ledgerEntries: {
          orderBy: { createdAt: 'desc' },
          take: 50,
        },
        paymentIntents: {
          orderBy: { createdAt: 'desc' },
          take: 25,
        },
      },
    });

    if (!wallet || !isClientAccount(wallet.user.role)) {
      res.status(404).json({ success: false, message: 'Portefeuille client introuvable' });
      return;
    }

    const balance = wallet.ledgerEntries.reduce((sum, entry) => sum + entry.amount, 0);
    const sixMonthsReached = hasSixMonthsSeniority(wallet.firstDepositAt);

    res.json({
      success: true,
      data: {
        ...wallet,
        balance,
        sixMonthsReached,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function postCashDeposit(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const { userId, email, amount, receiptRef } = req.body as {
      userId?: string;
      email?: string;
      amount?: number;
      receiptRef?: string;
    };

    const depositAmount = Math.round(Number(amount));
    if (!Number.isFinite(depositAmount) || depositAmount < MIN_DEPOSIT_XOF) {
      res.status(400).json({
        success: false,
        message: `Le dépôt minimum est de ${MIN_DEPOSIT_XOF.toLocaleString('fr-FR')} FCFA`,
      });
      return;
    }

    const entry = await prisma.$transaction(async (tx) => {
      const targetUser = userId
        ? await tx.user.findUnique({ where: { id: userId } })
        : email
          ? await tx.user.findUnique({ where: { email: email.trim().toLowerCase() } })
          : null;

      if (!targetUser) {
        throw new Error('CLIENT_NOT_FOUND');
      }

      if (!isClientAccount(targetUser.role)) {
        throw new Error('STAFF_ACCOUNT_FORBIDDEN');
      }

      const now = new Date();
      const wallet = await tx.travelWallet.upsert({
        where: { userId: targetUser.id },
        update: {},
        create: {
          userId: targetUser.id,
          currency: 'XOF',
          firstDepositAt: now,
        },
      });

      if (!wallet.firstDepositAt) {
        await tx.travelWallet.update({
          where: { id: wallet.id },
          data: { firstDepositAt: now },
        });
      }

      const generatedReceipt = receiptRef?.trim() || generateReceiptNumber('REC-CASH');

      const createdEntry = await tx.ledgerEntry.create({
        data: {
          walletId: wallet.id,
          type: 'DEPOSIT_CASH',
          amount: depositAmount,
          receiptNumber: generatedReceipt,
          note: receiptRef?.trim()
            ? `Dépôt espèces agence (Reçu ${receiptRef.trim()}) par ${req.user!.email}`
            : `Dépôt espèces agence par ${req.user!.email}`,
          createdByUserId: req.user!.id,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: req.user!.id,
          action: 'CASH_DEPOSIT_VALIDATED',
          entityType: 'TravelWallet',
          entityId: wallet.id,
          newValue: {
            amount: depositAmount,
            receiptNumber: generatedReceipt,
            clientEmail: targetUser.email,
          },
          ipAddress: req.ip || null,
        },
      });

      return createdEntry;
    });

    res.status(201).json({ success: true, data: entry });
  } catch (err) {
    if (err instanceof Error) {
      if (err.message === 'CLIENT_NOT_FOUND') {
        res.status(400).json({
          success: false,
          message: 'Client introuvable',
        });
        return;
      }
      if (err.message === 'STAFF_ACCOUNT_FORBIDDEN') {
        res.status(400).json({
          success: false,
          message: 'Ce compte appartient au personnel back-office et ne peut pas recevoir un dépôt client',
        });
        return;
      }
    }
    next(err);
  }
}

export async function postWalletOperation(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const {
      walletId,
      userId,
      operation,
      amount,
      note,
      bookingId,
      adminCaseId,
    } = req.body as {
      walletId?: string;
      userId?: string;
      operation:
        | 'BOOKING_ALLOCATION'
        | 'OPENING_FEE'
        | 'PROJECT_TRANSFER'
        | 'RESCISSION_AFTER_6M'
        | 'ADJUSTMENT';
      amount?: number;
      note?: string;
      bookingId?: string;
      adminCaseId?: string;
    };

    const result = await prisma.$transaction(async (tx) => {
      const wallet = walletId
        ? await tx.travelWallet.findUnique({
            where: { id: walletId },
            include: { ledgerEntries: true, user: { select: { role: true } } },
          })
        : userId
          ? await tx.travelWallet.findUnique({
              where: { userId },
              include: { ledgerEntries: true, user: { select: { role: true } } },
            })
          : null;

      if (!wallet) {
        throw new Error('WALLET_NOT_FOUND');
      }

      if (!isClientAccount(wallet.user?.role)) {
        throw new Error('STAFF_ACCOUNT_FORBIDDEN');
      }

      const currentBalance = wallet.ledgerEntries.reduce((sum, e) => sum + e.amount, 0);
      const createdEntries = [];

      if (operation === 'OPENING_FEE') {
        if (currentBalance < OPENING_FEE_XOF) {
          throw new Error('INSUFFICIENT_BALANCE');
        }
        const feeEntry = await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            adminCaseId: adminCaseId || null,
            type: 'OPENING_FEE' satisfies LedgerEntryType,
            amount: -OPENING_FEE_XOF,
            receiptNumber: generateReceiptNumber('FEE-OPEN'),
            note: note?.trim() || "Frais d'ouverture de dossier (30 000 FCFA non remboursables)",
            createdByUserId: req.user!.id,
          },
        });
        createdEntries.push(feeEntry);

        if (adminCaseId) {
          await tx.adminCase.update({
            where: { id: adminCaseId },
            data: { openingFeePaid: true },
          });
        }
      } else if (operation === 'RESCISSION_AFTER_6M') {
        const sixMonthsOk = hasSixMonthsSeniority(wallet.firstDepositAt);
        if (!sixMonthsOk) {
          throw new Error('SIX_MONTHS_NOT_REACHED');
        }
        if (currentBalance < PENALTY_FEE_XOF) {
          throw new Error('INSUFFICIENT_BALANCE');
        }

        const penaltyEntry = await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            type: 'PENALTY_FEE' satisfies LedgerEntryType,
            amount: -PENALTY_FEE_XOF,
            receiptNumber: generateReceiptNumber('PEN-6M'),
            note: note?.trim() || 'Retenue fixe résiliation après 6 mois (40 000 FCFA)',
            createdByUserId: req.user!.id,
          },
        });
        createdEntries.push(penaltyEntry);

        const refundableBalance = currentBalance - PENALTY_FEE_XOF;
        if (refundableBalance > 0) {
          const refundEntry = await tx.ledgerEntry.create({
            data: {
              walletId: wallet.id,
              type: 'REFUND_OUT' satisfies LedgerEntryType,
              amount: -refundableBalance,
              receiptNumber: generateReceiptNumber('REF-OUT'),
              note:
                note?.trim() ||
                `Restitution solde après retenue de ${PENALTY_FEE_XOF.toLocaleString('fr-FR')} FCFA`,
              createdByUserId: req.user!.id,
            },
          });
          createdEntries.push(refundEntry);
        }
      } else {
        const parsedAmount = Math.round(Number(amount));
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
          throw new Error('INVALID_AMOUNT');
        }

        if (operation === 'BOOKING_ALLOCATION') {
          if (currentBalance < parsedAmount) {
            throw new Error('INSUFFICIENT_BALANCE');
          }
          const allocEntry = await tx.ledgerEntry.create({
            data: {
              walletId: wallet.id,
              bookingId: bookingId || null,
              type: 'BOOKING_ALLOCATION',
              amount: -parsedAmount,
              receiptNumber: generateReceiptNumber('ALLOC'),
              note: note?.trim() || 'Affectation vers circuit / réservation',
              createdByUserId: req.user!.id,
            },
          });
          createdEntries.push(allocEntry);

          if (bookingId) {
            await tx.booking.update({
              where: { id: bookingId },
              data: { allocatedAmount: { increment: parsedAmount } },
            });
          }
        } else if (operation === 'PROJECT_TRANSFER') {
          if (currentBalance < parsedAmount) {
            throw new Error('INSUFFICIENT_BALANCE');
          }
          const transferEntry = await tx.ledgerEntry.create({
            data: {
              walletId: wallet.id,
              bookingId: bookingId || null,
              type: 'PROJECT_TRANSFER',
              amount: -parsedAmount,
              receiptNumber: generateReceiptNumber('TRF-100'),
              note: note?.trim() || 'Report 100 % sans frais vers un autre projet',
              createdByUserId: req.user!.id,
            },
          });
          createdEntries.push(transferEntry);
        } else if (operation === 'ADJUSTMENT') {
          const adjEntry = await tx.ledgerEntry.create({
            data: {
              walletId: wallet.id,
              type: 'ADJUSTMENT',
              amount: parsedAmount,
              receiptNumber: generateReceiptNumber('ADJ'),
              note: note?.trim() || `Ajustement manuel par ${req.user!.email}`,
              createdByUserId: req.user!.id,
            },
          });
          createdEntries.push(adjEntry);
        } else {
          throw new Error('INVALID_OPERATION');
        }
      }

      await tx.auditLog.create({
        data: {
          actorId: req.user!.id,
          action: `WALLET_OP_${operation}`,
          entityType: 'TravelWallet',
          entityId: wallet.id,
          newValue: {
            operation,
            amount: amount ?? null,
            note: note || null,
            entriesCount: createdEntries.length,
          },
          ipAddress: req.ip || null,
        },
      });

      return createdEntries;
    });

    res.status(201).json({ success: true, data: result });
  } catch (err) {
    if (err instanceof Error) {
      const map: Record<string, string> = {
        WALLET_NOT_FOUND: 'Portefeuille introuvable',
        STAFF_ACCOUNT_FORBIDDEN:
          'Ce compte appartient au personnel back-office et ne peut pas subir une opération client',
        INSUFFICIENT_BALANCE: 'Solde disponible insuffisant sur le portefeuille',
        SIX_MONTHS_NOT_REACHED:
          "La règle des 6 mois de cotisation n'est pas encore atteinte pour cette résiliation",
        INVALID_AMOUNT: 'Montant invalide',
        INVALID_OPERATION: 'Opération non reconnue',
      };
      if (map[err.message]) {
        res.status(400).json({ success: false, message: map[err.message] });
        return;
      }
    }
    next(err);
  }
}

const ALLOWED_CLIENT_STATUSES: ReadonlySet<string> = new Set([
  'ACTIVE',
  'PENDING_VERIFICATION',
  'SUSPENDED',
]);

/**
 * Met à jour le statut d'un compte client (ACTIVE / PENDING_VERIFICATION / SUSPENDED).
 */
export async function updateAdminClientStatus(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    const targetUserId = String(req.params.userId || '').trim();
    const nextStatus = String((req.body as { status?: string })?.status || '')
      .trim()
      .toUpperCase();

    if (!targetUserId) {
      res.status(400).json({ success: false, message: 'Identifiant client manquant' });
      return;
    }

    if (!ALLOWED_CLIENT_STATUSES.has(nextStatus)) {
      res.status(400).json({
        success: false,
        message: 'Statut invalide. Valeurs autorisées : ACTIVE, PENDING_VERIFICATION, SUSPENDED',
      });
      return;
    }

    const existing = await prisma.user.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        email: true,
        phone: true,
        role: true,
        status: true,
      },
    });

    if (!existing) {
      res.status(404).json({ success: false, message: 'Compte client introuvable' });
      return;
    }

    if (!isClientAccount(existing.role)) {
      res.status(400).json({
        success: false,
        message: 'Impossible de modifier le statut d’un compte personnel via cet endpoint client',
      });
      return;
    }

    const updated = await prisma.user.update({
      where: { id: targetUserId },
      data: { status: nextStatus as AccountStatus },
      select: {
        id: true,
        email: true,
        phone: true,
        role: true,
        status: true,
        language: true,
        createdAt: true,
        updatedAt: true,
        profile: {
          select: {
            firstName: true,
            lastName: true,
            clientType: true,
          },
        },
        _count: {
          select: {
            bookings: true,
            adminCases: true,
          },
        },
      },
    });

    await prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action: 'CLIENT_ACCOUNT_STATUS_UPDATED',
        entityType: 'User',
        entityId: targetUserId,
        oldValue: { status: existing.status },
        newValue: { status: nextStatus, email: existing.email },
        ipAddress: req.ip || null,
      },
    });

    const firstName = updated.profile?.firstName || '';
    const lastName = updated.profile?.lastName || '';
    const fullName = `${firstName} ${lastName}`.trim() || null;

    res.json({
      success: true,
      data: {
        id: updated.id,
        email: updated.email,
        phone: updated.phone,
        role: updated.role,
        status: updated.status,
        language: updated.language,
        fullName,
        profile: updated.profile,
        counts: {
          bookings: updated._count.bookings,
          adminCases: updated._count.adminCases,
        },
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      },
    });
  } catch (err) {
    next(err);
  }
}