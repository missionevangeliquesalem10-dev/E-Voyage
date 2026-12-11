import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';

export function errorMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
) {
  console.error('[API ERROR]', err);
  const message =
    env.nodeEnv !== 'production' && err instanceof Error
      ? err.message
      : 'Erreur interne du serveur';
  res.status(500).json({ success: false, message });
}