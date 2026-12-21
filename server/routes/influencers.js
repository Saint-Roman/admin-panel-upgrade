import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';

const router = Router();
router.use(requireAuth, requirePermission('marketing.manage'));

const INFLUENCER_COLUMNS = [
  'name',
  'email',
  'coupon_code',
  'commission_percent',
  'phone',
  'platform',
  'handle',
  'profile_url',
  'commission_type',
  'is_active',
];

router.get('/', requireAuth, async (req, res) => {
  try {
    const [{ rows: influencers }, { rows: orders }] = await Promise.all([
      query('SELECT * FROM influencers'),
      query(
        `SELECT coupon_code, total, status
         FROM orders
         WHERE coupon_code IS NOT NULL
           AND status NOT IN ('cancelled', 'refund_completed')`
      ),
    ]);

    const salesByCoupon = new Map();
    for (const order of orders) {
      salesByCoupon.set(order.coupon_code, (salesByCoupon.get(order.coupon_code) || 0) + Number(order.total));
    }

    const rows = influencers.map((inf) => {
      const sales = inf.coupon_code ? salesByCoupon.get(inf.coupon_code) || 0 : 0;
      return {
        ...inf,
        sales,
        commission_earned: (sales * inf.commission_percent) / 100,
      };
    });

    res.json({ influencers: rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const cols = [];
    const vals = [];
    for (const col of INFLUENCER_COLUMNS) {
      if (req.body[col] !== undefined) {
        cols.push(col);
        vals.push(req.body[col]);
      }
    }
    if (cols.length === 0) {
      return res.status(400).json({ error: 'No valid influencer fields provided' });
    }
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows } = await query(
      `INSERT INTO influencers (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
      vals
    );
    const data = rows[0];

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'influencer_created',
      entityType: 'influencer',
      entityId: data.id,
      after: { name: data.name, coupon_code: data.coupon_code },
      ip: req.ip,
    });
    res.status(201).json({ influencer: data });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const setClauses = [];
    const vals = [];
    for (const col of INFLUENCER_COLUMNS) {
      if (req.body[col] !== undefined) {
        vals.push(req.body[col]);
        setClauses.push(`${col} = $${vals.length}`);
      }
    }
    vals.push(new Date().toISOString());
    setClauses.push(`updated_at = $${vals.length}`);
    vals.push(req.params.id);

    const { rows } = await query(
      `UPDATE influencers SET ${setClauses.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    const data = rows[0];
    if (!data) return res.status(400).json({ error: 'Influencer not found' });

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'influencer_updated',
      entityType: 'influencer',
      entityId: data.id,
      after: { name: data.name, coupon_code: data.coupon_code, commission_percent: data.commission_percent },
      ip: req.ip,
    });
    res.json({ influencer: data });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/:id', requireAuth, async (req, res) => {
  try {
    await query('DELETE FROM influencers WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

export default router;
