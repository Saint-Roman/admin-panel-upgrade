import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import {
  uploadImage,
  isConfigured,
  getActiveProvider,
  validateImageDataUri,
} from '../lib/storage.js';
import { query } from '../config/db.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

// Lets the UI show a "configure image storage" hint instead of failing on upload.
router.get('/status', requireAuth, (req, res) => {
  res.json({ configured: isConfigured(), provider: getActiveProvider() });
});

// Body: { image: "<base64 data URI>", folder?, filename? }  ->  { url }
// On success the image is also cataloged in media_assets so it shows up in the Media Library.
router.post('/image', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const provider = getActiveProvider();
  if (!isConfigured()) {
    const label = provider === 'cloudinary' ? 'Cloudinary' : 'AWS S3';
    return res.status(400).json({ error: `${label} image storage is not configured in server/.env` });
  }
  const { image, folder, filename } = req.body;

  let validated;
  try {
    validated = validateImageDataUri(image);
  } catch (validationErr) {
    return res.status(validationErr.statusCode || 400).json({
      error: validationErr.message,
      code: validationErr.code,
    });
  }

  try {
    const uploaded = await uploadImage(validated.dataUri, folder || 'saint-roman', { filename });

    try {
      await query(
        `INSERT INTO media_assets (
           url, public_id, original_filename, folder, format, bytes, width, height, uploaded_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          uploaded.url,
          uploaded.public_id,
          filename ? String(filename).slice(0, 255) : null,
          folder || 'saint-roman',
          uploaded.format,
          uploaded.bytes,
          uploaded.width,
          uploaded.height,
          req.user?.email || null,
        ]
      );
    } catch (error) {
      console.error('[upload] media_assets insert failed:', error.message);
    }

    res.json({ url: uploaded.url });
  } catch (err) {
    res.status(err.statusCode || 502).json({ error: err.message });
  }
});

export default router;
