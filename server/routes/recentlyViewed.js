import { Router } from 'express';
import { supabaseAdmin, supabaseAnon } from '../config/supabase.js';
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

  const { data: customer } = await supabaseAdmin
    .from('customers')
    .select('id, name, email')
    .eq('auth_user_id', data.user.id)
    .maybeSingle();

  return customer || null;
}

async function getSettings() {
  const { data } = await supabaseAdmin.from('recently_viewed_settings').select('*').eq('id', 1).maybeSingle();
  return (
    data || {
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

  let existingQuery = supabaseAdmin
    .from('recently_viewed_products')
    .select('id, view_count, last_viewed_at')
    .eq('product_id', product_id);

  if (customer) {
    existingQuery = existingQuery.eq('customer_id', customer.id);
  } else {
    existingQuery = existingQuery.is('customer_id', null).eq('visitor_id', cleanVisitorId);
  }

  const { data: existing, error: findErr } = await existingQuery.maybeSingle();
  if (findErr) return res.status(500).json({ error: findErr.message });

  if (existing) {
    const elapsedMs = Date.now() - new Date(existing.last_viewed_at).getTime();
    if (elapsedMs < windowMs) {
      return res.json({ recorded: false, deduplicated: true, view_count: existing.view_count });
    }

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('recently_viewed_products')
      .update({
        view_count: existing.view_count + 1,
        last_viewed_at: nowIso,
        ...(cleanVisitorId ? { visitor_id: cleanVisitorId } : {}),
      })
      .eq('id', existing.id)
      .select('view_count, last_viewed_at')
      .single();

    if (updErr) return res.status(500).json({ error: updErr.message });
    return res.json({ recorded: true, deduplicated: false, ...updated });
  }

  const { data: inserted, error: insErr } = await supabaseAdmin
    .from('recently_viewed_products')
    .insert({
      product_id,
      customer_id: customer ? customer.id : null,
      visitor_id: cleanVisitorId,
      view_count: 1,
      last_viewed_at: nowIso,
    })
    .select('view_count, last_viewed_at')
    .single();

  if (insErr) {
    // Handle concurrent insert race gracefully
    if (insErr.code === '23505') {
      return res.json({ recorded: false, deduplicated: true });
    }
    return res.status(400).json({ error: insErr.message });
  }

  res.status(201).json({ recorded: true, deduplicated: false, ...inserted });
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

  let query = supabaseAdmin
    .from('recently_viewed_products')
    .select(
      'id, view_count, last_viewed_at, product:products!inner(id, name, slug, image_url, base_price, compare_at_price, status, product_variants(stock_quantity, reserved_quantity, damaged_quantity, quarantined_quantity))'
    )
    .eq('products.status', 'active');

  if (customer) {
    query = query.eq('customer_id', customer.id);
  } else {
    query = query.is('customer_id', null).eq('visitor_id', cleanVisitorId);
  }

  query =
    settings.sort_by === 'most_viewed'
      ? query.order('view_count', { ascending: false }).order('last_viewed_at', { ascending: false })
      : query.order('last_viewed_at', { ascending: false });

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  let items = (data || [])
    .filter((row) => row.product)
    .filter((row) => {
      if (!settings.only_in_stock) return true;
      const variants = row.product.product_variants || [];
      return variants.some((v) => computeAvailableStock(v) > 0);
    })
    .slice(0, Math.max(1, Number(settings.max_items) || 6))
    .map((row) => ({
      id: row.product.id,
      name: row.product.name,
      slug: row.product.slug,
      image_url: row.product.image_url,
      base_price: row.product.base_price,
      compare_at_price: row.product.compare_at_price,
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

  const { data, error } = await supabaseAdmin
    .from('recently_viewed_settings')
    .upsert(patch, { onConflict: 'id' })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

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

  let query = supabaseAdmin
    .from('recently_viewed_products')
    .select(
      'id, product_id, customer_id, visitor_id, view_count, last_viewed_at, created_at, product:products(id, name, slug, sku, image_url), customer:customers(id, name, email, phone)'
    );

  if (product_id) query = query.eq('product_id', product_id);
  if (date_from) query = query.gte('last_viewed_at', new Date(date_from).toISOString());
  if (date_to) {
    const end = new Date(date_to);
    end.setHours(23, 59, 59, 999);
    query = query.lte('last_viewed_at', end.toISOString());
  }
  if (visitor_type === 'customer') query = query.not('customer_id', 'is', null);
  if (visitor_type === 'guest') query = query.is('customer_id', null);

  query =
    sort === 'most_viewed'
      ? query.order('view_count', { ascending: false }).order('last_viewed_at', { ascending: false })
      : query.order('last_viewed_at', { ascending: false });

  const [{ data, error }, settings] = await Promise.all([query, getSettings()]);
  if (error) return res.status(500).json({ error: error.message });

  let items = (data || []).map((row) => {
    const isCustomer = Boolean(row.customer_id);
    const customerRef = row.customer
      ? {
          id: row.customer.id,
          name: row.customer.name,
          email: canViewPii ? row.customer.email : maskEmail(row.customer.email),
          phone: canViewPii ? row.customer.phone : maskPhone(row.customer.phone),
        }
      : null;

    return {
      id: row.id,
      product_id: row.product_id,
      product: row.product,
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
