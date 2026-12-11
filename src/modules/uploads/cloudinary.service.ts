import { v2 as cloudinary, type UploadApiResponse } from 'cloudinary';

const envAny = (globalThis as { process?: { env?: Record<string, string | undefined> } })
  .process?.env ?? {};

let isCloudinaryConfigured = false;

function ensureCloudinaryConfig(): void {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || envAny.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY || envAny.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET || envAny.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error(
      'Configuration Cloudinary incomplète : vérifiez CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY et CLOUDINARY_API_SECRET dans votre .env'
    );
  }

  if (!isCloudinaryConfigured) {
    cloudinary.config({
      cloud_name: cloudName,
      api_key: apiKey,
      api_secret: apiSecret,
      secure: true,
    });
    isCloudinaryConfigured = true;
  }
}

export interface UploadedAssetResult {
  url: string;
  publicId: string;
  resourceType: string;
  format?: string;
  bytes: number;
}

export function uploadBufferToCloudinary(
  buffer: Buffer,
  options: { folder?: string; resourceType?: 'image' | 'raw' | 'auto' } = {}
): Promise<UploadedAssetResult> {
  ensureCloudinaryConfig();

  const baseFolder = process.env.CLOUDINARY_FOLDER || 'bolou-hk';
  const targetFolder = options.folder
    ? `${baseFolder}/${options.folder}`
    : baseFolder;

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: targetFolder,
        resource_type: options.resourceType ?? 'auto',
      },
      (error, result?: UploadApiResponse) => {
        if (error || !result) {
          console.error('[Cloudinary upload_stream error]:', error);
          reject(error || new Error('Échec de l’envoi vers Cloudinary'));
          return;
        }
        resolve({
          url: result.secure_url,
          publicId: result.public_id,
          resourceType: result.resource_type,
          format: result.format,
          bytes: result.bytes,
        });
      }
    );

    stream.end(buffer);
  });
}

export async function deleteFromCloudinary(
  publicId: string,
  resourceType: 'image' | 'raw' | 'video' = 'image'
) {
  if (!publicId) return;
  ensureCloudinaryConfig();
  await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
}