import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { requireCustomer } from './customer.js';
import { requirePermission } from '../lib/inventoryLedger.js';

const router = Router();
export const wishlistMergeRouter = Router();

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

// ─── Public guest wishlist handlers (mounted inside routes/public.js) ───

export async function getGuestWishlist(req, res) {
  const visitorId = req.query.visitor_id ? String(req.query.visitor_id).trim() : null;
  if (!visitorId) return res.json({ wishlist: [] });

  const { data, error } = await supabaseAdmin
    .from('customer_wishlist')
    .select(
      'created_at, variant_id, products:product_id(id, name, slug, image_url, base_price, compare_at_price, status), variant:variant_id(id, size, cup_size, color)'
    )
    .is('customer_id', null)
    .eq('visitor_id', visitorId)
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });

  const wishlist = (data || [])
    .filter((row) => row.products)
    .map((row) => ({
      ...row.products,
      variant_id: row.variant_id || null,
      variant_label: row.variant
        ? [row.variant.size, row.variant.cup_size, row.variant.color].filter(Boolean).join(' / ')
        : null,
      wishlisted_at: row.created_at,
    }));

  res.json({ wishlist });
}

export async function addGuestWishlist(req, res) {
  const { visitor_id, product_id, variant_id } = req.body || {};
  const cleanVisitor = visitor_id ? String(visitor_id).trim().slice(0, 128) : null;
  if (!cleanVisitor || !product_id) {
    return res.status(400).json({ error: 'visitor_id and product_id are required' });
  }

  const { error } = await supabaseAdmin.from('customer_wishlist').insert({
    customer_id: null,
    visitor_id: cleanVisitor,
    product_id,
    variant_id: variant_id || null,
  });

  if (error && error.code !== '23505') {
    return res.status(500).json({ error: 'Failed to add to wishlist' });
  }
  res.status(201).json({ success: true });
}

export async function removeGuestWishlist(req, res) {
  const visitorId = req.query.visitor_id ? String(req.query.visitor_id).trim() : null;
  if (!visitorId) return res.status(400).json({ error: 'visitor_id query param is required' });

  const { error, count } = await supabaseAdmin
    .from('customer_wishlist')
    .delete({ count: 'exact' })
    .is('customer_id', null)
    .eq('visitor_id', visitorId)
    .eq('product_id', req.params.productId);

  if (error) return res.status(500).json({ error: 'Failed to remove from wishlist' });
  if (!count) return res.status(404).json({ error: 'Not in wishlist' });
  res.json({ success: true });
}

// ─── Customer wishlist merge (mounted at /api/customer/wishlist/merge) ───

wishlistMergeRouter.post('/', requireCustomer, async (req, res) => {
  const { visitor_id, items } = req.body || {};
  const cleanVisitor = visitor_id ? String(visitor_id).trim() : null;

  const incoming = [];
  if (cleanVisitor) {
    const { data: guestRows, error: guestErr } = await supabaseAdmin
      .from('customer_wishlist')
      .select('id, product_id, variant_id')
      .is('customer_id', null)
      .eq('visitor_id', cleanVisitor);

    if (guestErr) return res.status(500).json({ error: 'Failed to read guest wishlist' });
    for (const row of guestRows || []) {
      incoming.push({ product_id: row.product_id, variant_id: row.variant_id || null });
    }
  }

  if (Array.isArray(items)) {
    for (const item of items) {
      if (item && item.product_id) {
        incoming.push({ product_id: item.product_id, variant_id: item.variant_id || null });
      }
    }
  }

  const { data: existingRows, error: exErr } = await supabaseAdmin
    .from('customer_wishlist')
    .select('id, product_id, variant_id')
    .eq('customer_id', req.customer.id);

  if (exErr) return res.status(500).json({ error: 'Failed to load existing wishlist' });

  const existingByProduct = new Map((existingRows || []).map((r) => [r.product_id, r]));
  const dedupedToInsert = new Map();
  let mergedCount = 0;

  for (const item of incoming) {
    const existing = existingByProduct.get(item.product_id);
    if (existing) {
      if (!existing.variant_id && item.variant_id) {
        await supabaseAdmin
          .from('customer_wishlist')
          .update({ variant_id: item.variant_id })
          .eq('id', existing.id);
      }
      continue;
    }
    if (!dedupedToInsert.has(item.product_id)) {
      dedupedToInsert.set(item.product_id, {
        customer_id: req.customer.id,
        product_id: item.product_id,
        variant_id: item.variant_id || null,
      });
    }
  }

  if (dedupedToInsert.size > 0) {
    const rowsToInsert = Array.from(dedupedToInsert.values());
    const { error: insErr } = await supabaseAdmin.from('customer_wishlist').insert(rowsToInsert);
    if (insErr && insErr.code !== '23505') {
      return res.status(500).json({ error: 'Failed to merge wishlist items' });
    }
    mergedCount = rowsToInsert.length;
  }

  if (cleanVisitor) {
    await supabaseAdmin
      .from('customer_wishlist')
      .delete()
      .is('customer_id', null)
      .eq('visitor_id', cleanVisitor);
  }

  res.json({
    success: true,
    merged_count: mergedCount,
    total_count: existingByProduct.size + mergedCount,
  });
});

// ─── Admin Wishlist Management (/api/wishlist) ──────────────────────────

router.get('/', requireAuth, requirePermission('products.view'), async (req, res) => {
  const { product_id, customer_id, visitor_type, search, date_from, date_to } = req.query;
  const canViewPii = FULL_PII_ROLES.has(req.user?.role);

  let query = supabaseAdmin
    .from('customer_wishlist')
    .select(
      'id, customer_id, visitor_id, product_id, variant_id, created_at, product:products(id, name, slug, sku, image_url, base_price), variant:product_variants(id, sku, size, cup_size, color), customer:customers(id, name, email, phone)'
    )
    .order('created_at', { ascending: false });

  if (product_id) query = query.eq('product_id', product_id);
  if (customer_id) query = query.eq('customer_id', customer_id);
  if (visitor_type === 'customer') query = query.not('customer_id', 'is', null);
  if (visitor_type === 'guest') query = query.is('customer_id', null);
  if (date_from) query = query.gte('created_at', new Date(date_from).toISOString());
  if (date_to) {
    const end = new Date(date_to);
    end.setHours(23, 59, 59, 999);
    query = query.lte('created_at', end.toISOString());
  }

  const { data, error } = await query;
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
      variant_id: row.variant_id,
      variant: row.variant,
      visitor_type: isCustomer ? 'customer' : 'guest',
      customer_id: row.customer_id,
      customer: customerRef,
      visitor_id: row.visitor_id,
      visitor_reference: isCustomer
        ? customerRef?.name || customerRef?.email || row.customer_id
        : row.visitor_id
          ? `Guest (${row.visitor_id.slice(0, 12)})`
          : 'Guest',
      created_at: row.created_at,
    };
  });

  if (search && String(search).trim()) {
    const q = String(search).trim().toLowerCase();
    items = items.filter(
      (i) =>
        (i.product?.name || '').toLowerCase().includes(q) ||
        (i.product?.sku || '').toLowerCase().includes(q) ||
        (i.visitor_reference || '').toLowerCase().includes(q) ||
        (i.customer?.email || '').toLowerCase().includes(q)
    );
  }

  const countsMap = new Map();
  for (const item of items) {
    if (!item.product) continue;
    const cur = countsMap.get(item.product_id) || {
      product_id: item.product_id,
      product_name: item.product.name,
      sku: item.product.sku,
      image_url: item.product.image_url,
      base_price: item.product.base_price,
      total_wishlists: 0,
      customer_wishlists: 0,
      guest_wishlists: 0,
      last_wishlisted_at: item.created_at,
    };
    cur.total_wishlists += 1;
    if (item.visitor_type === 'customer') cur.customer_wishlists += 1;
    else cur.guest_wishlists += 1;
    if (new Date(item.created_at) > new Date(cur.last_wishlisted_at)) {
      cur.last_wishlisted_at = item.created_at;
    }
    countsMap.set(item.product_id, cur);
  }

  const product_counts = Array.from(countsMap.values()).sort((a, b) => b.total_wishlists - a.total_wishlists);
  const customerItems = items.filter((i) => i.visitor_type === 'customer').length;

  res.json({
    items,
    product_counts,
    summary: {
      total_items: items.length,
      customer_items: customerItems,
      guest_items: items.length - customerItems,
      unique_products: product_counts.length,
    },
  });
});

export default router;
