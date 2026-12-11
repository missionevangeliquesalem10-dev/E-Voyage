import crypto from 'node:crypto';
import type { NextFunction, Response } from 'express';
import { prisma } from '../../config/prisma.js';
import type { AuthenticatedRequest } from '../../middlewares/auth.middleware.js';
import { deleteFromCloudinary } from '../uploads/cloudinary.service.js';

const OPENING_FEE_XOF = 30_000; // Non remboursables (prélevés une seule fois si non déjà réglés)
const LATE_CANCELLATION_PENALTY_XOF = 40_000; // Retenue fixe après 6 mois (résiliation / retrait / arrêt)
const SIX_MONTHS_MS = 180 * 24 * 60 * 60 * 1000;

const VALID_ADMIN_CASE_TYPES: ReadonlySet<string> = new Set([
  'PASSPORT_NEW',
  'PASSPORT_RENEWAL',
  'VISA',
  'INSURANCE',
  'HOTEL_BOOKING',
  'FLIGHT_TICKET',
  'OTHER',
]);

const VALID_ADMIN_CASE_STATUSES: ReadonlySet<string> = new Set([
  'TO_COMPLETE',
  'SUBMITTED',
  'UNDER_REVIEW',
  'MISSING_DOCS',
  'TRANSMITTED',
  'IN_PROGRESS',
  'APPROVED',
  'REJECTED',
  'WITHDRAWN',
  'EXPIRED',
]);

const STAFF_ROLES: ReadonlySet<string> = new Set([
  'SUPER_ADMIN',
  'COMMERCIAL_AGENT',
  'DOCUMENT_AGENT',
  'CIRCUIT_MANAGER',
  'SUPPORT',
]);

const CAN_DELETE_CASE_ROLES: ReadonlySet<string> = new Set([
  'SUPER_ADMIN',
  'DOCUMENT_AGENT',
]);

function normalizeCaseType(rawType?: string | null): string {
  const cleaned = String(rawType || 'VISA').trim().toUpperCase();
  if (cleaned === 'PASSPORT') {
    return 'PASSPORT_NEW';
  }
  if (VALID_ADMIN_CASE_TYPES.has(cleaned)) {
    return cleaned;
  }
  return 'OTHER';
}

function normalizeDocumentType(rawDocType?: string | null): string {
  const cleaned = String(rawDocType || '').trim().toUpperCase();
  if (cleaned.includes('PASSEPORT') || cleaned === 'PASSPORT') return 'PASSPORT';
  if (cleaned.includes('CNI') || cleaned.includes('IDENTIT')) return 'CNI';
  if (cleaned.includes('PHOTO')) return 'ID_PHOTO';
  if (cleaned.includes('NAISSANCE') || cleaned.includes('BIRTH')) return 'BIRTH_CERTIFICATE';
  if (cleaned.includes('PARENTAL') || cleaned.includes('AUTORISATION')) return 'PARENTAL_CONSENT';
  if (cleaned.includes('DOMICILE') || cleaned.includes('ADDRESS')) return 'PROOF_OF_ADDRESS';
  return 'OTHER';
}

function normalizeRole(role?: string | null): string {
  return String(role || '').trim().toUpperCase();
}

function isStaffRole(role?: string | null): boolean {
  return STAFF_ROLES.has(normalizeRole(role));
}

function isClientRole(role?: string | null): boolean {
  return normalizeRole(role) === 'CLIENT';
}

function generateReceiptNumber(prefix: string): string {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

function generateCaseReference(): string {
  return `DOS-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

function extractCloudinaryPublicId(storagePath?: string | null): string | null {
  if (!storagePath || !storagePath.includes('res.cloudinary.com')) return null;
  try {
    const url = new URL(storagePath);
    const parts = url.pathname.split('/upload/');
    if (parts.length < 2) return null;
    const afterUpload = parts[1].replace(/^v\d+\//, '');
    return afterUpload.replace(/\.[^/.]+$/, '');
  } catch {
    return null;
  }
}

type PrismaLike = typeof prisma | Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function hasAlreadyPaid30kOpeningFee(
  db: PrismaLike,
  userId: string,
  walletId?: string | null
): Promise<boolean> {
  if (walletId) {
    const firstDeposit = await db.ledgerEntry.findFirst({
      where: {
        walletId,
        amount: { gt: 0 },
      },
      orderBy: { createdAt: 'asc' },
      select: { amount: true },
    });

    if (firstDeposit && Math.abs(Number(firstDeposit.amount)) === OPENING_FEE_XOF) {
      return true;
    }

    const existing30kEntry = await db.ledgerEntry.findFirst({
      where: {
        walletId,
        OR: [{ amount: OPENING_FEE_XOF }, { amount: -OPENING_FEE_XOF }],
      },
      select: { id: true },
    });

    if (existing30kEntry) {
      return true;
    }
  }

  const existingPaidCase = await db.adminCase.findFirst({
    where: {
      userId,
      openingFeePaid: true,
    },
    select: { id: true },
  });

  if (existingPaidCase) {
    return true;
  }

  const p = db as unknown as {
    reservation?: { findFirst: (args: unknown) => Promise<{ id: string } | null> };
    booking?: { findFirst: (args: unknown) => Promise<{ id: string } | null> };
    circuitBooking?: { findFirst: (args: unknown) => Promise<{ id: string } | null> };
  };

  const delegates = [p.reservation, p.booking, p.circuitBooking].filter(Boolean);
  for (const delegate of delegates) {
    try {
      const found = await delegate!.findFirst({
        where: {
          userId,
          OR: [
            { amount: OPENING_FEE_XOF },
            { totalAmount: OPENING_FEE_XOF },
            { price: OPENING_FEE_XOF },
            { openingFeePaid: true },
          ],
        },
        select: { id: true },
      });
      if (found) {
        return true;
      }
    } catch {
      // Ignore si les champs diffèrent selon le modèle Prisma
    }
  }

  return false;
}

async function getReferenceDateForSixMonths(walletId: string, userId: string): Promise<Date> {
  const firstDeposit = await prisma.ledgerEntry.findFirst({
    where: {
      walletId,
      amount: { gt: 0 },
    },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });

  if (firstDeposit?.createdAt) {
    return new Date(firstDeposit.createdAt);
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { createdAt: true },
  });

  return user?.createdAt ? new Date(user.createdAt) : new Date();
}

function computeFundedAmountFromLedger(
  entries: Array<{ type?: string | null; amount?: number | null }>
): number {
  let funded = 0;
  for (const e of entries) {
    const t = String(e.type || '').toUpperCase();
    const amt = Number(e.amount ?? 0);
    if (t === 'CASE_FUNDING') {
      funded += Math.abs(amt);
    } else if (t === 'CASE_REFUND') {
      funded -= Math.abs(amt);
    }
  }
  return Math.max(0, funded);
}

/**
 * CLIENT : Liste uniquement les dossiers appartenant au client connecté.
 */
export async function listMyCases(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const actor = req.user!;
    if (!isClientRole(actor.role) && !isStaffRole(actor.role)) {
      res.status(403).json({ success: false, message: 'Accès non autorisé' });
      return;
    }

    const cases = await prisma.adminCase.findMany({
      where: { userId: actor.id },
      orderBy: { createdAt: 'desc' },
      include: {
        documents: true,
        ledgerEntries: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const enriched = cases.map((c) => ({
      ...c,
      fundedAmount: computeFundedAmountFromLedger(c.ledgerEntries || []),
    }));

    res.json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
}

/**
 * CLIENT : Ouvre un dossier pour son propre compte.
 */
export async function openCase(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const {
      type,
      destination,
      appointmentAt,
      agencyNotes,
      depositAmount,
      documents,
    } = req.body as {
      type?: string;
      destination?: string | null;
      appointmentAt?: string | null;
      agencyNotes?: string | null;
      depositAmount?: number;
      documents?: Array<{
        name?: string;
        url?: string;
        storagePath?: string;
        mimeType?: string;
        docType?: string;
        type?: string;
        publicId?: string;
      }>;
    };

    const extraDeposit = Math.max(0, Math.round(Number(depositAmount || 0)));
    const caseType = normalizeCaseType(type);

    const createdPayload = await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, role: true },
      });

      if (!user || !isClientRole(user.role)) {
        throw new Error('Seuls les comptes clients peuvent ouvrir un dossier personnel');
      }

      const wallet = await tx.travelWallet.findUnique({ where: { userId } });
      if (!wallet) {
        throw new Error('Portefeuille voyage introuvable');
      }

      const alreadyPaid30k = await hasAlreadyPaid30kOpeningFee(tx, userId, wallet.id);
      const openingFeeToCharge = alreadyPaid30k ? 0 : OPENING_FEE_XOF;
      const totalDebit = openingFeeToCharge + extraDeposit;

      const agg = await tx.ledgerEntry.aggregate({
        where: { walletId: wallet.id },
        _sum: { amount: true },
      });
      const balance = agg._sum.amount ?? 0;

      if (balance < totalDebit) {
        throw new Error(
          openingFeeToCharge > 0
            ? `Solde insuffisant (${totalDebit.toLocaleString('fr-FR')} FCFA requis, incluant 30 000 FCFA de frais d'ouverture non remboursables)`
            : `Solde insuffisant (${totalDebit.toLocaleString('fr-FR')} FCFA requis pour la provision du dossier)`
        );
      }

      const validDocs = Array.isArray(documents)
        ? documents
            .map((d) => ({
              ...d,
              resolvedUrl: String(d?.url || d?.storagePath || '').trim(),
            }))
            .filter((d) => d.resolvedUrl.length > 0)
        : [];

      const adminCase = await tx.adminCase.create({
        data: {
          reference: generateCaseReference(),
          userId,
          type: caseType as never,
          destination: destination?.trim() || null,
          openingFeePaid: true,
          appointmentAt: appointmentAt ? new Date(appointmentAt) : null,
          status: 'TO_COMPLETE' as never,
          agencyNotes: agencyNotes?.trim() || null,
          ...(validDocs.length > 0
            ? {
                documents: {
                  create: validDocs.map((doc) => ({
                    type: normalizeDocumentType(doc.docType || doc.type) as never,
                    storagePath: doc.resolvedUrl,
                    mimeType: (doc.mimeType || 'image/jpeg').trim(),
                    status: 'PENDING' as never,
                  })),
                },
              }
            : {}),
        },
        include: {
          documents: true,
          ledgerEntries: true,
        },
      });

      if (openingFeeToCharge > 0) {
        await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            adminCaseId: adminCase.id,
            type: 'CASE_OPENING_FEE' as never,
            amount: -openingFeeToCharge,
            currency: wallet.currency,
            receiptNumber: generateReceiptNumber('CASE-OPEN'),
            note: `Frais d'ouverture dossier (non remboursables) - ${adminCase.reference}`,
            createdByUserId: userId,
          },
        });
      }

      if (extraDeposit > 0) {
        await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            adminCaseId: adminCase.id,
            type: 'CASE_FUNDING' as never,
            amount: -extraDeposit,
            currency: wallet.currency,
            receiptNumber: generateReceiptNumber('CASE-FUND'),
            note: `Provision dossier - ${adminCase.reference}`,
            createdByUserId: userId,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          actorId: userId,
          action: 'CLIENT_CASE_OPENED',
          entityType: 'AdminCase',
          entityId: adminCase.id,
          newValue: {
            reference: adminCase.reference,
            type: caseType,
            destination: adminCase.destination,
            openingFeePaid: true,
            openingFeeCharged: openingFeeToCharge,
            openingFeeWaivedBecauseAlreadyPaid30k: alreadyPaid30k,
            fundedAmount: extraDeposit,
            documentsCount: validDocs.length,
          },
          ipAddress: req.ip || null,
        },
      });

      return {
        ...adminCase,
        openingFeeCharged: openingFeeToCharge,
        openingFeeWaived: alreadyPaid30k,
        fundedAmount: extraDeposit,
      };
    });

    res.status(201).json({ success: true, data: createdPayload });
  } catch (err) {
    console.error('[openCase error]:', err);
    res.status(400).json({
      success: false,
      message: err instanceof Error ? err.message : "Impossible d'ouvrir le dossier",
    });
  }
}

/**
 * CLIENT : Modifie son propre dossier (destination, rendez-vous, notes, provision optionnelle)
 * tant qu'il n'est ni retiré/résilié ni validé.
 */
export async function updateMyCase(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const caseId = String(req.params.id || '');
    const userId = req.user!.id;
    const {
      destination,
      appointmentAt,
      agencyNotes,
      additionalFunding,
    } = req.body as {
      destination?: string | null;
      appointmentAt?: string | null;
      agencyNotes?: string | null;
      additionalFunding?: number;
    };

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.adminCase.findFirst({
        where: { id: caseId, userId },
        include: {
          documents: true,
          ledgerEntries: { orderBy: { createdAt: 'desc' } },
        },
      });

      if (!existing) {
        throw new Error('Dossier introuvable');
      }

      const currentStatus = String(existing.status || '').toUpperCase();
      if (currentStatus === 'WITHDRAWN' || currentStatus === 'APPROVED') {
        throw new Error(
          'Ce dossier est clôturé ou validé et ne peut plus être modifié par le client'
        );
      }

      let currentFunded = computeFundedAmountFromLedger(existing.ledgerEntries || []);

      if (additionalFunding !== undefined && additionalFunding !== null) {
        const extra = Math.round(Number(additionalFunding));
        if (!Number.isFinite(extra) || extra <= 0) {
          throw new Error('Montant de provision invalide');
        }

        const wallet = await tx.travelWallet.findUnique({ where: { userId } });
        if (!wallet) {
          throw new Error('Portefeuille voyage introuvable');
        }

        const agg = await tx.ledgerEntry.aggregate({
          where: { walletId: wallet.id },
          _sum: { amount: true },
        });
        const balance = agg._sum.amount ?? 0;
        if (balance < extra) {
          throw new Error(
            `Solde insuffisant (${extra.toLocaleString('fr-FR')} FCFA requis)`
          );
        }

        await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            adminCaseId: existing.id,
            type: 'CASE_FUNDING' as never,
            amount: -extra,
            currency: wallet.currency,
            receiptNumber: generateReceiptNumber('CASE-FUND'),
            note: `Provision client dossier - ${existing.reference}`,
            createdByUserId: userId,
          },
        });

        currentFunded += extra;
      }

      const saved = await tx.adminCase.update({
        where: { id: existing.id },
        data: {
          ...(destination !== undefined ? { destination: destination?.trim() || null } : {}),
          ...(appointmentAt !== undefined
            ? { appointmentAt: appointmentAt ? new Date(appointmentAt) : null }
            : {}),
          ...(agencyNotes !== undefined ? { agencyNotes: agencyNotes?.trim() || null } : {}),
        },
        include: {
          documents: true,
          ledgerEntries: { orderBy: { createdAt: 'desc' } },
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: userId,
          action: 'CLIENT_CASE_UPDATED',
          entityType: 'AdminCase',
          entityId: existing.id,
          newValue: {
            destination: saved.destination,
            agencyNotes: saved.agencyNotes,
            fundedAmount: currentFunded,
          },
          ipAddress: req.ip || null,
        },
      });

      return {
        ...saved,
        fundedAmount: currentFunded,
      };
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: err instanceof Error ? err.message : 'Impossible de modifier le dossier',
    });
  }
}

/**
 * CLIENT : Ajoute un ou plusieurs documents (URLs Cloudinary) à son propre dossier.
 */
export async function addMyCaseDocument(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const caseId = String(req.params.id || '');
    const userId = req.user!.id;
    const body = req.body as {
      url?: string;
      storagePath?: string;
      mimeType?: string;
      docType?: string;
      type?: string;
      documents?: Array<{
        url?: string;
        storagePath?: string;
        mimeType?: string;
        docType?: string;
        type?: string;
      }>;
    };

    const rawItems = Array.isArray(body.documents)
      ? body.documents
      : [
          {
            url: body.url,
            storagePath: body.storagePath,
            mimeType: body.mimeType,
            docType: body.docType,
            type: body.type,
          },
        ];

    const docsToCreate = rawItems
      .map((item) => ({
        storagePath: String(item?.url || item?.storagePath || '').trim(),
        mimeType: String(item?.mimeType || 'image/jpeg').trim(),
        type: normalizeDocumentType(item?.docType || item?.type),
      }))
      .filter((item) => item.storagePath.length > 0);

    if (docsToCreate.length === 0) {
      res.status(400).json({
        success: false,
        message: 'Aucun document valide (url ou storagePath) fourni',
      });
      return;
    }

    const updatedCase = await prisma.$transaction(async (tx) => {
      const existing = await tx.adminCase.findFirst({
        where: { id: caseId, userId },
      });

      if (!existing) {
        throw new Error('Dossier introuvable');
      }

      if (String(existing.status || '').toUpperCase() === 'WITHDRAWN') {
        throw new Error('Impossible d’ajouter un document sur un dossier retiré');
      }

      await tx.caseDocument.createMany({
        data: docsToCreate.map((d) => ({
          adminCaseId: existing.id,
          type: d.type as never,
          storagePath: d.storagePath,
          mimeType: d.mimeType,
          status: 'PENDING' as never,
        })),
      });

      const refreshed = await tx.adminCase.findUnique({
        where: { id: existing.id },
        include: {
          documents: true,
          ledgerEntries: { orderBy: { createdAt: 'desc' } },
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: userId,
          action: 'CLIENT_CASE_DOCUMENT_ADDED',
          entityType: 'AdminCase',
          entityId: existing.id,
          newValue: {
            addedCount: docsToCreate.length,
            paths: docsToCreate.map((d) => d.storagePath),
          },
          ipAddress: req.ip || null,
        },
      });

      return refreshed;
    });

    res.status(201).json({ success: true, data: updatedCase });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: err instanceof Error ? err.message : "Impossible d'ajouter le document",
    });
  }
}

/**
 * CLIENT : Supprime un document de son propre dossier.
 */
export async function deleteMyCaseDocument(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const caseId = String(req.params.id || '');
    const docId = String(req.params.docId || '');
    const userId = req.user!.id;

    const existingCase = await prisma.adminCase.findFirst({
      where: { id: caseId, userId },
    });

    if (!existingCase) {
      res.status(404).json({ success: false, message: 'Dossier introuvable' });
      return;
    }

    const existingDoc = await prisma.caseDocument.findFirst({
      where: { id: docId, caseId: existingCase.id },
    });

    if (!existingDoc) {
      res.status(404).json({ success: false, message: 'Document introuvable' });
      return;
    }

    await prisma.caseDocument.delete({ where: { id: existingDoc.id } });

    const publicId = extractCloudinaryPublicId(existingDoc.storagePath);
    if (publicId) {
      try {
        await deleteFromCloudinary(publicId);
      } catch (cloudErr) {
        console.warn('[deleteMyCaseDocument cloudinary cleanup warning]:', cloudErr);
      }
    }

    await prisma.auditLog.create({
      data: {
        actorId: userId,
        action: 'CLIENT_CASE_DOCUMENT_DELETED',
        entityType: 'CaseDocument',
        entityId: existingDoc.id,
        oldValue: { caseId: existingCase.id, storagePath: existingDoc.storagePath },
        ipAddress: req.ip || null,
      },
    });

    res.json({ success: true, data: { deletedDocumentId: existingDoc.id } });
  } catch (err) {
    next(err);
  }
}

/**
 * CLIENT : Reporte (POSTPONE) ou résilie/retire (WITHDRAWN) son propre dossier.
 */
export async function cancelOrPostponeCase(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const caseId = String(req.params.id || '');
    const userId = req.user!.id;
    const { action, note, reason } = req.body as {
      action?: 'CANCEL' | 'WITHDRAW' | 'POSTPONE';
      note?: string;
      reason?: string;
    };
    const finalNote = (note ?? reason)?.trim() || undefined;

    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.adminCase.findFirst({
        where: { id: caseId, userId },
        include: { ledgerEntries: true },
      });
      if (!existing) {
        throw new Error('Dossier introuvable');
      }

      if (action === 'POSTPONE') {
        const postponedNote = [
          existing.agencyNotes,
          `[REPORT CLIENT] ${finalNote || 'Demande de report enregistrée'}`,
        ]
          .filter(Boolean)
          .join('\n');

        const postponed = await tx.adminCase.update({
          where: { id: existing.id },
          data: {
            status: existing.status,
            agencyNotes: postponedNote,
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: userId,
            action: 'CLIENT_CASE_POSTPONED',
            entityType: 'AdminCase',
            entityId: existing.id,
            newValue: { status: existing.status, postponed: true, note: finalNote || null },
            ipAddress: req.ip || null,
          },
        });

        return {
          adminCase: postponed,
          refundAmount: 0,
          penaltyApplied: 0,
          afterSixMonths: false,
          postponed: true,
        };
      }

      const wallet = await tx.travelWallet.findUnique({ where: { userId } });
      if (!wallet) {
        throw new Error('Portefeuille voyage introuvable');
      }

      const referenceDate = await getReferenceDateForSixMonths(wallet.id, userId);
      const elapsedMs = Date.now() - referenceDate.getTime();
      const afterSixMonths = elapsedMs >= SIX_MONTHS_MS;

      const baseRefundable = computeFundedAmountFromLedger(existing.ledgerEntries || []);
      const penalty = afterSixMonths ? LATE_CANCELLATION_PENALTY_XOF : 0;
      const refundAmount = Math.max(0, baseRefundable - penalty);

      const updated = await tx.adminCase.update({
        where: { id: existing.id },
        data: {
          status: 'WITHDRAWN' as never,
          agencyNotes: finalNote
            ? [existing.agencyNotes, finalNote].filter(Boolean).join('\n')
            : existing.agencyNotes,
        },
      });

      if (refundAmount > 0) {
        await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            adminCaseId: existing.id,
            type: 'CASE_REFUND' as never,
            amount: refundAmount,
            currency: wallet.currency,
            receiptNumber: generateReceiptNumber('CASE-REF'),
            note: afterSixMonths
              ? `Résiliation/retrait après 6 mois (retenue 40 000 FCFA) - ${existing.reference}`
              : `Résiliation/retrait dossier (frais d'ouverture 30 000 FCFA non remboursables) - ${existing.reference}`,
            createdByUserId: userId,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          actorId: userId,
          action: 'CLIENT_CASE_WITHDRAWN',
          entityType: 'AdminCase',
          entityId: existing.id,
          newValue: {
            status: 'WITHDRAWN',
            refundAmount,
            penaltyApplied: penalty,
            afterSixMonths,
          },
          ipAddress: req.ip || null,
        },
      });

      return {
        adminCase: updated,
        refundAmount,
        penaltyApplied: penalty,
        afterSixMonths,
        sixMonthsStartDate: referenceDate,
      };
    });

    res.json({ success: true, data: result });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: err instanceof Error ? err.message : 'Action impossible sur le dossier',
    });
  }
}

/**
 * STAFF / ADMIN : Liste les dossiers clients (exclut strictement les comptes staff).
 */
export async function listAdminCases(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const actor = req.user!;
    if (!isStaffRole(actor.role)) {
      res.status(403).json({ success: false, message: 'Réservé au personnel BOLOU-HK' });
      return;
    }

    const statusFilter = String(req.query.status || 'ALL').trim().toUpperCase();
    const search = String(req.query.search || '').trim().toLowerCase();

    const cases = await prisma.adminCase.findMany({
      where: {
        user: { role: 'CLIENT' },
        ...(statusFilter !== 'ALL' && VALID_ADMIN_CASE_STATUSES.has(statusFilter)
          ? { status: statusFilter as never }
          : {}),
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
        documents: true,
        ledgerEntries: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const filtered = cases
      .filter((c) => isClientRole(c.user?.role))
      .map((c) => ({
        ...c,
        fundedAmount: computeFundedAmountFromLedger(c.ledgerEntries || []),
      }))
      .filter((c) => {
        if (!search) return true;
        const fullName =
          `${c.user?.profile?.firstName || ''} ${c.user?.profile?.lastName || ''}`.toLowerCase();
        return (
          (c.reference || '').toLowerCase().includes(search) ||
          (c.destination || '').toLowerCase().includes(search) ||
          (c.agencyNotes || '').toLowerCase().includes(search) ||
          (c.user?.email || '').toLowerCase().includes(search) ||
          (c.user?.phone || '').toLowerCase().includes(search) ||
          fullName.includes(search) ||
          c.id.toLowerCase().includes(search)
        );
      });

    res.json({ success: true, data: filtered });
  } catch (err) {
    next(err);
  }
}

/**
 * STAFF / ADMIN : Crée un dossier pour un compte CLIENT.
 */
export async function createAdminCase(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const actor = req.user!;
    if (!isStaffRole(actor.role)) {
      res.status(403).json({ success: false, message: 'Réservé au personnel BOLOU-HK' });
      return;
    }

    const {
      userId,
      email,
      type,
      destination,
      appointmentAt,
      agencyNotes,
      depositAmount,
      waiveOpeningFee,
      documents,
    } = req.body as {
      userId?: string;
      email?: string;
      type?: string;
      destination?: string | null;
      appointmentAt?: string | null;
      agencyNotes?: string | null;
      depositAmount?: number;
      waiveOpeningFee?: boolean;
      documents?: Array<{
        url?: string;
        storagePath?: string;
        mimeType?: string;
        docType?: string;
        type?: string;
      }>;
    };

    const canWaiveFee = Boolean(waiveOpeningFee) && normalizeRole(actor.role) === 'SUPER_ADMIN';
    const extraDeposit = Math.max(0, Math.round(Number(depositAmount || 0)));
    const caseType = normalizeCaseType(type);

    const created = await prisma.$transaction(async (tx) => {
      const targetUser = userId
        ? await tx.user.findUnique({ where: { id: userId }, include: { profile: true } })
        : email
          ? await tx.user.findUnique({
              where: { email: email.trim().toLowerCase() },
              include: { profile: true },
            })
          : null;

      if (!targetUser || !isClientRole(targetUser.role)) {
        throw new Error('CLIENT_NOT_FOUND');
      }

      const wallet = await tx.travelWallet.findUnique({ where: { userId: targetUser.id } });
      const alreadyPaid30k = await hasAlreadyPaid30kOpeningFee(tx, targetUser.id, wallet?.id);
      const openingFee = canWaiveFee || alreadyPaid30k ? 0 : OPENING_FEE_XOF;
      const totalDebit = openingFee + extraDeposit;

      if (totalDebit > 0) {
        if (!wallet) {
          throw new Error('WALLET_NOT_FOUND');
        }
        const agg = await tx.ledgerEntry.aggregate({
          where: { walletId: wallet.id },
          _sum: { amount: true },
        });
        const balance = agg._sum.amount ?? 0;
        if (balance < totalDebit) {
          throw new Error('INSUFFICIENT_BALANCE');
        }
      }

      const validDocs = Array.isArray(documents)
        ? documents
            .map((d) => ({
              ...d,
              resolvedUrl: String(d?.url || d?.storagePath || '').trim(),
            }))
            .filter((d) => d.resolvedUrl.length > 0)
        : [];

      const adminCase = await tx.adminCase.create({
        data: {
          reference: generateCaseReference(),
          userId: targetUser.id,
          type: caseType as never,
          destination: destination?.trim() || null,
          openingFeePaid: true,
          appointmentAt: appointmentAt ? new Date(appointmentAt) : null,
          status: 'TO_COMPLETE' as never,
          agencyNotes: agencyNotes?.trim() || null,
          ...(validDocs.length > 0
            ? {
                documents: {
                  create: validDocs.map((doc) => ({
                    type: normalizeDocumentType(doc.docType || doc.type) as never,
                    storagePath: doc.resolvedUrl,
                    mimeType: (doc.mimeType || 'image/jpeg').trim(),
                    status: 'PENDING' as never,
                  })),
                },
              }
            : {}),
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
          documents: true,
          ledgerEntries: {
            orderBy: { createdAt: 'desc' },
          },
        },
      });

      if (wallet && openingFee > 0) {
        await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            adminCaseId: adminCase.id,
            type: 'CASE_OPENING_FEE' as never,
            amount: -openingFee,
            currency: wallet.currency,
            receiptNumber: generateReceiptNumber('CASE-OPEN'),
            note: `Frais d'ouverture dossier (non remboursables) - ${adminCase.reference}`,
            createdByUserId: actor.id,
          },
        });
      }

      if (wallet && extraDeposit > 0) {
        await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            adminCaseId: adminCase.id,
            type: 'CASE_FUNDING' as never,
            amount: -extraDeposit,
            currency: wallet.currency,
            receiptNumber: generateReceiptNumber('CASE-FUND'),
            note: `Provision dossier - ${adminCase.reference}`,
            createdByUserId: actor.id,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'ADMIN_CASE_CREATED',
          entityType: 'AdminCase',
          entityId: adminCase.id,
          newValue: {
            reference: adminCase.reference,
            clientId: targetUser.id,
            clientEmail: targetUser.email,
            type: caseType,
            destination: adminCase.destination,
            openingFee,
            openingFeeWaivedBecauseAlreadyPaid30k: alreadyPaid30k,
            fundedAmount: extraDeposit,
            documentsCount: validDocs.length,
          },
          ipAddress: req.ip || null,
        },
      });

      return {
        ...adminCase,
        openingFeeCharged: openingFee,
        openingFeeWaived: canWaiveFee || alreadyPaid30k,
        fundedAmount: extraDeposit,
      };
    });

    res.status(201).json({ success: true, data: created });
  } catch (err) {
    if (err instanceof Error) {
      const map: Record<string, string> = {
        CLIENT_NOT_FOUND: 'Client introuvable ou compte non-CLIENT',
        WALLET_NOT_FOUND: 'Portefeuille client introuvable pour débiter les frais/provisions',
        INSUFFICIENT_BALANCE:
          "Solde insuffisant sur le portefeuille client pour couvrir l'ouverture et la provision",
      };
      if (map[err.message]) {
        res.status(400).json({ success: false, message: map[err.message] });
        return;
      }
    }
    next(err);
  }
}

/**
 * STAFF / ADMIN : Modifie un dossier client.
 */
export async function updateAdminCase(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const actor = req.user!;
    if (!isStaffRole(actor.role)) {
      res.status(403).json({ success: false, message: 'Réservé au personnel BOLOU-HK' });
      return;
    }

    const caseId = String(req.params.id || '');
    const {
      type,
      destination,
      appointmentAt,
      status,
      agencyNotes,
      openingFeePaid,
      additionalFunding,
      applySixMonthsRuleOnCancel,
    } = req.body as {
      type?: string;
      destination?: string | null;
      appointmentAt?: string | null;
      status?: string;
      agencyNotes?: string | null;
      openingFeePaid?: boolean;
      additionalFunding?: number;
      applySixMonthsRuleOnCancel?: boolean;
    };

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.adminCase.findUnique({
        where: { id: caseId },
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
          ledgerEntries: true,
        },
      });

      if (!existing || !isClientRole(existing.user?.role)) {
        throw new Error('CASE_NOT_FOUND');
      }

      let currentFunded = computeFundedAmountFromLedger(existing.ledgerEntries || []);

      if (additionalFunding !== undefined && additionalFunding !== null) {
        const extra = Math.round(Number(additionalFunding));
        if (!Number.isFinite(extra) || extra <= 0) {
          throw new Error('INVALID_FUNDING');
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

        await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            adminCaseId: existing.id,
            type: 'CASE_FUNDING' as never,
            amount: -extra,
            currency: wallet.currency,
            receiptNumber: generateReceiptNumber('CASE-FUND'),
            note: `Complément provision dossier - ${existing.reference}`,
            createdByUserId: actor.id,
          },
        });

        currentFunded += extra;
      }

      const rawStatus = status ? String(status).trim().toUpperCase() : String(existing.status);
      const normalizedStatus = rawStatus === 'CANCELLED' ? 'WITHDRAWN' : rawStatus;
      if (!VALID_ADMIN_CASE_STATUSES.has(normalizedStatus)) {
        throw new Error('INVALID_STATUS');
      }

      const normalizedType = type ? normalizeCaseType(type) : undefined;

      if (
        normalizedStatus === 'WITHDRAWN' &&
        String(existing.status).toUpperCase() !== 'WITHDRAWN' &&
        applySixMonthsRuleOnCancel !== false &&
        currentFunded > 0
      ) {
        const wallet = await tx.travelWallet.findUnique({ where: { userId: existing.userId } });
        if (wallet) {
          const referenceDate = await getReferenceDateForSixMonths(wallet.id, existing.userId);
          const afterSixMonths = Date.now() - referenceDate.getTime() >= SIX_MONTHS_MS;
          const penalty = afterSixMonths ? LATE_CANCELLATION_PENALTY_XOF : 0;
          const refundAmount = Math.max(0, currentFunded - penalty);

          if (refundAmount > 0) {
            await tx.ledgerEntry.create({
              data: {
                walletId: wallet.id,
                adminCaseId: existing.id,
                type: 'CASE_REFUND' as never,
                amount: refundAmount,
                currency: wallet.currency,
                receiptNumber: generateReceiptNumber('CASE-REF'),
                note: afterSixMonths
                  ? `Clôture/retrait après 6 mois (retenue 40 000 FCFA) - ${existing.reference}`
                  : `Clôture/retrait dossier (30 000 FCFA ouverture non remboursables) - ${existing.reference}`,
                createdByUserId: actor.id,
              },
            });
          }
          currentFunded = 0;
        }
      }

      const saved = await tx.adminCase.update({
        where: { id: existing.id },
        data: {
          ...(normalizedType ? { type: normalizedType as never } : {}),
          ...(destination !== undefined ? { destination: destination?.trim() || null } : {}),
          ...(appointmentAt !== undefined
            ? { appointmentAt: appointmentAt ? new Date(appointmentAt) : null }
            : {}),
          status: normalizedStatus as never,
          ...(agencyNotes !== undefined ? { agencyNotes: agencyNotes?.trim() || null } : {}),
          ...(typeof openingFeePaid === 'boolean' ? { openingFeePaid } : {}),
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
          documents: true,
          ledgerEntries: {
            orderBy: { createdAt: 'desc' },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'ADMIN_CASE_UPDATED',
          entityType: 'AdminCase',
          entityId: existing.id,
          oldValue: {
            status: existing.status,
            destination: existing.destination,
            openingFeePaid: existing.openingFeePaid,
          },
          newValue: {
            status: saved.status,
            destination: saved.destination,
            openingFeePaid: saved.openingFeePaid,
          },
          ipAddress: req.ip || null,
        },
      });

      return {
        ...saved,
        fundedAmount: computeFundedAmountFromLedger(saved.ledgerEntries || []),
      };
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    if (err instanceof Error) {
      const map: Record<string, { status: number; message: string }> = {
        CASE_NOT_FOUND: { status: 404, message: 'Dossier client introuvable' },
        INVALID_FUNDING: { status: 400, message: 'Montant de provision invalide' },
        INVALID_STATUS: { status: 400, message: 'Statut de dossier invalide' },
        WALLET_NOT_FOUND: { status: 400, message: 'Portefeuille client introuvable' },
        INSUFFICIENT_BALANCE: {
          status: 400,
          message: 'Solde disponible insuffisant sur le portefeuille client',
        },
      };
      if (map[err.message]) {
        res.status(map[err.message].status).json({
          success: false,
          message: map[err.message].message,
        });
        return;
      }
    }
    next(err);
  }
}

/**
 * STAFF / ADMIN : Supprime un dossier (réservé à SUPER_ADMIN et DOCUMENT_AGENT).
 */
export async function deleteAdminCase(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const actor = req.user!;
    const actorRole = normalizeRole(actor.role);

    if (!CAN_DELETE_CASE_ROLES.has(actorRole)) {
      res.status(403).json({
        success: false,
        message: 'Seuls SUPER_ADMIN et DOCUMENT_AGENT peuvent supprimer un dossier',
      });
      return;
    }

    const caseId = String(req.params.id || '');
    const existing = await prisma.adminCase.findUnique({ where: { id: caseId } });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Dossier introuvable' });
      return;
    }

    await prisma.adminCase.delete({ where: { id: caseId } });

    await prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action: 'ADMIN_CASE_DELETED',
        entityType: 'AdminCase',
        entityId: caseId,
        oldValue: {
          reference: existing.reference,
          userId: existing.userId,
          type: existing.type,
          status: existing.status,
        },
        ipAddress: req.ip || null,
      },
    });

    res.json({ success: true, data: { deletedId: caseId } });
  } catch (err) {
    next(err);
  }
}

/**
 * STAFF / ADMIN : Liste les dossiers clients éligibles ou concernés par un retrait / résiliation / report.
 */
export async function listWithdrawalsAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    if (!isStaffRole(actor.role)) {
      res.status(403).json({ success: false, message: 'Réservé au personnel BOLOU-HK' });
      return;
    }

    const rawStatusFilter = String(req.query.status || 'ALL').trim().toUpperCase();
    const statusFilter = rawStatusFilter === 'CANCELLED' ? 'WITHDRAWN' : rawStatusFilter;
    const tenureFilter = String(req.query.tenure || 'ALL').trim().toUpperCase();
    const search = String(req.query.search || '').trim().toLowerCase();

    const cases = await prisma.adminCase.findMany({
      where: {
        user: { role: 'CLIENT' },
        ...(statusFilter !== 'ALL' && VALID_ADMIN_CASE_STATUSES.has(statusFilter)
          ? { status: statusFilter as never }
          : {}),
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            role: true,
            createdAt: true,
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
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const nowMs = Date.now();
    const enriched = await Promise.all(
      cases
        .filter((c) => isClientRole(c.user?.role))
        .map(async (c) => {
          const wallet = await prisma.travelWallet.findUnique({
            where: { userId: c.userId },
            select: { id: true, currency: true },
          });

          const refDate = wallet
            ? await getReferenceDateForSixMonths(wallet.id, c.userId)
            : new Date(c.createdAt);

          const elapsedMs = Math.max(0, nowMs - refDate.getTime());
          const elapsedDays = Math.floor(elapsedMs / (24 * 60 * 60 * 1000));
          const afterSixMonths = elapsedMs >= SIX_MONTHS_MS;

          const fundedAmount = computeFundedAmountFromLedger(c.ledgerEntries || []);
          const alreadyRefunded = (c.ledgerEntries || [])
            .filter((e) => String(e.type || '').toUpperCase() === 'CASE_REFUND')
            .reduce((acc, e) => acc + Math.abs(Number(e.amount ?? 0)), 0);

          const isAlreadyWithdrawn = String(c.status || '').toUpperCase() === 'WITHDRAWN';
          const penaltyEstimated =
            !isAlreadyWithdrawn && fundedAmount > 0 && afterSixMonths
              ? LATE_CANCELLATION_PENALTY_XOF
              : 0;
          const estimatedRefund = isAlreadyWithdrawn
            ? alreadyRefunded
            : Math.max(0, fundedAmount - penaltyEstimated);

          return {
            ...c,
            fundedAmount,
            alreadyRefunded,
            afterSixMonths,
            elapsedDays,
            referenceDate: refDate.toISOString(),
            penaltyEstimated,
            estimatedRefund,
            openingFeeNonRefundable: OPENING_FEE_XOF,
          };
        })
    );

    const filtered = enriched.filter((item) => {
      if (tenureFilter === 'AFTER_6M' && !item.afterSixMonths) return false;
      if (tenureFilter === 'BEFORE_6M' && item.afterSixMonths) return false;
      if (!search) return true;

      const fullName =
        `${item.user?.profile?.firstName || ''} ${item.user?.profile?.lastName || ''}`.toLowerCase();
      return (
        (item.reference || '').toLowerCase().includes(search) ||
        (item.destination || '').toLowerCase().includes(search) ||
        (item.user?.email || '').toLowerCase().includes(search) ||
        (item.user?.phone || '').toLowerCase().includes(search) ||
        fullName.includes(search) ||
        item.id.toLowerCase().includes(search)
      );
    });

    res.json({ success: true, data: filtered });
  } catch (err) {
    next(err);
  }
}

/**
 * STAFF / ADMIN : Exécute ou enregistre un retrait / résiliation (WITHDRAWN) ou un report (POSTPONE).
 */
export async function processWithdrawalAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const actor = req.user!;
    if (!isStaffRole(actor.role)) {
      res.status(403).json({ success: false, message: 'Réservé au personnel BOLOU-HK' });
      return;
    }

    const caseId = String(req.params.id || '');
    const { action, note } = req.body as {
      action?: 'CANCEL' | 'WITHDRAW' | 'POSTPONE';
      note?: string;
    };

    const isWithdrawAction = action === 'CANCEL' || action === 'WITHDRAW';
    if (!isWithdrawAction && action !== 'POSTPONE') {
      res.status(400).json({
        success: false,
        message:
          'Action invalide : utilisez "WITHDRAW" / "CANCEL" (résiliation/retrait) ou "POSTPONE" (report)',
      });
      return;
    }

    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.adminCase.findUnique({
        where: { id: caseId },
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
          ledgerEntries: {
            orderBy: { createdAt: 'desc' },
          },
        },
      });

      if (!existing || !isClientRole(existing.user?.role)) {
        throw new Error('CASE_NOT_FOUND');
      }

      const appendedNote = note?.trim()
        ? [existing.agencyNotes, `[Retrait/Dossier] ${note.trim()}`]
            .filter(Boolean)
            .join('\n')
        : existing.agencyNotes;

      if (action === 'POSTPONE') {
        const postponedNoteWithMarker = [
          appendedNote,
          `[REPORT AGENCE] Dossier reporté le ${new Date().toLocaleDateString('fr-FR')}`,
        ]
          .filter(Boolean)
          .join('\n');

        const postponed = await tx.adminCase.update({
          where: { id: existing.id },
          data: {
            status: existing.status,
            agencyNotes: postponedNoteWithMarker,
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
            ledgerEntries: { orderBy: { createdAt: 'desc' } },
          },
        });

        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'ADMIN_CASE_WITHDRAWAL_POSTPONED',
            entityType: 'AdminCase',
            entityId: existing.id,
            newValue: {
              reference: existing.reference,
              status: existing.status,
              postponed: true,
              note: note?.trim() || null,
            },
            ipAddress: req.ip || null,
          },
        });

        return {
          adminCase: postponed,
          refundAmount: 0,
          penaltyApplied: 0,
          afterSixMonths: false,
          postponed: true,
          receiptNumber: null,
        };
      }

      if (String(existing.status || '').toUpperCase() === 'WITHDRAWN') {
        throw new Error('ALREADY_WITHDRAWN');
      }

      const wallet = await tx.travelWallet.findUnique({ where: { userId: existing.userId } });
      if (!wallet) {
        throw new Error('WALLET_NOT_FOUND');
      }

      const referenceDate = await getReferenceDateForSixMonths(wallet.id, existing.userId);
      const elapsedMs = Date.now() - referenceDate.getTime();
      const afterSixMonths = elapsedMs >= SIX_MONTHS_MS;

      const fundedAmount = computeFundedAmountFromLedger(existing.ledgerEntries || []);
      const penaltyApplied = fundedAmount > 0 && afterSixMonths ? LATE_CANCELLATION_PENALTY_XOF : 0;
      const refundAmount = Math.max(0, fundedAmount - penaltyApplied);

      let receiptNumber: string | null = null;
      if (refundAmount > 0) {
        receiptNumber = generateReceiptNumber('CASE-REF');
        await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            adminCaseId: existing.id,
            type: 'CASE_REFUND' as never,
            amount: refundAmount,
            currency: wallet.currency,
            receiptNumber,
            note: afterSixMonths
              ? `Retrait/résiliation dossier après 6 mois (retenue 40 000 FCFA) - ${existing.reference}`
              : `Retrait/résiliation dossier (frais d'ouverture 30 000 FCFA non remboursables) - ${existing.reference}`,
            createdByUserId: actor.id,
          },
        });
      }

      const updated = await tx.adminCase.update({
        where: { id: existing.id },
        data: {
          status: 'WITHDRAWN' as never,
          agencyNotes: appendedNote,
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
          ledgerEntries: { orderBy: { createdAt: 'desc' } },
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'ADMIN_CASE_WITHDRAWAL_EXECUTED',
          entityType: 'AdminCase',
          entityId: existing.id,
          newValue: {
            reference: existing.reference,
            status: 'WITHDRAWN',
            fundedAmount,
            penaltyApplied,
            refundAmount,
            afterSixMonths,
            receiptNumber,
          },
          ipAddress: req.ip || null,
        },
      });

      return {
        adminCase: updated,
        refundAmount,
        penaltyApplied,
        afterSixMonths,
        sixMonthsStartDate: referenceDate,
        receiptNumber,
      };
    });

    res.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof Error) {
      const map: Record<string, string> = {
        CASE_NOT_FOUND: 'Dossier client introuvable',
        ALREADY_WITHDRAWN: 'Ce dossier est déjà retiré / résilié',
        WALLET_NOT_FOUND: 'Portefeuille client introuvable pour créditer le remboursement',
      };
      if (map[err.message]) {
        res.status(400).json({ success: false, message: map[err.message] });
        return;
      }
    }
    next(err);
  }
}