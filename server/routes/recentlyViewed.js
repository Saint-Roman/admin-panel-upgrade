import { Router } from 'express';
import { supabaseAnon } from '../config/supabase.js';
import { query } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { computeAvailableStock } from '../lib/stockStatus.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

const FULL_PII_ROLES = new Set(['admin', 'manager']);

function maskEmail(email) {
  if (!email) return null;
  const [local, domain] = String(email).split('@');
  if (!domain) return '***';
  return `${local.slice(0, 2)}***@${domain}`;
}

function maskPhone(phone) {
  if (!phone) return null;
  const str = String(phone).trim();
  if (str.length <= 4) return '****';
  return `${'*'.repeat(Math.max(2, str.length - 4))}${str.slice(-4)}`;
}

async function resolveOptionalCustomer(req) {
  const authHeader = req.headers.authorization ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return null;

  const { data, error } = await supabaseAnon.auth.getUser(token);
  if (error || !data?.user) return null;

  const { rows } = await query(
    'SELECT id, name, email FROM customers WHERE auth_user_id = $1 LIMIT 1',
    [data.user.id]
  );

  return rows[0] || null;
}

async function getSettings() {
  const { rows } = await query('SELECT * FROM recently_viewed_settings WHERE id = 1 LIMIT 1');
  return (
    rows[0] || {
      id: 1,
      enabled: true,
      max_items: 6,
      sort_by: 'recently_viewed',
      only_in_stock: false,
      dedup_window_minutes: 30,
    }
  );
}

// ─── Public storefront handlers (mounted inside routes/public.js) ───────

export async function recordRecentlyViewed(req, res) {
  const { product_id, visitor_id } = req.body || {};
  if (!product_id) return res.status(400).json({ error: 'product_id is required' });

  const customer = await resolveOptionalCustomer(req);
  const cleanVisitorId = visitor_id ? String(visitor_id).trim().slice(0, 128) : null;

  if (!customer && !cleanVisitorId) {
    return res.status(400).json({ error: 'visitor_id or authenticated customer is required' });
  }

  const settings = await getSettings();
  const windowMinutes = Math.max(1, Number(settings.dedup_window_minutes) || 30);
  const windowMs = windowMinutes * 60 * 1000;
  const nowIso = new Date().toISOString();

  let existing;
  try {
    const findSql = customer
      ? 'SELECT id, view_count, last_viewed_at FROM recently_viewed_products WHERE product_id = $1 AND customer_id = $2 LIMIT 1'
      : 'SELECT id, view_count, last_viewed_at FROM recently_viewed_products WHERE product_id = $1 AND customer_id IS NULL AND visitor_id = $2 LIMIT 1';
    const findParams = customer ? [product_id, customer.id] : [product_id, cleanVisitorId];
    const { rows } = await query(findSql, findParams);
    existing = rows[0] || null;
  } catch (findErr) {
    return res.status(500).json({ error: findErr.message });
  }

  if (existing) {
    const elapsedMs = Date.now() - new Date(existing.last_viewed_at).getTime();
    if (elapsedMs < windowMs) {
      return res.json({ recorded: false, deduplicated: true, view_count: existing.view_count });
    }

    try {
      const { rows } = cleanVisitorId
        ? await query(
            `UPDATE recently_viewed_products
             SET view_count = $1, last_viewed_at = $2, visitor_id = $3
             WHERE id = $4
             RETURNING view_count, last_viewed_at`,
            [existing.view_count + 1, nowIso, cleanVisitorId, existing.id]
          )
        : await query(
            `UPDATE recently_viewed_products
             SET view_count = $1, last_viewed_at = $2
             WHERE id = $3
             RETURNING view_count, last_viewed_at`,
            [existing.view_count + 1, nowIso, existing.id]
          );
      return res.json({ recorded: true, deduplicated: false, ...rows[0] });
    } catch (updErr) {
      return res.status(500).json({ error: updErr.message });
    }
  }

  try {
    const { rows } = await query(
      `INSERT INTO recently_viewed_products (product_id, customer_id, visitor_id, view_count, last_viewed_at)
       VALUES ($1, $2, $3, 1, $4)
       RETURNING view_count, last_viewed_at`,
      [product_id, customer ? customer.id : null, cleanVisitorId, nowIso]
    );
    res.status(201).json({ recorded: true, deduplicated: false, ...rows[0] });
  } catch (insErr) {
    // Handle concurrent insert race gracefully
    if (insErr.code === '23505') {
      return res.json({ recorded: false, deduplicated: true });
    }
    return res.status(400).json({ error: insErr.message });
  }
}

export async function getPublicRecentlyViewed(req, res) {
  const settings = await getSettings();
  if (!settings.enabled) {
    return res.json({ items: [], enabled: false, settings });
  }

  const customer = await resolveOptionalCustomer(req);
  const cleanVisitorId = req.query.visitor_id ? String(req.query.visitor_id).trim() : null;

  if (!customer && !cleanVisitorId) {
    return res.json({ items: [], enabled: true, settings });
  }

  const ownerFilter = customer ? 'rvp.customer_id = $1' : 'rvp.customer_id IS NULL AND rvp.visitor_id = $1';
  const ownerParam = customer ? customer.id : cleanVisitorId;
  const orderBy =
    settings.sort_by === 'most_viewed'
      ? 'rvp.view_count DESC, rvp.last_viewed_at DESC'
      : 'rvp.last_viewed_at DESC';

  let rows;
  try {
    const result = await query(
      `SELECT rvp.id, rvp.view_count, rvp.last_viewed_at,
              p.id AS p_id, p.name AS p_name, p.slug AS p_slug, p.image_url AS p_image_url,
              p.base_price AS p_base_price, p.compare_at_price AS p_compare_at_price,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'stock_quantity', pv.stock_quantity,
                  'reserved_quantity', pv.reserved_quantity,
                  'damaged_quantity', pv.damaged_quantity,
                  'quarantined_quantity', pv.quarantined_quantity
                ))
                FROM product_variants pv
                WHERE pv.product_id = p.id
              ), '[]'::json) AS product_variants
       FROM recently_viewed_products rvp
       INNER JOIN products p ON p.id = rvp.product_id AND p.status = 'active'
       WHERE ${ownerFilter}
       ORDER BY ${orderBy}`,
      [ownerParam]
    );
    rows = result.rows;
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  let items = rows
    .filter((row) => {
      if (!settings.only_in_stock) return true;
      const variants = row.product_variants || [];
      return variants.some((v) => computeAvailableStock(v) > 0);
    })
    .slice(0, Math.max(1, Number(settings.max_items) || 6))
    .map((row) => ({
      id: row.p_id,
      name: row.p_name,
      slug: row.p_slug,
      image_url: row.p_image_url,
      base_price: row.p_base_price,
      compare_at_price: row.p_compare_at_price,
      view_count: row.view_count,
      last_viewed_at: row.last_viewed_at,
    }));

  res.json({ items, enabled: true, settings });
}

// ─── Admin routes (/api/recently-viewed) ────────────────────────────────

router.get('/settings', requireAuth, requirePermission('products.view'), async (req, res) => {
  const settings = await getSettings();
  res.json({ settings });
});

router.put('/settings', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { enabled, max_items, sort_by, only_in_stock, dedup_window_minutes } = req.body;
  const patch = { id: 1, updated_at: new Date().toISOString() };

  if (enabled !== undefined) patch.enabled = Boolean(enabled);
  if (only_in_stock !== undefined) patch.only_in_stock = Boolean(only_in_stock);
  if (max_items !== undefined) {
    const n = Math.floor(Number(max_items));
    if (!Number.isFinite(n) || n < 1 || n > 24) {
      return res.status(400).json({ error: 'max_items must be between 1 and 24' });
    }
    patch.max_items = n;
  }
  if (dedup_window_minutes !== undefined) {
    const m = Math.floor(Number(dedup_window_minutes));
    if (!Number.isFinite(m) || m < 1 || m > 1440) {
      return res.status(400).json({ error: 'dedup_window_minutes must be between 1 and 1440' });
    }
    patch.dedup_window_minutes = m;
  }
  if (sort_by !== undefined) {
    if (sort_by !== 'recently_viewed' && sort_by !== 'most_viewed') {
      return res.status(400).json({ error: 'sort_by must be recently_viewed or most_viewed' });
    }
    patch.sort_by = sort_by;
  }

  const cols = Object.keys(patch);
  const vals = cols.map((k) => patch[k]);
  const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
  const updateAssignments = cols
    .filter((c) => c !== 'id')
    .map((c) => `${c} = EXCLUDED.${c}`)
    .join(', ');

  let data;
  try {
    const result = await query(
      `INSERT INTO recently_viewed_settings (${cols.join(', ')})
       VALUES (${placeholders})
       ON CONFLICT (id) DO UPDATE SET ${updateAssignments}
       RETURNING *`,
      vals
    );
    data = result.rows[0];
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'update_recently_viewed_settings',
    entityType: 'recently_viewed_settings',
    entityId: '1',
    details: patch,
  });

  res.json({ settings: data });
});

router.get('/', requireAuth, requirePermission('products.view'), async (req, res) => {
  const { product_id, date_from, date_to, visitor_type, search, sort } = req.query;
  const canViewPii = FULL_PII_ROLES.has(req.user?.role);

  const conditions = [];
  const params = [];

  if (product_id) {
    params.push(product_id);
    conditions.push(`rvp.product_id = $${params.length}`);
  }
  if (date_from) {
    params.push(new Date(date_from).toISOString());
    conditions.push(`rvp.last_viewed_at >= $${params.length}`);
  }
  if (date_to) {
    const end = new Date(date_to);
    end.setHours(23, 59, 59, 999);
    params.push(end.toISOString());
    conditions.push(`rvp.last_viewed_at <= $${params.length}`);
  }
  if (visitor_type === 'customer') conditions.push('rvp.customer_id IS NOT NULL');
  if (visitor_type === 'guest') conditions.push('rvp.customer_id IS NULL');

  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderBy =
    sort === 'most_viewed'
      ? 'rvp.view_count DESC, rvp.last_viewed_at DESC'
      : 'rvp.last_viewed_at DESC';

  let rows;
  let settings;
  try {
    const [dataRes, loadedSettings] = await Promise.all([
      query(
        `SELECT rvp.id, rvp.product_id, rvp.customer_id, rvp.visitor_id, rvp.view_count, rvp.last_viewed_at, rvp.created_at,
                p.id AS p_id, p.name AS p_name, p.slug AS p_slug, p.sku AS p_sku, p.image_url AS p_image_url,
                c.id AS c_id, c.name AS c_name, c.email AS c_email, c.phone AS c_phone
         FROM recently_viewed_products rvp
         LEFT JOIN products p ON p.id = rvp.product_id
         LEFT JOIN customers c ON c.id = rvp.customer_id
         ${whereSql}
         ORDER BY ${orderBy}`,
        params
      ),
      getSettings(),
    ]);
    rows = dataRes.rows;
    settings = loadedSettings;
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  let items = rows.map((row) => {
    const isCustomer = Boolean(row.customer_id);
    const product = row.p_id
      ? {
          id: row.p_id,
          name: row.p_name,
          slug: row.p_slug,
          sku: row.p_sku,
          image_url: row.p_image_url,
        }
      : null;
    const customerRef = row.c_id
      ? {
          id: row.c_id,
          name: row.c_name,
          email: canViewPii ? row.c_email : maskEmail(row.c_email),
          phone: canViewPii ? row.c_phone : maskPhone(row.c_phone),
        }
      : null;

    return {
      id: row.id,
      product_id: row.product_id,
      product,
      visitor_type: isCustomer ? 'customer' : 'guest',
      customer: customerRef,
      visitor_id: row.visitor_id,
      visitor_reference: isCustomer
        ? customerRef?.name || customerRef?.email || row.customer_id
        : row.visitor_id
          ? `Guest (${row.visitor_id.slice(0, 12)})`
          : 'Guest',
      view_count: row.view_count,
      last_viewed_at: row.last_viewed_at,
      created_at: row.created_at,
    };
  });

  if (search && String(search).trim()) {
    const q = String(search).trim().toLowerCase();
    items = items.filter(
      (i) =>
        (i.product?.name || '').toLowerCase().includes(q) ||
        (i.product_id || '').toLowerCase().includes(q) ||
        (i.visitor_reference || '').toLowerCase().includes(q) ||
        (i.visitor_id || '').toLowerCase().includes(q)
    );
  }

  const totalViews = items.reduce((sum, i) => sum + (i.view_count || 0), 0);
  const customerViews = items.filter((i) => i.visitor_type === 'customer').reduce((sum, i) => sum + (i.view_count || 0), 0);
  const guestViews = totalViews - customerViews;
  const uniqueProducts = new Set(items.map((i) => i.product_id)).size;

  res.json({
    items,
    total: items.length,
    summary: {
      total_records: items.length,
      total_views: totalViews,
      customer_views: customerViews,
      guest_views: guestViews,
      unique_products: uniqueProducts,
    },
    settings,
  });
});

export default router;
