import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';

const router = Router();
router.use(requireAuth, requirePermission('marketing.manage'));

const CAMPAIGN_COLUMNS = [
  'name',
  'channel',
  'spend',
  'coupon_code',
  'start_date',
  'end_date',
  'status',
  'notes',
  'campaign_type',
  'audience_segment',
  'description',
  'scheduled_at',
  'sent_count',
  'failed_count',
];

// List campaigns with attributed performance computed from real orders.
// A campaign's revenue/orders come from orders whose coupon_code matches the campaign's
// coupon_code — never manually entered. ROAS = attributed revenue / spend.
router.get('/', requireAuth, async (req, res) => {
  try {
    const [{ rows: campaigns }, { rows: orders }] = await Promise.all([
      query('SELECT * FROM marketing_campaigns ORDER BY created_at DESC'),
      query(
        `SELECT coupon_code, total, status
         FROM orders
         WHERE coupon_code IS NOT NULL
           AND status NOT IN ('cancelled', 'refund_completed')`
      ),
    ]);

    const statsByCoupon = new Map();
    for (const order of orders) {
      const s = statsByCoupon.get(order.coupon_code) || { revenue: 0, orders: 0 };
      s.revenue += Number(order.total);
      s.orders += 1;
      statsByCoupon.set(order.coupon_code, s);
    }

    const rows = campaigns.map((c) => {
      const stat = c.coupon_code ? statsByCoupon.get(c.coupon_code) : null;
      const revenue = stat ? stat.revenue : 0;
      const attributedOrders = stat ? stat.orders : 0;
      const spend = Number(c.spend);
      return {
        ...c,
        attributed_revenue: revenue,
        attributed_orders: attributedOrders,
        roas: spend > 0 ? Number((revenue / spend).toFixed(2)) : null,
      };
    });

    const summary = {
      total_spend: rows.reduce((sum, r) => sum + Number(r.spend), 0),
      attributed_revenue: rows.reduce((sum, r) => sum + r.attributed_revenue, 0),
      attributed_orders: rows.reduce((sum, r) => sum + r.attributed_orders, 0),
    };
    summary.overall_roas =
      summary.total_spend > 0
        ? Number((summary.attributed_revenue / summary.total_spend).toFixed(2))
        : null;

    res.json({ campaigns: rows, summary });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const cols = [];
    const vals = [];
    for (const col of CAMPAIGN_COLUMNS) {
      if (req.body[col] !== undefined) {
        cols.push(col);
        vals.push(req.body[col]);
      }
    }
    if (cols.length === 0) {
      return res.status(400).json({ error: 'No valid marketing campaign fields provided' });
    }
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows } = await query(
      `INSERT INTO marketing_campaigns (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
      vals
    );
    const data = rows[0];

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'campaign_created',
      entityType: 'marketing_campaign',
      entityId: data.id,
      after: { name: data.name, channel: data.channel, status: data.status },
      ip: req.ip,
    });
    res.status(201).json({ campaign: data });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const setClauses = [];
    const vals = [];
    for (const col of CAMPAIGN_COLUMNS) {
      if (req.body[col] !== undefined) {
        vals.push(req.body[col]);
        setClauses.push(`${col} = $${vals.length}`);
      }
    }
    vals.push(new Date().toISOString());
    setClauses.push(`updated_at = $${vals.length}`);
    vals.push(req.params.id);

    const { rows } = await query(
      `UPDATE marketing_campaigns SET ${setClauses.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    const data = rows[0];
    if (!data) return res.status(400).json({ error: 'Marketing campaign not found' });

    await logAudit({
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'campaign_updated',
      entityType: 'marketing_campaign',
      entityId: data.id,
      after: { name: data.name, status: data.status },
      ip: req.ip,
    });
    res.json({ campaign: data });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/:id', requireAuth, async (req, res) => {
  try {
    await query('DELETE FROM marketing_campaigns WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

export default router;
