import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { computeAvailableStock, computeStockStatus } from '../lib/stockStatus.js';
import { adjustStock, requirePermission } from '../lib/inventoryLedger.js';
import { logAudit } from '../lib/audit.js';

const router = Router();

function applyFilters(query, { category }) {
  if (category) query = query.eq('products.category_id', category);
  return query;
}

const VARIANT_SELECT =
  'id, sku, barcode, size, cup_size, color, price, stock_quantity, reserved_quantity, inbound_quantity, damaged_quantity, quarantined_quantity, safety_stock, lead_time_days, low_stock_threshold, reorder_override_qty, reorder_override_reason, reorder_override_at, reorder_override_by, products!inner(id, name, image_url, category_id, category:categories(id, name))';

function decorate(variant, demand30dByVariant) {
  const { products: product, ...rest } = variant;
  const available = computeAvailableStock(variant);
  const status = computeStockStatus(variant);
  const unitsSold30d = demand30dByVariant.get(variant.id) || 0;
  const avgDailyDemand = Math.round((unitsSold30d / 30) * 100) / 100;
  const leadTimeDays = Number(variant.lead_time_days ?? 7);
  const safetyStock = Number(variant.safety_stock ?? 0);
  const inbound = Number(variant.inbound_quantity ?? 0);
  const reorderPoint = Math.ceil(avgDailyDemand * leadTimeDays + safetyStock);
  const calculatedReorderQty = Math.max(0, reorderPoint - (available + inbound));
  const hasOverride = variant.reorder_override_qty !== null && variant.reorder_override_qty !== undefined;
  const suggestedReorderQty = hasOverride ? Math.max(0, Number(variant.reorder_override_qty)) : calculatedReorderQty;
  const daysOfCover = avgDailyDemand > 0 ? Math.round((available / avgDailyDemand) * 10) / 10 : null;

  return {
    ...rest,
    product,
    available,
    status,
    units_sold_30d: unitsSold30d,
    avg_daily_demand: avgDailyDemand,
    reorder_point: reorderPoint,
    calculated_reorder_qty: calculatedReorderQty,
    suggested_reorder_qty: suggestedReorderQty,
    days_of_cover: daysOfCover,
  };
}

router.get('/', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const { search, category, stock_status } = req.query;
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  let query = applyFilters(supabaseAdmin.from('product_variants').select(VARIANT_SELECT), { category }).order(
    'stock_quantity',
    { ascending: true }
  );

  const [{ data, error }, { data: recentOrderItems, error: orderItemsErr }] = await Promise.all([
    query,
    supabaseAdmin
      .from('order_items')
      .select('variant_id, quantity, created_at, orders!inner(status)')
      .neq('orders.status', 'cancelled')
      .gte('created_at', thirtyDaysAgo),
  ]);

  if (error) return res.status(500).json({ error: error.message });

  const demand30dByVariant = new Map();
  if (!orderItemsErr) {
    for (const row of recentOrderItems || []) {
      if (!row.variant_id) continue;
      demand30dByVariant.set(
        row.variant_id,
        (demand30dByVariant.get(row.variant_id) || 0) + Math.max(0, Number(row.quantity || 0))
      );
    }
  }

  let variants = (data || []).map((v) => decorate(v, demand30dByVariant));

  if (search && String(search).trim()) {
    const q = String(search).trim().toLowerCase();
    variants = variants.filter(
      (v) =>
        (v.sku || '').toLowerCase().includes(q) ||
        (v.barcode || '').toLowerCase().includes(q) ||
        (v.product?.name || '').toLowerCase().includes(q)
    );
  }

  const counts = { all: variants.length, in_stock: 0, low_stock: 0, out_of_stock: 0, reorder_now: 0 };
  for (const v of variants) {
    counts[v.status] += 1;
    if (v.suggested_reorder_qty > 0) counts.reorder_now += 1;
  }

  if (stock_status === 'reorder_now') {
    variants = variants.filter((v) => v.suggested_reorder_qty > 0);
  } else if (stock_status) {
    variants = variants.filter((v) => v.status === stock_status);
  }

  res.json({ variants, counts });
});

router.get('/back-in-stock', requireAuth, requirePermission('inventory.view'), async (_req, res) => {
  const { data, error } = await supabaseAdmin
    .from('back_in_stock_alerts')
    .select('*, variant:product_variants(id, sku, size, cup_size, color, stock_quantity, products(id, name))')
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });

  const byVariant = new Map();
  const bySize = new Map();

  for (const row of data || []) {
    if (row.status !== 'pending') continue;
    const v = row.variant;
    const sizeKey = row.size || (v?.cup_size ? `${v.size || ''}${v.cup_size}` : v?.size) || 'One Size';
    bySize.set(sizeKey, (bySize.get(sizeKey) || 0) + 1);

    if (!byVariant.has(row.variant_id)) {
      byVariant.set(row.variant_id, {
        variant_id: row.variant_id,
        product_name: v?.products?.name || '—',
        sku: v?.sku || '—',
        size: sizeKey,
        color: row.color || v?.color || '—',
        on_hand: Number(v?.stock_quantity ?? 0),
        pending_count: 0,
      });
    }
    byVariant.get(row.variant_id).pending_count += 1;
  }

  res.json({
    alerts: data || [],
    demand_by_variant: Array.from(byVariant.values()).sort((a, b) => b.pending_count - a.pending_count),
    demand_by_size: Array.from(bySize.entries())
      .map(([size, count]) => ({ size, count }))
      .sort((a, b) => b.count - a.count),
  });
});

router.get('/dead-stock-size-run', requireAuth, requirePermission('inventory.view'), async (_req, res) => {
  const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();

  const [{ data: variants, error: vErr }, { data: recentSales, error: sErr }] = await Promise.all([
    supabaseAdmin.from('product_variants').select(VARIANT_SELECT),
    supabaseAdmin
      .from('order_items')
      .select('variant_id, quantity, orders!inner(status)')
      .neq('orders.status', 'cancelled')
      .gte('created_at', sixtyDaysAgo),
  ]);

  if (vErr) return res.status(500).json({ error: vErr.message });
  if (sErr) return res.status(500).json({ error: sErr.message });

  const sold60dByVariant = new Map();
  for (const row of recentSales || []) {
    if (!row.variant_id) continue;
    sold60dByVariant.set(
      row.variant_id,
      (sold60dByVariant.get(row.variant_id) || 0) + Math.max(0, Number(row.quantity || 0))
    );
  }

  const deadStock = [];
  const productSizeRuns = new Map();

  for (const v of variants || []) {
    const sold60d = sold60dByVariant.get(v.id) || 0;
    const available = computeAvailableStock(v);
    const sizeLabel = v.cup_size ? `${v.size || ''}${v.cup_size}` : v.size || 'One Size';

    if (sold60d === 0 && Number(v.stock_quantity || 0) > 0) {
      deadStock.push({
        variant_id: v.id,
        product_name: v.products?.name || '—',
        sku: v.sku || '—',
        size: sizeLabel,
        color: v.color || '—',
        on_hand: Number(v.stock_quantity || 0),
        available,
        days_without_sale: '60+',
      });
    }

    const pId = v.products?.id;
    if (pId) {
      if (!productSizeRuns.has(pId)) {
        productSizeRuns.set(pId, {
          product_id: pId,
          product_name: v.products?.name || '—',
          sizes: [],
        });
      }
      productSizeRuns.get(pId).sizes.push({
        variant_id: v.id,
        sku: v.sku || '—',
        size: sizeLabel,
        color: v.color || '—',
        available,
        sold_60d: sold60d,
        sell_through_days: sold60d > 0 ? Math.round((available / (sold60d / 60)) * 10) / 10 : null,
      });
    }
  }

  const sizeRunReport = Array.from(productSizeRuns.values())
    .map((p) => {
      const sorted = [...p.sizes].sort((a, b) => {
        if (a.available === 0 && b.available > 0) return -1;
        if (b.available === 0 && a.available > 0) return 1;
        if (a.sell_through_days !== null && b.sell_through_days !== null) {
          return a.sell_through_days - b.sell_through_days;
        }
        return b.sold_60d - a.sold_60d;
      });
      return {
        ...p,
        fastest_selling_out: sorted[0] || null,
        sizes: sorted,
      };
    })
    .filter((p) => p.sizes.some((s) => s.sold_60d > 0 || s.available === 0));

  res.json({ dead_stock: deadStock, size_runs: sizeRunReport });
});

router.get('/:variantId/history', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const [{ data: adjustments, error }, { data: variantRow, error: varErr }, { data: usersData }] = await Promise.all([
    supabaseAdmin
      .from('inventory_adjustments')
      .select('*')
      .eq('variant_id', req.params.variantId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true }),
    supabaseAdmin.from('product_variants').select('id, stock_quantity').eq('id', req.params.variantId).maybeSingle(),
    supabaseAdmin.auth.admin.listUsers().catch(() => ({ data: { users: [] } })),
  ]);

  if (error) return res.status(500).json({ error: error.message });
  if (varErr) return res.status(500).json({ error: varErr.message });

  const emailById = new Map((usersData?.users || []).map((u) => [u.id, u.email]));

  let running = 0;
  let ledgerSum = 0;
  const chronological = (adjustments || []).map((a) => {
    const bucket = a.bucket || 'on_hand';
    const qty = Number(a.change_quantity || 0);
    if (bucket === 'on_hand' || bucket === 'stock_quantity') {
      running += qty;
      ledgerSum += qty;
    }
    return {
      ...a,
      type: qty > 0 ? 'in' : qty < 0 ? 'out' : 'adjustment',
      running_balance: a.balance_after !== undefined && a.balance_after !== null ? Number(a.balance_after) : running,
      actor_email: a.created_by ? emailById.get(a.created_by) || null : null,
    };
  });

  const onHand = Number(variantRow?.stock_quantity ?? 0);
  res.json({
    adjustments: chronological.reverse(),
    summary: {
      on_hand: onHand,
      ledger_sum: ledgerSum,
      matches: ledgerSum === onHand,
      discrepancy: onHand - ledgerSum,
    },
  });
});

router.put('/:variantId/reorder-override', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { override_qty, reason } = req.body;
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmedReason) {
    return res.status(400).json({ error: 'A reason is required when setting or clearing a reorder override' });
  }

  const isClearing = override_qty === null || override_qty === '' || override_qty === undefined;
  let nextQty = null;
  if (!isClearing) {
    nextQty = Number(override_qty);
    if (!Number.isFinite(nextQty) || !Number.isInteger(nextQty) || nextQty < 0) {
      return res.status(400).json({ error: 'override_qty must be a non-negative integer' });
    }
  }

  const updates = {
    reorder_override_qty: nextQty,
    reorder_override_reason: isClearing ? null : trimmedReason,
    reorder_override_at: isClearing ? null : new Date().toISOString(),
    reorder_override_by: isClearing ? null : req.user?.email || null,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabaseAdmin
    .from('product_variants')
    .update(updates)
    .eq('id', req.params.variantId)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user?.email,
    action: isClearing ? 'clear_reorder_override' : 'set_reorder_override',
    entityType: 'product_variant',
    entityId: req.params.variantId,
    details: { override_qty: nextQty, reason: trimmedReason },
  });

  res.json({ variant: data });
});

router.put('/:variantId/threshold', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { low_stock_threshold } = req.body;
  const isEmpty = low_stock_threshold === null || low_stock_threshold === '' || low_stock_threshold === undefined;
  const value = isEmpty ? null : Number(low_stock_threshold);

  if (!isEmpty && (!Number.isFinite(value) || value < 0)) {
    return res
      .status(400)
      .json({ error: 'low_stock_threshold must be a non-negative number, or empty to reset to the default' });
  }

  const { data, error } = await supabaseAdmin
    .from('product_variants')
    .update({ low_stock_threshold: value, updated_at: new Date().toISOString() })
    .eq('id', req.params.variantId)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json({ variant: data });
});

router.put('/:variantId/planning', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { low_stock_threshold, safety_stock, lead_time_days } = req.body;
  const updates = { updated_at: new Date().toISOString() };

  if (low_stock_threshold !== undefined) {
    const isEmpty = low_stock_threshold === null || low_stock_threshold === '';
    const value = isEmpty ? null : Number(low_stock_threshold);
    if (!isEmpty && (!Number.isFinite(value) || value < 0)) {
      return res.status(400).json({ error: 'low_stock_threshold must be non-negative' });
    }
    updates.low_stock_threshold = value;
  }

  if (safety_stock !== undefined) {
    const val = Number(safety_stock);
    if (!Number.isFinite(val) || val < 0) {
      return res.status(400).json({ error: 'safety_stock must be a non-negative integer' });
    }
    updates.safety_stock = Math.floor(val);
  }

  if (lead_time_days !== undefined) {
    const val = Number(lead_time_days);
    if (!Number.isFinite(val) || val < 1) {
      return res.status(400).json({ error: 'lead_time_days must be at least 1' });
    }
    updates.lead_time_days = Math.floor(val);
  }

  const { data, error } = await supabaseAdmin
    .from('product_variants')
    .update(updates)
    .eq('id', req.params.variantId)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'update_inventory_planning',
    entityType: 'product_variant',
    entityId: req.params.variantId,
    details: updates,
  });

  res.json({ variant: data });
});

router.post('/adjust', requireAuth, requirePermission('inventory.adjust'), async (req, res) => {
  const { variant_id, change_quantity, reason, note, allow_negative } = req.body;
  const delta = Number(change_quantity);

  if (!variant_id || !Number.isFinite(delta) || delta === 0 || !reason) {
    return res.status(400).json({ error: 'variant_id, non-zero change_quantity, and reason are required' });
  }

  try {
    const snapshot = await adjustStock({
      variantId: variant_id,
      delta,
      reason,
      note: note || null,
      actorId: req.user.id,
      actorEmail: req.user.email,
      allowNegative: Boolean(allow_negative),
    });

    res.json(snapshot);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
  }
});

export default router;
