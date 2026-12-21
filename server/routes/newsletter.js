import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

router.use(requireAuth);

// GET /api/newsletter — the signup list for the admin.
router.get('/', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const { subscribed } = req.query;

  const conditions = [];
  const params = [];

  if (subscribed === 'true') {
    params.push(true);
    conditions.push(`is_subscribed = $${params.length}`);
  } else if (subscribed === 'false') {
    params.push(false);
    conditions.push(`is_subscribed = $${params.length}`);
  }

  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const dataParams = [...params, limit, offset];

  try {
    const [dataRes, countRes] = await Promise.all([
      query(
        `SELECT id, email, source, is_subscribed, unsubscribed_at, created_at
         FROM newsletter_subscribers
         ${whereSql}
         ORDER BY created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        dataParams
      ),
      query(
        `SELECT COUNT(*)::int AS total FROM newsletter_subscribers ${whereSql}`,
        params
      ),
    ]);

    const data = dataRes.rows;
    const count = countRes.rows[0]?.total;
    res.json({ subscribers: data, total: count ?? data.length, limit, offset });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/newsletter/export — the whole subscribed list as CSV, for importing into whichever
// email tool the store ends up using.
router.get('/export', requireRole('admin'), async (req, res) => {
  let rows;
  try {
    const result = await query(
      `SELECT email, source, is_subscribed, created_at
       FROM newsletter_subscribers
       WHERE is_subscribed = true
       ORDER BY created_at DESC`
    );
    rows = result.rows;
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  // Prefix any value starting with = + - @ with a quote so spreadsheet apps treat it as text
  // rather than a formula — an address like "=cmd|..." in a CSV is a known injection vector.
  const cell = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  };

  const csv = [
    'email,source,subscribed,signed_up_at',
    ...rows.map((r) => [r.email, r.source, r.is_subscribed, r.created_at].map(cell).join(',')),
  ].join('\r\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="saint-roman-newsletter-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
});

// PUT /api/newsletter/:id — flip a subscriber on or off. Unsubscribes are a state change
// rather than a delete so the opt-out is retained.
router.put('/:id', requireRole('admin'), async (req, res) => {
  const isSubscribed = Boolean(req.body?.is_subscribed);
  const now = new Date().toISOString();

  try {
    const { rows } = await query(
      `UPDATE newsletter_subscribers
       SET is_subscribed = $1, unsubscribed_at = $2, updated_at = $3
       WHERE id = $4
       RETURNING id, email, is_subscribed, unsubscribed_at`,
      [isSubscribed, isSubscribed ? null : now, now, req.params.id]
    );
    if (!rows[0]) return res.status(400).json({ error: 'Subscriber not found' });
    res.json({ subscriber: rows[0] });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

export default router;
