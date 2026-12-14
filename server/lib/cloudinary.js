// Thin wrapper around Cloudinary image upload.
// Credentials come from server/.env (CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY /
// CLOUDINARY_API_SECRET). The API secret never leaves the server — the admin frontend sends a
// validated base64 data URI to /api/upload/image, and the server does the Cloudinary call.

import { v2 as cloudinary } from 'cloudinary';

const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;

export const ALLOWED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif'];
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

const DATA_URI_REGEX = /^data:(image\/(?:jpeg|png|webp|avif));base64,([A-Za-z0-9+/=\s]+)$/;

if (CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: CLOUDINARY_CLOUD_NAME,
    api_key: CLOUDINARY_API_KEY,
    api_secret: CLOUDINARY_API_SECRET,
    secure: true,
  });
}

export function isConfigured() {
  return Boolean(CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET);
}

/**
 * Validates that an incoming upload payload is a strict base64 image data URI (never a remote
 * HTTP/HTTPS URL, preventing SSRF via Cloudinary remote fetch) within the allowed MIME types
 * and byte size limit.
 */
export function validateImageDataUri(dataUri) {
  if (typeof dataUri !== 'string' || !dataUri.trim()) {
    const err = new Error('No image data URI provided');
    err.statusCode = 400;
    err.code = 'INVALID_IMAGE';
    throw err;
  }

  const trimmed = dataUri.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const err = new Error('Remote image URLs are not permitted; upload a local image file instead');
    err.statusCode = 400;
    err.code = 'REMOTE_URL_BLOCKED';
    throw err;
  }

  const match = DATA_URI_REGEX.exec(trimmed);
  if (!match) {
    const err = new Error('Unsupported image format. Allowed formats: JPEG, PNG, WebP, AVIF (base64 data URI)');
    err.statusCode = 400;
    err.code = 'INVALID_MIME_TYPE';
    throw err;
  }

  const mimeType = match[1];
  const base64Body = match[2].replace(/\s+/g, '');
  const padding = base64Body.endsWith('==') ? 2 : base64Body.endsWith('=') ? 1 : 0;
  const decodedBytes = Math.floor((base64Body.length * 3) / 4) - padding;

  if (decodedBytes <= 0) {
    const err = new Error('Image payload is empty');
    err.statusCode = 400;
    err.code = 'EMPTY_IMAGE';
    throw err;
  }

  if (decodedBytes > MAX_IMAGE_BYTES) {
    const err = new Error('Image exceeds the 10 MB maximum upload size');
    err.statusCode = 413;
    err.code = 'IMAGE_TOO_LARGE';
    throw err;
  }

  return { mimeType, decodedBytes, dataUri: `data:${mimeType};base64,${base64Body}` };
}

// Accepts ONLY a validated base64 data URI (blocks remote URLs to prevent SSRF).
// Returns the uploaded image's hosted URL plus metadata (used to catalog it in media_assets).
export async function uploadImage(dataUri, folder = 'saint-roman') {
  if (!isConfigured()) throw new Error('Cloudinary is not configured in server/.env');
  const validated = validateImageDataUri(dataUri);
  const result = await cloudinary.uploader.upload(validated.dataUri, {
    folder,
    resource_type: 'image',
  });
  return {
    url: result.secure_url,
    public_id: result.public_id,
    format: result.format,
    bytes: result.bytes,
    width: result.width,
    height: result.height,
  };
}

// Permanently removes an image from Cloudinary by its public_id.
export async function destroyImage(publicId) {
  if (!isConfigured()) throw new Error('Cloudinary is not configured in server/.env');
  return cloudinary.uploader.destroy(publicId);
}
