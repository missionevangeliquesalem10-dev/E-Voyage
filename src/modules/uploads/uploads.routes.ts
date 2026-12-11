import { Router } from 'express';
import multer from 'multer';
import type { NextFunction, Response } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware.js';
import type { AuthenticatedRequest } from '../../middlewares/auth.middleware.js';
import { uploadBufferToCloudinary } from './cloudinary.service.js';

export const uploadsRoutes = Router();

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'application/pdf',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 Mo
  fileFilter: (_req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    if (ALLOWED_MIME_TYPES.has(mime)) {
      cb(null, true);
    } else {
      cb(
        new Error(
          `Format de fichier non autorisé (${file.mimetype || 'inconnu'}). JPG, PNG, WEBP, HEIC ou PDF uniquement.`
        )
      );
    }
  },
});

const singleFileUpload = upload.single('file');

function runSingleFileUpload(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  singleFileUpload(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }

    console.error('[Multer error on /uploads]:', err);

    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({
          success: false,
          message: 'Le fichier dépasse la taille maximale autorisée (10 Mo).',
        });
        return;
      }
      res.status(400).json({
        success: false,
        message: `Erreur d'envoi du fichier (${err.code}) : ${err.message}`,
      });
      return;
    }

    const message =
      err instanceof Error ? err.message : 'Fichier invalide ou mal formé.';
    res.status(400).json({
      success: false,
      message,
    });
  });
}

uploadsRoutes.post(
  '/',
  requireAuth,
  runSingleFileUpload,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        res.status(400).json({
          success: false,
          message: 'Aucun fichier reçu (vérifiez le champ "file" dans FormData).',
        });
        return;
      }

      const rawFolder = String(req.body?.folder || 'documents').replace(
        /[^a-zA-Z0-9_-]/g,
        ''
      );
      const mime = String(req.file.mimetype || '').toLowerCase();
      const resourceType = mime === 'application/pdf' ? 'raw' : 'auto';

      const asset = await uploadBufferToCloudinary(req.file.buffer, {
        folder: rawFolder || 'documents',
        resourceType,
      });

      res.status(201).json({
        success: true,
        data: {
          ...asset,
          originalName: req.file.originalname,
          mimeType: req.file.mimetype,
          uploadedByUserId: req.user!.id,
        },
      });
    } catch (err) {
      console.error('[POST /api/v1/uploads error]:', err);
      next(err);
    }
  }
);