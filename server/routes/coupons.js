import { Router } from 'express';
import { z } from 'zod';
import { query } from '../config/db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { logAudit } from '../lib/audit.js';

const router = Router();
router.use(requireAuth, requirePermission('marketing.manage'));

const couponSchema = z.object({
  code: z.string().trim().min(2, 'Coupon code is required').max(40),
  description: z.string().trim().max(300).nullable().optional(),
  type: z.enum(['percentage', 'flat', 'free_shipping']),
  value: z.coerce.number().min(0).default(0),
  min_order_value: z.coerce.number().min(0).default(0),
  max_discount: z.coerce.number().min(0).nullable().optional(),
  usage_limit: z.coerce.number().int().min(1).nullable().optional(),
  per_customer_limit: z.coerce.number().int().min(1).nullable().optional(),
  starts_at: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
  is_active: z.boolean().optional(),
});

const COUPON_COLUMNS = [
  'code',
  'description',
  'type',
  'value',
  'min_order_value',
  'max_discount',
  'usage_limit',
  'per_customer_limit',
  'starts_at',
  'expires_at',
  'is_active',
];

router.get('/', async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM coupons ORDER BY created_at DESC');
    res.json({ coupons: rows ?? [] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/', validateBody(couponSchema), async (req, res) => {
  const code = req.body.code.toUpperCase().trim();
  try {
    const { rows: existingRows } = await query(
      'SELECT id FROM coupons WHERE LOWER(code) = LOWER($1) LIMIT 1',
      [code]
    );
    if (existingRows[0]) {
      return res.status(409).json({ error: `Coupon code "${code}" already exists`, code: 'DUPLICATE_COUPON' });
    }

    const payload = { ...req.body, code };
    const cols = [];
    const vals = [];
    for (const col of COUPON_COLUMNS) {
      if (payload[col] !== undefined) {
        cols.push(col);
        vals.push(payload[col]);
      }
    }
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows } = await query(
      `INSERT INTO coupons (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
      vals
    );
    const data = rows[0];

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'coupon_created',
      entityType: 'coupon',
      entityId: data.id,
      after: { code: data.code, type: data.type, value: data.value, expires_at: data.expires_at },
      ip: req.ip,
    });

    res.status(201).json({ coupon: data });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: `Coupon code "${code}" already exists`, code: 'DUPLICATE_COUPON' });
    }
    res.status(400).json({ error: error.message });
  }
});

router.put('/:id', validateBody(couponSchema.partial()), async (req, res) => {
  try {
    const { rows: beforeRows } = await query(
      'SELECT * FROM coupons WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    const before = beforeRows[0] ?? null;

    const body = { ...req.body };
    if (body.code) body.code = body.code.toUpperCase().trim();

    const setClauses = [];
    const vals = [];
    for (const col of COUPON_COLUMNS) {
      if (body[col] !== undefined) {
        vals.push(body[col]);
        setClauses.push(`${col} = $${vals.length}`);
      }
    }
    vals.push(new Date().toISOString());
    setClauses.push(`updated_at = $${vals.length}`);
    vals.push(req.params.id);

    const { rows } = await query(
      `UPDATE coupons SET ${setClauses.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    const data = rows[0];
    if (!data) return res.status(400).json({ error: 'Coupon not found' });

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'coupon_updated',
      entityType: 'coupon',
      entityId: data.id,
      before: before ? { code: before.code, value: before.value, is_active: before.is_active } : undefined,
      after: { code: data.code, value: data.value, is_active: data.is_active },
      ip: req.ip,
    });

    res.json({ coupon: data });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: error.message, code: 'DUPLICATE_COUPON' });
    }
    res.status(400).json({ error: error.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const { rows: beforeRows } = await query(
      'SELECT id, code FROM coupons WHERE id = $1 LIMIT 1',
      [req.params.id]
    );
    const before = beforeRows[0] ?? null;

    await query('DELETE FROM coupons WHERE id = $1', [req.params.id]);

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'coupon_deleted',
      entityType: 'coupon',
      entityId: req.params.id,
      before,
      ip: req.ip,
    });

    res.status(204).send();
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

export default router;
