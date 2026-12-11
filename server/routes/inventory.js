import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { computeAvailableStock, computeStockStatus } from '../lib/stockStatus.js';
import { adjustStock, requirePermission } from '../lib/inventoryLedger.js';
import { logAudit } from '../lib/audit.js';

const router = Router();

function applyFilters(query, { search, category }) {
  if (category) query = query.eq('products.category_id', category);
  if (search) {
    const term = `%${search}%`;
    query = query.or(`sku.ilike.${term},barcode.ilike.${term},products.name.ilike.${term}`);
  }
  return query;
}

const VARIANT_SELECT =
  'id, sku, barcode, size, cup_size, color, price, stock_quantity, reserved_quantity, inbound_quantity, damaged_quantity, quarantined_quantity, safety_stock, lead_time_days, low_stock_threshold, products!inner(id, name, image_url, category_id, category:categories(id, name))';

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
  const suggestedReorderQty = Math.max(0, reorderPoint - (available + inbound));
  const daysOfCover = avgDailyDemand > 0 ? Math.round((available / avgDailyDemand) * 10) / 10 : null;

  return {
    ...rest,
    product,
    available,
    status,
    avg_daily_demand: avgDailyDemand,
    reorder_point: reorderPoint,
    suggested_reorder_qty: suggestedReorderQty,
    days_of_cover: daysOfCover,
  };
}

router.get('/', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const { search, category, stock_status } = req.query;
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  let query = applyFilters(supabaseAdmin.from('product_variants').select(VARIANT_SELECT), { search, category }).order(
    'stock_quantity',
    { ascending: true }
  );

  const [{ data, error }, { data: recentDemandRows }] = await Promise.all([
    query,
    supabaseAdmin
      .from('inventory_adjustments')
      .select('variant_id, change_quantity, reason')
      .in('reason', ['order_commit', 'order_reservation'])
      .gte('created_at', thirtyDaysAgo),
  ]);

  if (error) return res.status(500).json({ error: error.message });

  const demand30dByVariant = new Map();
  for (const row of recentDemandRows || []) {
    if (row.change_quantity < 0) {
      demand30dByVariant.set(
        row.variant_id,
        (demand30dByVariant.get(row.variant_id) || 0) + Math.abs(Number(row.change_quantity))
      );
    }
  }

  let variants = (data || []).map((v) => decorate(v, demand30dByVariant));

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

router.get('/:variantId/history', requireAuth, requirePermission('inventory.view'), async (req, res) => {
  const [{ data: adjustments, error }, { data: usersData }] = await Promise.all([
    supabaseAdmin
      .from('inventory_adjustments')
      .select('*')
      .eq('variant_id', req.params.variantId)
      .order('created_at', { ascending: false }),
    supabaseAdmin.auth.admin.listUsers().catch(() => ({ data: { users: [] } })),
  ]);

  if (error) return res.status(500).json({ error: error.message });

  const emailById = new Map((usersData?.users || []).map((u) => [u.id, u.email]));
  const decorated = (adjustments || []).map((a) => ({
    ...a,
    actor_email: a.created_by ? emailById.get(a.created_by) || null : null,
  }));

  res.json({ adjustments: decorated });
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
