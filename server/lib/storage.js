// Unified image storage facade supporting AWS S3 (primary) and legacy Cloudinary.
// Preserves server/lib/cloudinary.js untouched during migration so existing Cloudinary
// URLs continue to work and can still be deleted when Cloudinary keys are present.

import {
  isConfigured as isCloudinaryConfigured,
  uploadImage as uploadImageToCloudinary,
  destroyImage as destroyImageFromCloudinary,
  validateImageDataUri,
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_IMAGE_BYTES,
} from './cloudinary.js';
import {
  isS3Configured,
  uploadImageToS3,
  destroyImageFromS3,
} from './s3.js';

export { validateImageDataUri, ALLOWED_IMAGE_MIME_TYPES, MAX_IMAGE_BYTES };

export function isCloudinaryUrl(url) {
  return typeof url === 'string' && /^https?:\/\/res\.cloudinary\.com\//i.test(url.trim());
}

export function getActiveProvider(env = process.env) {
  const explicit = (env.IMAGE_STORAGE_PROVIDER || '').trim().toLowerCase();
  if (explicit === 's3' || explicit === 'cloudinary') {
    return explicit;
  }
  if (isS3Configured(env)) return 's3';
  if (isCloudinaryConfigured()) return 'cloudinary';
  return 's3';
}

export function isConfigured(env = process.env) {
  const provider = getActiveProvider(env);
  if (provider === 'cloudinary') return isCloudinaryConfigured();
  return isS3Configured(env);
}

export async function uploadImage(dataUri, folder = 'saint-roman', options = {}) {
  const env = options.env || process.env;
  const provider = getActiveProvider(env);
  if (provider === 'cloudinary') {
    const result = await uploadImageToCloudinary(dataUri, folder);
    return { ...result, provider: 'cloudinary' };
  }
  return uploadImageToS3(dataUri, folder, options);
}

export async function destroyImage(publicId, url = null, options = {}) {
  if (!publicId) return null;
  const env = options.env || process.env;

  // Route legacy Cloudinary URLs to Cloudinary (when configured) so existing assets can be cleaned up safely.
  if (isCloudinaryUrl(url)) {
    if (!isCloudinaryConfigured()) return null;
    return destroyImageFromCloudinary(publicId);
  }

  if (isS3Configured(env)) {
    return destroyImageFromS3(publicId, options);
  }

  if (isCloudinaryConfigured()) {
    return destroyImageFromCloudinary(publicId);
  }

  return null;
}
