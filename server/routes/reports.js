import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { optionalPermission } from '../lib/razorpay.js';

const router = Router();

const EXCLUDED_REVENUE_STATUSES = new Set(['cancelled', 'refund_completed']);

function toIso(val) {
  if (!val) return '';
  return val instanceof Date ? val.toISOString() : String(val);
}

function matchesOrderFilters(order, { date_from, date_to, status }) {
  if (!order) return false;
  const createdAt = toIso(order.created_at);
  if (date_from && createdAt < date_from) return false;
  if (date_to && createdAt > `${date_to}T23:59:59.999Z`) return false;
  if (status && status !== 'all' && order.status !== status) return false;
  return true;
}

async function salesReport({ date_from, date_to, status }) {
  const conditions = [];
  const params = [];

  if (date_from) {
    params.push(date_from);
    conditions.push(`created_at >= $${params.length}`);
  }
  if (date_to) {
    params.push(`${date_to}T23:59:59.999Z`);
    conditions.push(`created_at <= $${params.length}`);
  }
  if (status && status !== 'all') {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows: data } = await query(
    `SELECT order_number, customer_name, created_at, status, payment_method, payment_status,
            subtotal, discount_amount, shipping_fee, tax_amount, total
     FROM orders
     ${whereClause}
     ORDER BY created_at DESC`,
    params
  );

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
  const [{ rows: customers }, { rows: orders }] = await Promise.all([
    query('SELECT id, name, email, phone, created_at FROM customers'),
    query('SELECT customer_id, total, status, created_at FROM orders WHERE customer_id IS NOT NULL'),
  ]);

  const ordersByCustomer = new Map();
  for (const order of orders) {
    const list = ordersByCustomer.get(order.customer_id) || [];
    list.push({ total: order.total, status: order.status, created_at: order.created_at });
    ordersByCustomer.set(order.customer_id, list);
  }

  const rows = (customers || []).map(({ id, ...customer }) => {
    const customerOrders = ordersByCustomer.get(id) || [];
    const qualifying = customerOrders.filter((o) => {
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
  const { rows: data } = await query(
    `SELECT pv.sku, pv.size, pv.color, pv.stock_quantity, pv.reserved_quantity,
            pv.low_stock_threshold, p.name AS product_name
     FROM product_variants pv
     LEFT JOIN products p ON p.id = pv.product_id
     ORDER BY pv.stock_quantity ASC`
  );

  let rows = (data || []).map((v) => {
    const available = Math.max(0, Number(v.stock_quantity || 0) - Number(v.reserved_quantity || 0));
    const threshold = v.low_stock_threshold ?? 10;
    const stockState = available <= 0 ? 'out_of_stock' : v.stock_quantity <= threshold ? 'low_stock' : 'in_stock';
    return {
      product_name: v.product_name || 'Unknown',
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
  const { rows: rawItems } = await query(
    `SELECT oi.product_name, oi.quantity, oi.line_total,
            o.status AS order_status, o.created_at AS order_created_at
     FROM order_items oi
     LEFT JOIN orders o ON o.id = oi.order_id`
  );

  const byProduct = new Map();
  for (const row of rawItems || []) {
    const order = row.order_status != null
      ? { status: row.order_status, created_at: row.order_created_at }
      : null;
    if (!order || EXCLUDED_REVENUE_STATUSES.has(order.status)) continue;
    if (!matchesOrderFilters(order, { date_from, date_to, status })) continue;

    const existing = byProduct.get(row.product_name) || { product_name: row.product_name, units_sold: 0, revenue: 0 };
    existing.units_sold += Number(row.quantity || 0);
    existing.revenue = Math.round((existing.revenue + Number(row.line_total || 0)) * 100) / 100;
    byProduct.set(row.product_name, existing);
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
  const conditions = [];
  const params = [];

  if (date_from) {
    params.push(date_from);
    conditions.push(`r.created_at >= $${params.length}`);
  }
  if (date_to) {
    params.push(`${date_to}T23:59:59.999Z`);
    conditions.push(`r.created_at <= $${params.length}`);
  }
  if (status && status !== 'all') {
    params.push(status);
    conditions.push(`r.status = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows: data } = await query(
    `SELECT r.created_at, r.quantity, r.reason, r.status, r.qc_status, r.disposition, r.refund_amount,
            o.order_number, o.customer_name,
            oi.product_name
     FROM returns r
     LEFT JOIN orders o ON o.id = r.order_id
     LEFT JOIN order_items oi ON oi.id = r.order_item_id
     ${whereClause}
     ORDER BY r.created_at DESC`,
    params
  );

  const rows = (data || []).map((r) => ({
    order_number: r.order_number || '—',
    customer_name: r.customer_name || '—',
    product_name: r.product_name || '—',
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
  const { rows: rawItems } = await query(
    `SELECT oi.product_name, oi.quantity, oi.unit_price,
            o.status AS order_status, o.created_at AS order_created_at,
            p.cost_price AS product_cost_price
     FROM order_items oi
     LEFT JOIN orders o ON o.id = oi.order_id
     LEFT JOIN product_variants pv ON pv.id = oi.variant_id
     LEFT JOIN products p ON p.id = pv.product_id`
  );

  const byProduct = new Map();
  for (const row of rawItems || []) {
    const order = row.order_status != null
      ? { status: row.order_status, created_at: row.order_created_at }
      : null;
    if (!order || EXCLUDED_REVENUE_STATUSES.has(order.status)) continue;
    if (!matchesOrderFilters(order, { date_from, date_to, status })) continue;

    const costPrice = row.product_cost_price ?? null;
    const existing = byProduct.get(row.product_name) || {
      product_name: row.product_name,
      units_sold: 0,
      revenue: 0,
      profit: null,
    };
    existing.units_sold += Number(row.quantity || 0);
    existing.revenue = Math.round((existing.revenue + Number(row.unit_price || 0) * Number(row.quantity || 0)) * 100) / 100;
    if (costPrice != null) {
      const lineProfit = (Number(row.unit_price || 0) - Number(costPrice)) * Number(row.quantity || 0);
      existing.profit = Math.round(((existing.profit || 0) + lineProfit) * 100) / 100;
    }
    byProduct.set(row.product_name, existing);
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
