// src/modules/auth/auth.controller.ts
import type { Request, Response, NextFunction } from 'express';
import { prisma } from '../../config/prisma.js';
import type { AuthenticatedRequest } from '../../middlewares/auth.middleware.js';
import { requestEmailOtp, verifyEmailOtp } from './auth.service.js';

const ALLOWED_STAFF_ROLES = [
  'SUPER_ADMIN',
  'COMMERCIAL_AGENT',
  'DOCUMENT_AGENT',
  'CIRCUIT_MANAGER',
  'SUPPORT',
] as const;

const ALL_VALID_ROLES = [...ALLOWED_STAFF_ROLES, 'CLIENT'] as const;

const USER_PROFILE_SELECT = {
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
      birthDate: true,
      address: true,
      idNumber: true,
      clientType: true,
    },
  },
  wallet: {
    select: {
      id: true,
      currency: true,
      firstDepositAt: true,
    },
  },
  _count: {
    select: {
      bookings: true,
      adminCases: true,
      supportConversations: true,
    },
  },
} as const;

function isSupabaseWakeOrConnectionError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { code?: unknown; message?: unknown; cause?: unknown };
  const code = String(anyErr?.code || '').toUpperCase();
  const message = String(
    anyErr?.message || (err instanceof Error ? err.message : '') || ''
  ).toLowerCase();
  const causeMsg = String(
    (anyErr?.cause as { message?: unknown } | undefined)?.message || ''
  ).toLowerCase();
  const haystack = `${code} ${message} ${causeMsg}`;

  const prismaTransientCodes = new Set([
    'P1001', // Can't reach database server
    'P1002', // Database server timed out
    'P1008', // Operations timed out
    'P1017', // Server has closed the connection
    'P2024', // Timed out fetching a new connection from the connection pool
  ]);

  if (prismaTransientCodes.has(code)) {
    return true;
  }

  return (
    haystack.includes('can’t reach database') ||
    haystack.includes("can't reach database") ||
    haystack.includes('connection pool') ||
    haystack.includes('timed out') ||
    haystack.includes('timeout') ||
    haystack.includes('econnrefused') ||
    haystack.includes('econnreset') ||
    haystack.includes('etimedout') ||
    haystack.includes('ehostunreach') ||
    haystack.includes('socket hang up') ||
    haystack.includes('server closed the connection') ||
    haystack.includes('terminating connection due to administrator command') ||
    haystack.includes('remaining connection slots are reserved') ||
    haystack.includes('too many connections')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pingSupabaseDatabase(): Promise<void> {
  await prisma.$queryRaw`SELECT 1`;
}

async function runWithSupabaseWakeRetry<T>(
  operation: () => Promise<T>,
  maxAttempts = 4
): Promise<T> {
  let attempt = 0;
  let lastError: unknown = null;

  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      if (!isSupabaseWakeOrConnectionError(err) || attempt >= maxAttempts) {
        throw err;
      }

      // Tente un ping léger pour réveiller la base Supabase avant la nouvelle tentative
      try {
        await pingSupabaseDatabase();
      } catch {
        // Ignoré : la boucle attendra le délai suivant
      }

      const backoffMs = Math.min(4000, 1200 * attempt);
      await sleep(backoffMs);
    }
  }

  throw lastError;
}

function handleAuthControllerError(
  err: unknown,
  res: Response,
  next: NextFunction,
  fallbackMessage = 'Erreur lors du traitement de la requête.'
): void {
  if (isSupabaseWakeOrConnectionError(err)) {
    res.status(503).json({
      success: false,
      code: 'DB_WAKING_UP',
      wakingUp: true,
      retryAfterSeconds: 4,
      message:
        'La base de données est en cours de réveil. Veuillez patienter quelques secondes puis réessayer.',
    });
    return;
  }

  const msg = err instanceof Error ? err.message : fallbackMessage;
  if (
    msg.toLowerCase().includes('otp') ||
    msg.toLowerCase().includes('code') ||
    msg.toLowerCase().includes('expir') ||
    msg.toLowerCase().includes('invalide')
  ) {
    res.status(400).json({
      success: false,
      message: msg,
    });
    return;
  }

  next(err);
}

export async function postWakeDatabase(_req: Request, res: Response): Promise<void> {
  const startedAt = Date.now();
  try {
    await runWithSupabaseWakeRetry(() => pingSupabaseDatabase(), 4);
    res.json({
      success: true,
      awake: true,
      elapsedMs: Date.now() - startedAt,
      message: 'Base de données prête.',
    });
  } catch {
    res.status(503).json({
      success: false,
      awake: false,
      code: 'DB_WAKING_UP',
      wakingUp: true,
      retryAfterSeconds: 4,
      elapsedMs: Date.now() - startedAt,
      message:
        'La base de données démarre encore. Patientez quelques secondes et relancez.',
    });
  }
}

export async function postRegisterStaff(req: Request, res: Response, next: NextFunction) {
  try {
    const { email, phone, role, language } = req.body as {
      email?: string;
      phone?: string;
      role?: string;
      language?: string;
    };

    const normalizedEmail = email?.trim().toLowerCase();
    if (!normalizedEmail) {
      res.status(400).json({ success: false, message: "L'adresse e-mail est obligatoire." });
      return;
    }

    const upperRole = String(role || '').toUpperCase();
    const selectedRole =
      (ALLOWED_STAFF_ROLES as readonly string[]).includes(upperRole)
        ? (upperRole as (typeof ALLOWED_STAFF_ROLES)[number])
        : 'SUPER_ADMIN';

    const existing = await runWithSupabaseWakeRetry(() =>
      prisma.user.findUnique({ where: { email: normalizedEmail } })
    );
    if (existing) {
      res.status(409).json({
        success: false,
        message: 'Un compte existe déjà avec cette adresse e-mail. Connectez-vous avec OTP.',
      });
      return;
    }

    const normalizedPhone = phone?.trim() || null;
    if (normalizedPhone) {
      const existingPhone = await runWithSupabaseWakeRetry(() =>
        prisma.user.findUnique({ where: { phone: normalizedPhone } })
      );
      if (existingPhone) {
        res.status(409).json({
          success: false,
          message: 'Ce numéro de téléphone est déjà associé à un compte.',
        });
        return;
      }
    }

    const user = await runWithSupabaseWakeRetry(() =>
      prisma.user.create({
        data: {
          email: normalizedEmail,
          phone: normalizedPhone,
          role: selectedRole,
          status: 'ACTIVE',
          language: language === 'en' ? 'en' : 'fr',
          wallet: {
            create: {
              currency: 'XOF',
            },
          },
        },
        select: {
          id: true,
          email: true,
          phone: true,
          role: true,
          status: true,
          createdAt: true,
        },
      })
    );

    res.status(201).json({
      success: true,
      message: 'Compte staff créé. Vous pouvez maintenant demander votre code OTP.',
      data: user,
    });
  } catch (err) {
    handleAuthControllerError(err, res, next);
  }
}

export async function postRequestOtp(req: Request, res: Response, next: NextFunction) {
  try {
    const { email } = req.body as { email?: string };
    if (!email) {
      res.status(400).json({ success: false, message: 'Email requis' });
      return;
    }
    const data = await runWithSupabaseWakeRetry(() => requestEmailOtp(email));
    res.json({ success: true, data });
  } catch (err) {
    handleAuthControllerError(err, res, next, 'Impossible d’envoyer le code OTP.');
  }
}

export async function postVerifyOtp(req: Request, res: Response, next: NextFunction) {
  try {
    const { email, code } = req.body as { email?: string; code?: string };
    if (!email || !code) {
      res.status(400).json({ success: false, message: 'Email et code OTP requis' });
      return;
    }
    const data = await runWithSupabaseWakeRetry(() => verifyEmailOtp(email, code));
    const rawRole = String(data.user.role || '').toUpperCase();
    const normalizedRole =
      (ALL_VALID_ROLES as readonly string[]).includes(rawRole)
        ? rawRole
        : 'CLIENT';

    res.json({
      success: true,
      data: {
        ...data,
        user: {
          ...data.user,
          role: normalizedRole,
        },
      },
    });
  } catch (err) {
    handleAuthControllerError(err, res, next, 'Échec de vérification');
  }
}

export async function getMe(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Non authentifié' });
      return;
    }

    const user = await runWithSupabaseWakeRetry(() =>
      prisma.user.findUnique({
        where: { id: userId },
        select: USER_PROFILE_SELECT,
      })
    );

    if (!user) {
      res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
      return;
    }

    res.json({ success: true, data: { user } });
  } catch (err) {
    handleAuthControllerError(err, res, next);
  }
}

export async function patchMe(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Non authentifié' });
      return;
    }

    const body = req.body as {
      email?: string;
      phone?: string | null;
      language?: string;
      profile?: {
        firstName?: string | null;
        lastName?: string | null;
        city?: string | null;
        country?: string | null;
        address?: string | null;
      } | null;
    };

    const userUpdateData: {
      email?: string;
      phone?: string | null;
      language?: string;
    } = {};

    if (typeof body.email === 'string' && body.email.trim()) {
      const normalizedEmail = body.email.trim().toLowerCase();
      const emailTaken = await runWithSupabaseWakeRetry(() =>
        prisma.user.findFirst({
          where: { email: normalizedEmail, NOT: { id: userId } },
          select: { id: true },
        })
      );
      if (emailTaken) {
        res.status(409).json({
          success: false,
          message: 'Cette adresse e-mail est déjà utilisée.',
        });
        return;
      }
      userUpdateData.email = normalizedEmail;
    }

    if (body.phone !== undefined) {
      const cleanPhone = typeof body.phone === 'string' ? body.phone.trim() : '';
      if (cleanPhone) {
        const phoneTaken = await runWithSupabaseWakeRetry(() =>
          prisma.user.findFirst({
            where: { phone: cleanPhone, NOT: { id: userId } },
            select: { id: true },
          })
        );
        if (phoneTaken) {
          res.status(409).json({
            success: false,
            message: 'Ce numéro de téléphone est déjà utilisé.',
          });
          return;
        }
        userUpdateData.phone = cleanPhone;
      } else {
        userUpdateData.phone = null;
      }
    }

    if (typeof body.language === 'string') {
      userUpdateData.language = body.language.toLowerCase() === 'en' ? 'en' : 'fr';
    }

    const profileInput = body.profile ?? {};
    const profileUpdateData: {
      firstName?: string;
      lastName?: string;
      address?: string;
    } = {};

    if (profileInput.firstName !== undefined) {
      profileUpdateData.firstName = String(profileInput.firstName ?? '').trim();
    }
    if (profileInput.lastName !== undefined) {
      profileUpdateData.lastName = String(profileInput.lastName ?? '').trim();
    }

    const locationParts = [
      profileInput.address ? String(profileInput.address).trim() : '',
      profileInput.city ? String(profileInput.city).trim() : '',
      profileInput.country ? String(profileInput.country).trim() : '',
    ].filter(Boolean);

    if (
      profileInput.address !== undefined ||
      profileInput.city !== undefined ||
      profileInput.country !== undefined
    ) {
      profileUpdateData.address = locationParts.join(', ');
    }

    const hasProfileChanges = Object.keys(profileUpdateData).length > 0;

    const updatedUser = await runWithSupabaseWakeRetry(() =>
      prisma.user.update({
        where: { id: userId },
        data: {
          ...userUpdateData,
          ...(hasProfileChanges
            ? {
                profile: {
                  upsert: {
                    create: {
                      firstName: profileUpdateData.firstName ?? '',
                      lastName: profileUpdateData.lastName ?? '',
                      birthDate: new Date('1990-01-01'),
                      address: profileUpdateData.address ?? '',
                    },
                    update: profileUpdateData,
                  },
                },
              }
            : {}),
        },
        select: USER_PROFILE_SELECT,
      })
    );

    res.json({ success: true, data: { user: updatedUser } });
  } catch (err) {
    handleAuthControllerError(err, res, next);
  }
}