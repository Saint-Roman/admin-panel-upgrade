import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { uploadImage, isConfigured, validateImageDataUri } from '../lib/cloudinary.js';
import { supabaseAdmin } from '../config/supabase.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

// Lets the UI show a "connect Cloudinary" hint instead of failing on upload.
router.get('/status', requireAuth, (req, res) => {
  res.json({ configured: isConfigured() });
});

// Body: { image: "<base64 data URI>", folder?, filename? }  ->  { url }
// On success the image is also cataloged in media_assets so it shows up in the Media Library.
router.post('/image', requireAuth, requirePermission('products.edit'), async (req, res) => {
  if (!isConfigured()) {
    return res.status(400).json({ error: 'Cloudinary is not configured in server/.env' });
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
    const uploaded = await uploadImage(validated.dataUri, folder || 'saint-roman');

    const { error } = await supabaseAdmin.from('media_assets').insert({
      url: uploaded.url,
      public_id: uploaded.public_id,
      original_filename: filename ? String(filename).slice(0, 255) : null,
      folder: folder || 'saint-roman',
      format: uploaded.format,
      bytes: uploaded.bytes,
      width: uploaded.width,
      height: uploaded.height,
      uploaded_by: req.user?.email || null,
    });
    if (error) console.error('[upload] media_assets insert failed:', error.message);

    res.json({ url: uploaded.url });
  } catch (err) {
    res.status(err.statusCode || 502).json({ error: err.message });
  }
});

export default router;
