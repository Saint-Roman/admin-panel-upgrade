import { Router } from 'express';
import { z } from 'zod';
import { query } from '../config/db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { logAudit } from '../lib/audit.js';

const router = Router();

// Explicit allowlist prevents mass assignment (e.g. overwriting `id` or `payment_gateways`).
const settingsUpdateSchema = z
  .object({
    site_title: z.string().max(160).nullable().optional(),
    currency: z.string().max(10).nullable().optional(),
    tax_percent: z.coerce.number().min(0).max(100).nullable().optional(),
    announcement_text: z.string().max(500).nullable().optional(),
    footer_copyright_text: z.string().max(300).nullable().optional(),
    maintenance_mode: z.boolean().optional(),
    testimonial_bg_image_url: z.string().max(2048).nullable().optional(),
    low_stock_alert_phone: z.string().max(40).nullable().optional(),
    support_email: z.string().max(160).nullable().optional(),
    support_phone: z.string().max(40).nullable().optional(),
    business_address: z.string().max(500).nullable().optional(),
    business_hours: z.string().max(200).nullable().optional(),
    instagram_url: z.string().max(500).nullable().optional(),
    facebook_url: z.string().max(500).nullable().optional(),
    pinterest_url: z.string().max(500).nullable().optional(),
    twitter_url: z.string().max(500).nullable().optional(),
    delivery_estimate_min_days: z.coerce.number().int().min(0).max(60).nullable().optional(),
    delivery_estimate_max_days: z.coerce.number().int().min(0).max(90).nullable().optional(),
  })
  .strip();

router.get('/', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM settings ORDER BY id ASC LIMIT 1');
    if (!rows[0]) {
      return res.status(500).json({ error: 'Settings row not found', code: 'DB_ERROR' });
    }
    res.json({ settings: rows[0] });
  } catch (err) {
    return res.status(500).json({ error: err.message, code: 'DB_ERROR' });
  }
});

router.put('/', requireAuth, requireRole('admin'), validateBody(settingsUpdateSchema), async (req, res) => {
  try {
    const beforeRes = await query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    const before = beforeRes.rows[0] ?? null;

    const patch = {
      ...req.body,
      updated_at: new Date().toISOString(),
    };

    const entries = Object.entries(patch);
    const setClauses = entries.map(([col], idx) => `"${col}" = $${idx + 1}`);
    const values = entries.map(([, val]) => val);

    const { rows } = await query(
      `UPDATE settings SET ${setClauses.join(', ')} WHERE id = 1 RETURNING *`,
      values
    );
    const data = rows[0];
    if (!data) {
      return res.status(500).json({ error: 'Settings row not found', code: 'DB_ERROR' });
    }

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'settings_updated',
      entityType: 'settings',
      entityId: '1',
      before,
      after: data,
      ip: req.ip,
    });

    res.json({ settings: data });
  } catch (err) {
    return res.status(500).json({ error: err.message, code: 'DB_ERROR' });
  }
});

export default router;
