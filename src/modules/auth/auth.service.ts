// src/modules/auth/auth.service.ts
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../../config/prisma.js';
import { env } from '../../config/env.js';

const OTP_TTL_SECONDS = 180; // 3 minutes
const DEFAULT_DEV_FROM = 'BOLOU-HK Dev <contact@bolouhk-group.com>';

export interface RequestOtpOptions {
  intent?: 'LOGIN' | 'REGISTER';
  requireRegistered?: boolean;
  firstName?: string;
  lastName?: string;
  phone?: string;
}

function hashOtp(code: string): string {
  return crypto.createHash('sha256').update(code).digest('hex');
}

function resolveSenderEmail(): string {
  if (env.emailFrom && env.emailFrom.trim().length > 0) {
    return env.emailFrom.trim();
  }
  return DEFAULT_DEV_FROM;
}

async function sendOtpEmail(email: string, code: string): Promise<void> {
  const from = resolveSenderEmail();

  if (env.nodeEnv !== 'production') {
    console.log(`[DEV OTP] ${email} -> ${code} (expire dans 3 minutes)`);
  }

  if (!env.resendApiKey) {
    return;
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [email],
        subject: 'Votre code de connexion BOLOU-HK',
        html: `<p>Votre code OTP est : <strong>${code}</strong>. Il expire dans 3 minutes.</p>`,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.warn(`[Resend OTP Warning] Statut ${response.status} : ${errorBody}`);
    }
  } catch (err) {
    console.warn('[Resend OTP Error] Impossible de contacter Resend :', err);
  }
}

export async function requestEmailOtp(
  email: string,
  _options: RequestOtpOptions = {}
) {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) {
    throw new Error('Adresse e-mail invalide.');
  }

  // Inscription obligatoire avant tout envoi de code OTP, sans exception
  const existingUser = await prisma.user.findUnique({
    where: { email: normalizedEmail },
  });

  if (!existingUser) {
    throw new Error(
      'Compte non inscrit. Veuillez vous inscrire avant de recevoir votre code OTP.'
    );
  }

  const code = crypto.randomInt(100000, 999999).toString();
  const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1000);

  const user = await prisma.$transaction(async (tx) => {
    await tx.travelWallet.upsert({
      where: { userId: existingUser.id },
      update: {},
      create: {
        userId: existingUser.id,
        currency: 'XOF',
      },
    });

    await tx.otpCode.create({
      data: {
        userId: existingUser.id,
        codeHash: hashOtp(code),
        expiresAt,
      },
    });

    return existingUser;
  });

  await sendOtpEmail(normalizedEmail, code);

  return {
    userId: user.id,
    expiresInSeconds: OTP_TTL_SECONDS,
    isRegistered: true,
    role: user.role || 'CLIENT',
  };
}

export async function verifyEmailOtp(email: string, code: string) {
  const normalizedEmail = email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
  if (!user) {
    throw new Error(
      'Compte non inscrit. Veuillez vous inscrire avant de recevoir votre code OTP.'
    );
  }

  const otp = await prisma.otpCode.findFirst({
    where: {
      userId: user.id,
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!otp) {
    throw new Error('Code OTP expiré ou invalide');
  }

  if (otp.attempts >= 5) {
    throw new Error('Nombre maximum de tentatives dépassé');
  }

  const isValid = otp.codeHash === hashOtp(code.trim());
  if (!isValid) {
    await prisma.otpCode.update({
      where: { id: otp.id },
      data: { attempts: { increment: 1 } },
    });
    throw new Error('Code OTP incorrect');
  }

  await prisma.$transaction([
    prisma.otpCode.update({
      where: { id: otp.id },
      data: { consumedAt: new Date() },
    }),
    prisma.user.update({
      where: { id: user.id },
      data: { status: 'ACTIVE' },
    }),
  ]);

  const effectiveRole = user.role || 'CLIENT';

  const token = jwt.sign(
    { sub: user.id, role: effectiveRole, email: user.email },
    env.jwtSecret,
    { expiresIn: '7d' }
  );

  return {
    token,
    user: {
      id: user.id,
      email: user.email,
      role: effectiveRole,
    },
  };
}