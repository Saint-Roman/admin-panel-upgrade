import { Router } from 'express';
import { query } from '../config/db.js';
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

  let rows;
  try {
    const result = await query(
      `SELECT cw.created_at, cw.variant_id,
              p.id AS product_id, p.name AS product_name, p.slug AS product_slug,
              p.image_url AS product_image_url, p.base_price AS product_base_price,
              p.compare_at_price AS product_compare_at_price, p.status AS product_status,
              pv.id AS v_id, pv.size AS v_size, pv.cup_size AS v_cup_size, pv.color AS v_color
       FROM customer_wishlist cw
       LEFT JOIN products p ON p.id = cw.product_id
       LEFT JOIN product_variants pv ON pv.id = cw.variant_id
       WHERE cw.customer_id IS NULL AND cw.visitor_id = $1
       ORDER BY cw.created_at DESC`,
      [visitorId]
    );
    rows = result.rows;
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  const wishlist = rows
    .filter((row) => row.product_id)
    .map((row) => ({
      id: row.product_id,
      name: row.product_name,
      slug: row.product_slug,
      image_url: row.product_image_url,
      base_price: row.product_base_price,
      compare_at_price: row.product_compare_at_price,
      status: row.product_status,
      variant_id: row.variant_id || null,
      variant_label: row.v_id
        ? [row.v_size, row.v_cup_size, row.v_color].filter(Boolean).join(' / ')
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

  try {
    await query(
      `INSERT INTO customer_wishlist (customer_id, visitor_id, product_id, variant_id)
       VALUES (NULL, $1, $2, $3)`,
      [cleanVisitor, product_id, variant_id || null]
    );
  } catch (err) {
    if (err.code !== '23505') {
      return res.status(500).json({ error: 'Failed to add to wishlist' });
    }
  }
  res.status(201).json({ success: true });
}

export async function removeGuestWishlist(req, res) {
  const visitorId = req.query.visitor_id ? String(req.query.visitor_id).trim() : null;
  if (!visitorId) return res.status(400).json({ error: 'visitor_id query param is required' });

  let rowCount;
  try {
    const result = await query(
      `DELETE FROM customer_wishlist
       WHERE customer_id IS NULL AND visitor_id = $1 AND product_id = $2`,
      [visitorId, req.params.productId]
    );
    rowCount = result.rowCount;
  } catch {
    return res.status(500).json({ error: 'Failed to remove from wishlist' });
  }

  if (!rowCount) return res.status(404).json({ error: 'Not in wishlist' });
  res.json({ success: true });
}

// ─── Customer wishlist merge (mounted at /api/customer/wishlist/merge) ───

wishlistMergeRouter.post('/', requireCustomer, async (req, res) => {
  const { visitor_id, items } = req.body || {};
  const cleanVisitor = visitor_id ? String(visitor_id).trim() : null;

  const incoming = [];
  if (cleanVisitor) {
    try {
      const { rows: guestRows } = await query(
        `SELECT id, product_id, variant_id
         FROM customer_wishlist
         WHERE customer_id IS NULL AND visitor_id = $1`,
        [cleanVisitor]
      );
      for (const row of guestRows) {
        incoming.push({ product_id: row.product_id, variant_id: row.variant_id || null });
      }
    } catch {
      return res.status(500).json({ error: 'Failed to read guest wishlist' });
    }
  }

  if (Array.isArray(items)) {
    for (const item of items) {
      if (item && item.product_id) {
        incoming.push({ product_id: item.product_id, variant_id: item.variant_id || null });
      }
    }
  }

  let existingRows;
  try {
    const result = await query(
      `SELECT id, product_id, variant_id
       FROM customer_wishlist
       WHERE customer_id = $1`,
      [req.customer.id]
    );
    existingRows = result.rows;
  } catch {
    return res.status(500).json({ error: 'Failed to load existing wishlist' });
  }

  const existingByProduct = new Map(existingRows.map((r) => [r.product_id, r]));
  const dedupedToInsert = new Map();
  let mergedCount = 0;

  for (const item of incoming) {
    const existing = existingByProduct.get(item.product_id);
    if (existing) {
      if (!existing.variant_id && item.variant_id) {
        await query(
          `UPDATE customer_wishlist SET variant_id = $1 WHERE id = $2`,
          [item.variant_id, existing.id]
        );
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
    const valueTuples = [];
    const insertParams = [];
    rowsToInsert.forEach((r, idx) => {
      const base = idx * 3;
      valueTuples.push(`($${base + 1}, $${base + 2}, $${base + 3})`);
      insertParams.push(r.customer_id, r.product_id, r.variant_id);
    });
    try {
      await query(
        `INSERT INTO customer_wishlist (customer_id, product_id, variant_id)
         VALUES ${valueTuples.join(', ')}`,
        insertParams
      );
    } catch (insErr) {
      if (insErr.code !== '23505') {
        return res.status(500).json({ error: 'Failed to merge wishlist items' });
      }
    }
    mergedCount = rowsToInsert.length;
  }

  if (cleanVisitor) {
    await query(
      `DELETE FROM customer_wishlist WHERE customer_id IS NULL AND visitor_id = $1`,
      [cleanVisitor]
    );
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

  const conditions = [];
  const params = [];

  if (product_id) {
    params.push(product_id);
    conditions.push(`cw.product_id = $${params.length}`);
  }
  if (customer_id) {
    params.push(customer_id);
    conditions.push(`cw.customer_id = $${params.length}`);
  }
  if (visitor_type === 'customer') {
    conditions.push('cw.customer_id IS NOT NULL');
  }
  if (visitor_type === 'guest') {
    conditions.push('cw.customer_id IS NULL');
  }
  if (date_from) {
    params.push(new Date(date_from).toISOString());
    conditions.push(`cw.created_at >= $${params.length}`);
  }
  if (date_to) {
    const end = new Date(date_to);
    end.setHours(23, 59, 59, 999);
    params.push(end.toISOString());
    conditions.push(`cw.created_at <= $${params.length}`);
  }

  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  let rows;
  try {
    const result = await query(
      `SELECT cw.id, cw.customer_id, cw.visitor_id, cw.product_id, cw.variant_id, cw.created_at,
              p.id AS p_id, p.name AS p_name, p.slug AS p_slug, p.sku AS p_sku, p.image_url AS p_image_url, p.base_price AS p_base_price,
              pv.id AS v_id, pv.sku AS v_sku, pv.size AS v_size, pv.cup_size AS v_cup_size, pv.color AS v_color,
              c.id AS c_id, c.name AS c_name, c.email AS c_email, c.phone AS c_phone
       FROM customer_wishlist cw
       LEFT JOIN products p ON p.id = cw.product_id
       LEFT JOIN product_variants pv ON pv.id = cw.variant_id
       LEFT JOIN customers c ON c.id = cw.customer_id
       ${whereSql}
       ORDER BY cw.created_at DESC`,
      params
    );
    rows = result.rows;
  } catch (err) {
    return res.status(500).json({ error: err.message });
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
          base_price: row.p_base_price,
        }
      : null;
    const variant = row.v_id
      ? {
          id: row.v_id,
          sku: row.v_sku,
          size: row.v_size,
          cup_size: row.v_cup_size,
          color: row.v_color,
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
      variant_id: row.variant_id,
      variant,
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
