import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { optionalPermission } from '../lib/razorpay.js';

const router = Router();

const EXCLUDED_REVENUE_STATUSES = new Set(['cancelled', 'refund_completed']);

function matchesOrderFilters(order, { date_from, date_to, status }) {
  if (!order) return false;
  if (date_from && order.created_at < date_from) return false;
  if (date_to && order.created_at > `${date_to}T23:59:59.999Z`) return false;
  if (status && status !== 'all' && order.status !== status) return false;
  return true;
}

async function salesReport({ date_from, date_to, status }) {
  let query = supabaseAdmin
    .from('orders')
    .select('order_number, customer_name, created_at, status, payment_method, payment_status, subtotal, discount_amount, shipping_fee, tax_amount, total')
    .order('created_at', { ascending: false });

  if (date_from) query = query.gte('created_at', date_from);
  if (date_to) query = query.lte('created_at', `${date_to}T23:59:59.999Z`);
  if (status && status !== 'all') query = query.eq('status', status);

  const { data, error } = await query;
  if (error) throw error;
  return {
    title: 'Sales Report',
    columns: [
      { key: 'order_number', label: 'Order #' },
      { key: 'customer_name', label: 'Customer' },
      { key: 'created_at', label: 'Date' },
      { key: 'status', label: 'Status' },
      { key: 'payment_method', label: 'Payment' },
      { key: 'subtotal', label: 'Subtotal' },
      { key: 'discount_amount', label: 'Discount' },
      { key: 'shipping_fee', label: 'Shipping' },
      { key: 'total', label: 'Total' },
    ],
    rows: data || [],
  };
}

// Excludes cancelled and refund_completed orders so Customer LTV is never inflated!
async function customerReport({ date_from, date_to, status }) {
  const { data, error } = await supabaseAdmin
    .from('customers')
    .select('name, email, phone, created_at, orders(total, status, created_at)');
  if (error) throw error;

  const rows = (data || []).map(({ orders, ...customer }) => {
    const qualifying = (orders || []).filter((o) => {
      if (EXCLUDED_REVENUE_STATUSES.has(o.status)) return false;
      return matchesOrderFilters(o, { date_from, date_to, status });
    });
    return {
      ...customer,
      order_count: qualifying.length,
      lifetime_value: Math.round(qualifying.reduce((sum, o) => sum + Number(o.total || 0), 0) * 100) / 100,
    };
  });

  rows.sort((a, b) => b.lifetime_value - a.lifetime_value);

  return {
    title: 'Customer Report (Excl. Cancelled & Refunded)',
    columns: [
      { key: 'name', label: 'Name' },
      { key: 'email', label: 'Email' },
      { key: 'phone', label: 'Phone' },
      { key: 'order_count', label: 'Qualifying Orders' },
      { key: 'lifetime_value', label: 'Net Lifetime Value' },
    ],
    rows,
  };
}

async function inventoryReport({ status }) {
  const { data, error } = await supabaseAdmin
    .from('product_variants')
    .select('sku, size, color, stock_quantity, reserved_quantity, low_stock_threshold, product:products(name)')
    .order('stock_quantity', { ascending: true });
  if (error) throw error;

  let rows = (data || []).map((v) => {
    const available = Math.max(0, Number(v.stock_quantity || 0) - Number(v.reserved_quantity || 0));
    const threshold = v.low_stock_threshold ?? 10;
    const stockState = available <= 0 ? 'out_of_stock' : v.stock_quantity <= threshold ? 'low_stock' : 'in_stock';
    return {
      product_name: v.product ? v.product.name : 'Unknown',
      variant: [v.size, v.color].filter(Boolean).join(' / ') || '—',
      sku: v.sku || '—',
      stock_quantity: v.stock_quantity,
      reserved_quantity: v.reserved_quantity,
      available,
      stock_status: stockState,
    };
  });

  if (status && status !== 'all') {
    rows = rows.filter((r) => r.stock_status === status);
  }

  return {
    title: 'Inventory Report',
    columns: [
      { key: 'product_name', label: 'Product' },
      { key: 'variant', label: 'Variant' },
      { key: 'sku', label: 'SKU' },
      { key: 'stock_quantity', label: 'On hand' },
      { key: 'reserved_quantity', label: 'Reserved' },
      { key: 'available', label: 'Available' },
      { key: 'stock_status', label: 'Stock status' },
    ],
    rows,
  };
}

// Excludes cancelled and refund_completed orders from Product Performance Report!
async function productReport({ date_from, date_to, status }) {
  const { data: items, error } = await supabaseAdmin
    .from('order_items')
    .select('product_name, quantity, line_total, order:orders(status, created_at)');
  if (error) throw error;

  const byProduct = new Map();
  for (const item of items || []) {
    if (!item.order || EXCLUDED_REVENUE_STATUSES.has(item.order.status)) continue;
    if (!matchesOrderFilters(item.order, { date_from, date_to, status })) continue;

    const existing = byProduct.get(item.product_name) || { product_name: item.product_name, units_sold: 0, revenue: 0 };
    existing.units_sold += Number(item.quantity || 0);
    existing.revenue = Math.round((existing.revenue + Number(item.line_total || 0)) * 100) / 100;
    byProduct.set(item.product_name, existing);
  }

  const rows = [...byProduct.values()].sort((a, b) => b.revenue - a.revenue);
  return {
    title: 'Product Performance Report (Excl. Cancelled & Refunded)',
    columns: [
      { key: 'product_name', label: 'Product' },
      { key: 'units_sold', label: 'Units sold' },
      { key: 'revenue', label: 'Revenue' },
    ],
    rows,
  };
}

async function returnsReport({ date_from, date_to, status }) {
  let query = supabaseAdmin
    .from('returns')
    .select('created_at, quantity, reason, status, qc_status, disposition, refund_amount, order:orders!returns_order_id_fkey(order_number, customer_name), order_item:order_items(product_name)')
    .order('created_at', { ascending: false });

  if (date_from) query = query.gte('created_at', date_from);
  if (date_to) query = query.lte('created_at', `${date_to}T23:59:59.999Z`);
  if (status && status !== 'all') query = query.eq('status', status);

  const { data, error } = await query;
  if (error) throw error;

  const rows = (data || []).map((r) => ({
    order_number: r.order ? r.order.order_number : '—',
    customer_name: r.order ? r.order.customer_name : '—',
    product_name: r.order_item ? r.order_item.product_name : '—',
    quantity: r.quantity,
    reason: r.reason || '—',
    qc_status: r.qc_status || 'pending',
    disposition: r.disposition || '—',
    status: r.status,
    refund_amount: r.refund_amount || 0,
  }));

  return {
    title: 'Return Report',
    columns: [
      { key: 'order_number', label: 'Order #' },
      { key: 'customer_name', label: 'Customer' },
      { key: 'product_name', label: 'Product' },
      { key: 'quantity', label: 'Qty' },
      { key: 'reason', label: 'Reason' },
      { key: 'qc_status', label: 'QC' },
      { key: 'disposition', label: 'Disposition' },
      { key: 'status', label: 'Status' },
      { key: 'refund_amount', label: 'Refund' },
    ],
    rows,
  };
}

// Excludes cancelled and refund_completed orders from Profit Report!
async function profitReport({ date_from, date_to, status }) {
  const { data: items, error } = await supabaseAdmin
    .from('order_items')
    .select('product_name, quantity, unit_price, order:orders(status, created_at), variant:product_variants(product:products(cost_price))');
  if (error) throw error;

  const byProduct = new Map();
  for (const item of items || []) {
    if (!item.order || EXCLUDED_REVENUE_STATUSES.has(item.order.status)) continue;
    if (!matchesOrderFilters(item.order, { date_from, date_to, status })) continue;

    const costPrice = item.variant && item.variant.product ? item.variant.product.cost_price : null;
    const existing = byProduct.get(item.product_name) || {
      product_name: item.product_name,
      units_sold: 0,
      revenue: 0,
      profit: null,
    };
    existing.units_sold += Number(item.quantity || 0);
    existing.revenue = Math.round((existing.revenue + Number(item.unit_price || 0) * Number(item.quantity || 0)) * 100) / 100;
    if (costPrice != null) {
      const lineProfit = (Number(item.unit_price || 0) - Number(costPrice)) * Number(item.quantity || 0);
      existing.profit = Math.round(((existing.profit || 0) + lineProfit) * 100) / 100;
    }
    byProduct.set(item.product_name, existing);
  }

  const rows = [...byProduct.values()].map((r) => ({
    ...r,
    profit: r.profit != null ? r.profit : 'No cost price set',
  }));

  return {
    title: 'Profit Report (Excl. Cancelled & Refunded)',
    columns: [
      { key: 'product_name', label: 'Product' },
      { key: 'units_sold', label: 'Units sold' },
      { key: 'revenue', label: 'Revenue' },
      { key: 'profit', label: 'Profit' },
    ],
    rows,
  };
}

const REPORTS = {
  sales: salesReport,
  customers: customerReport,
  inventory: inventoryReport,
  products: productReport,
  returns: returnsReport,
  profit: profitReport,
};

router.get('/:type', requireAuth, optionalPermission('reports.view'), async (req, res) => {
  const handler = REPORTS[req.params.type];
  if (!handler) return res.status(404).json({ error: `Unknown report type: ${req.params.type}` });

  const filters = {
    date_from: req.query.date_from || null,
    date_to: req.query.date_to || null,
    status: req.query.status || 'all',
  };

  try {
    const report = await handler(filters);
    res.json({
      ...report,
      filters,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
