import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

router.use(requireAuth);

// GET /api/newsletter — the signup list for the admin.
//
// Paged rather than "select everything and count in JS": this table only grows, and an
// unbounded select would eventually either truncate silently at PostgREST's row cap (giving
// a wrong count with no error) or pull the whole list on every page load.
router.get('/', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const { subscribed } = req.query;

  let query = supabaseAdmin
    .from('newsletter_subscribers')
    .select('id, email, source, is_subscribed, unsubscribed_at, created_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (subscribed === 'true') query = query.eq('is_subscribed', true);
  if (subscribed === 'false') query = query.eq('is_subscribed', false);

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

  res.json({ subscribers: data, total: count ?? data.length, limit, offset });
});

// GET /api/newsletter/export — the whole subscribed list as CSV, for importing into whichever
// email tool the store ends up using. Paged internally so this doesn't depend on the row cap.
router.get('/export', requireRole('admin'), async (req, res) => {
  const rows = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from('newsletter_subscribers')
      .select('email, source, is_subscribed, created_at')
      .eq('is_subscribed', true)
      .order('created_at', { ascending: false })
      .range(from, from + PAGE - 1);
    if (error) return res.status(500).json({ error: error.message });
    rows.push(...data);
    if (data.length < PAGE) break;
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
  const { data, error } = await supabaseAdmin
    .from('newsletter_subscribers')
    .update({
      is_subscribed: isSubscribed,
      unsubscribed_at: isSubscribed ? null : new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', req.params.id)
    .select('id, email, is_subscribed, unsubscribed_at')
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json({ subscriber: data });
});

export default router;
