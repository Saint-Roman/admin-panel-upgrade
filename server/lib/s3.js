// AWS S3 image storage wrapper using @aws-sdk/client-s3.
// Credentials come from server/.env (AWS_REGION / AWS_S3_BUCKET / AWS_ACCESS_KEY_ID /
// AWS_SECRET_ACCESS_KEY, plus optional AWS_S3_PUBLIC_BASE_URL for CloudFront CDN).
// Never sets object ACLs so it works with S3 "Bucket owner enforced" ownership.

import crypto from 'node:crypto';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { validateImageDataUri } from './cloudinary.js';

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
};

let cachedClient = null;
let cachedClientSignature = null;

export function getS3Config(env = process.env) {
  return {
    region: (env.AWS_REGION || '').trim(),
    bucket: (env.AWS_S3_BUCKET || '').trim(),
    accessKeyId: (env.AWS_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: (env.AWS_SECRET_ACCESS_KEY || '').trim(),
    publicBaseUrl: (env.AWS_S3_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
  };
}

export function isS3Configured(env = process.env) {
  const cfg = getS3Config(env);
  return Boolean(cfg.region && cfg.bucket && cfg.accessKeyId && cfg.secretAccessKey);
}

function getS3Client(cfg) {
  const sig = `${cfg.region}|${cfg.accessKeyId}|${cfg.secretAccessKey.length}`;
  if (cachedClient && cachedClientSignature === sig) {
    return cachedClient;
  }
  cachedClient = new S3Client({
    region: cfg.region,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
  });
  cachedClientSignature = sig;
  return cachedClient;
}

export function sanitizeFolderPath(folder = 'saint-roman') {
  const cleaned = String(folder || 'saint-roman')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim().replace(/[^a-zA-Z0-9._ -]/g, '').replace(/\s+/g, '-'))
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
  return cleaned || 'saint-roman';
}

export function sanitizeFilename(filename, fallbackExt) {
  const raw = String(filename || '').trim();
  const base = raw
    .replace(/\\/g, '/')
    .split('/')
    .pop() || 'image';
  const withoutExt = base.replace(/\.[a-zA-Z0-9]+$/, '');
  const safeBase = withoutExt
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120) || 'image';
  return `${safeBase}.${fallbackExt}`;
}

export function buildS3Key({ folder = 'saint-roman', filename, mimeType, preserveFilename = false }) {
  const ext = MIME_TO_EXT[mimeType] || 'bin';
  const safeFolder = sanitizeFolderPath(folder);
  const safeFile = sanitizeFilename(filename, ext);
  if (preserveFilename) {
    return `${safeFolder}/${safeFile}`;
  }
  const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(4).toString('hex');
  return `${safeFolder}/${dateStamp}-${rand}-${safeFile}`;
}

export function buildPublicUrl({ key, bucket, region, publicBaseUrl }) {
  const encodedKey = key
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  if (publicBaseUrl) {
    return `${publicBaseUrl.replace(/\/+$/, '')}/${encodedKey}`;
  }
  return `https://${bucket}.s3.${region}.amazonaws.com/${encodedKey}`;
}

/**
 * Lightweight pure-JS dimension parser for PNG, JPEG, and WebP buffers.
 * Returns { width: null, height: null } if unrecognized (e.g. AVIF).
 */
export function parseImageDimensions(buffer, mimeType) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 24) {
      return { width: null, height: null };
    }
    // PNG: 8-byte signature + IHDR chunk (width at 16, height at 20)
    if (mimeType === 'image/png' && buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
      return {
        width: buffer.readUInt32BE(16),
        height: buffer.readUInt32BE(20),
      };
    }
    // JPEG: scan SOF0/SOF1/SOF2 markers (0xFFC0..0xFFC2)
    if (mimeType === 'image/jpeg' && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) break;
        const marker = buffer[offset + 1];
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          return {
            height: buffer.readUInt16BE(offset + 5),
            width: buffer.readUInt16BE(offset + 7),
          };
        }
        const segLen = buffer.readUInt16BE(offset + 2);
        if (segLen < 2) break;
        offset += 2 + segLen;
      }
    }
    // WebP: RIFF....WEBP
    if (
      mimeType === 'image/webp' &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      const chunk = buffer.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X' && buffer.length >= 30) {
        const width = 1 + buffer.readUIntLE(24, 3);
        const height = 1 + buffer.readUIntLE(27, 3);
        return { width, height };
      }
      if (chunk === 'VP8 ' && buffer.length >= 30) {
        return {
          width: buffer.readUInt16LE(26) & 0x3fff,
          height: buffer.readUInt16LE(28) & 0x3fff,
        };
      }
    }
  } catch {
    // Non-fatal: width/height are optional metadata in media_assets
  }
  return { width: null, height: null };
}

export async function uploadImageToS3(dataUri, folder = 'saint-roman', options = {}) {
  const env = options.env || process.env;
  const cfg = getS3Config(env);
  if (!isS3Configured(env)) {
    throw new Error('AWS S3 is not configured in server/.env');
  }

  const validated = validateImageDataUri(dataUri);
  const base64Body = validated.dataUri.slice(validated.dataUri.indexOf(',') + 1);
  const buffer = Buffer.from(base64Body, 'base64');

  const key = buildS3Key({
    folder,
    filename: options.filename,
    mimeType: validated.mimeType,
    preserveFilename: Boolean(options.preserveFilename),
  });

  const client = options.client || getS3Client(cfg);
  await client.send(
    new PutObjectCommand({
      Bucket: cfg.bucket,
      Key: key,
      Body: buffer,
      ContentType: validated.mimeType,
      CacheControl: 'public, max-age=31536000, immutable',
    })
  );

  const { width, height } = parseImageDimensions(buffer, validated.mimeType);
  const format = MIME_TO_EXT[validated.mimeType] || null;
  const url = buildPublicUrl({
    key,
    bucket: cfg.bucket,
    region: cfg.region,
    publicBaseUrl: cfg.publicBaseUrl,
  });

  return {
    url,
    public_id: key,
    format,
    bytes: buffer.length,
    width,
    height,
    provider: 's3',
  };
}

export async function destroyImageFromS3(objectKey, options = {}) {
  const env = options.env || process.env;
  const cfg = getS3Config(env);
  if (!isS3Configured(env)) {
    throw new Error('AWS S3 is not configured in server/.env');
  }
  const key = String(objectKey || '').trim().replace(/^\/+/, '');
  if (!key) {
    throw new Error('S3 object key is required for deletion');
  }

  const client = options.client || getS3Client(cfg);
  return client.send(
    new DeleteObjectCommand({
      Bucket: cfg.bucket,
      Key: key,
    })
  );
}
