import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export interface AuthUser {
  id: string;
  email: string;
  role: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ success: false, message: 'Token manquant ou invalide' });
    return;
  }

  const token = header.slice(7).trim();
  try {
    const payload = jwt.verify(token, env.jwtSecret) as jwt.JwtPayload;
    req.user = {
      id: String(payload.sub || ''),
      email: String(payload.email || ''),
      role: String(payload.role || 'SUPER_ADMIN').toUpperCase(),
    };
    next();
  } catch {
    res.status(401).json({ success: false, message: 'Session expirée ou token invalide' });
  }
}

export function requireRole(...allowedRoles: string[]) {
  const normalizedAllowed = allowedRoles.map((r) => r.toUpperCase());

  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Non authentifié' });
      return;
    }

    const userRole = String(req.user.role || '').toUpperCase();
    if (!normalizedAllowed.includes(userRole)) {
      res.status(403).json({
        success: false,
        message: `Accès refusé pour ce rôle (${userRole})`,
      });
      return;
    }

    next();
  };
}