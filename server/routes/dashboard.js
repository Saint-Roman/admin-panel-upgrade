import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { computeStockStatus } from '../lib/stockStatus.js';
import { optionalPermission } from '../lib/razorpay.js';

const router = Router();

function resolveDateRange(range = '30d', dateFrom = null, dateTo = null) {
  const now = new Date();
  const endOfToday = new Date(now);
  endOfToday.setHours(23, 59, 59, 999);

  let start = new Date(now);
  let end = endOfToday;

  if (range === 'today') {
    start.setHours(0, 0, 0, 0);
  } else if (range === 'yesterday') {
    start.setDate(start.getDate() - 1);
    start.setHours(0, 0, 0, 0);
    end = new Date(start);
    end.setHours(23, 59, 59, 999);
  } else if (range === '7d') {
    start.setDate(start.getDate() - 6);
    start.setHours(0, 0, 0, 0);
  } else if (range === 'mtd') {
    start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  } else if (range === 'custom' && dateFrom) {
    start = new Date(`${dateFrom}T00:00:00.000Z`);
    end = dateTo ? new Date(`${dateTo}T23:59:59.999Z`) : endOfToday;
  } else {
    // default 30d
    start.setDate(start.getDate() - 29);
    start.setHours(0, 0, 0, 0);
  }

  const durationMs = Math.max(24 * 60 * 60 * 1000, end.getTime() - start.getTime() + 1);
  const prevEnd = new Date(start.getTime() - 1);
  const prevStart = new Date(prevEnd.getTime() - durationMs + 1);

  return {
    startIso: start.toISOString(),
    endIso: end.toISOString(),
    prevStartIso: prevStart.toISOString(),
    prevEndIso: prevEnd.toISOString(),
  };
}

function pctChange(current, previous) {
  if (!previous) return current > 0 ? 100 : 0;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

function computePeriodMetrics(orders, orderItemsByOrder, returns) {
  const cancelledSet = new Set(['cancelled']);
  const activeOrders = orders.filter((o) => !cancelledSet.has(o.status));
  const cancelledOrders = orders.filter((o) => o.status === 'cancelled');

  const gmv = activeOrders.reduce((s, o) => s + Number(o.subtotal || o.total || 0), 0);
  const discounts = activeOrders.reduce((s, o) => s + Number(o.discount_amount || 0), 0);

  // Deduplicated refunds: count refunded returns (without double-excluding refund_completed orders from GMV)
  const orderIds = new Set(orders.map((o) => o.id));
  const periodRefunds = returns
    .filter((r) => r.status === 'refunded' && orderIds.has(r.order_id))
    .reduce((s, r) => s + Number(r.refund_amount || 0), 0);

  const netSales = Math.max(0, Math.round((gmv - discounts - periodRefunds) * 100) / 100);
  const qualifyingOrders = activeOrders.filter((o) => o.status !== 'refund_completed');
  const orderCount = qualifyingOrders.length;
  const aov = orderCount > 0 ? Math.round((netSales / orderCount) * 100) / 100 : 0;

  // COGS + variable costs for operational contribution margin
  let cogs = 0;
  let paymentFees = 0;
  let forwardShipping = 0;
  for (const o of qualifyingOrders) {
    const items = orderItemsByOrder.get(o.id) || [];
    for (const item of items) {
      const cost = Number(item.variant?.product?.cost_price || 0);
      cogs += cost * Number(item.quantity || 0);
    }
    if (o.payment_method === 'razorpay' && o.payment_status === 'paid') {
      paymentFees += Number(o.total || 0) * 0.02; // standard ~2% gateway fee estimate
    }
    forwardShipping += Number(o.shipping_fee || 0);
  }
  const contributionMargin = Math.round((netSales - cogs - paymentFees - forwardShipping) * 100) / 100;

  // Repeat customer rate
  const ordersPerCustomer = new Map();
  for (const o of qualifyingOrders) {
    const key = o.customer_id || o.customer_phone || o.customer_name;
    if (!key) continue;
    ordersPerCustomer.set(key, (ordersPerCustomer.get(key) || 0) + 1);
  }
  const uniqueCustomers = ordersPerCustomer.size;
  const repeatCustomers = [...ordersPerCustomer.values()].filter((c) => c >= 2).length;
  const repeatRate = uniqueCustomers > 0 ? Math.round((repeatCustomers / uniqueCustomers) * 1000) / 10 : 0;

  // RTO rate
  const shippedOrders = orders.filter((o) => ['shipped', 'delivered', 'returned'].includes(o.status));
  const rtoOrders = orders.filter((o) => o.status === 'returned');
  const rtoRate = shippedOrders.length > 0 ? Math.round((rtoOrders.length / shippedOrders.length) * 1000) / 10 : 0;

  return {
    gmv: Math.round(gmv * 100) / 100,
    netSales,
    orderCount,
    cancelledCount: cancelledOrders.length,
    aov,
    contributionMargin,
    contributionMarginPct: netSales > 0 ? Math.round((contributionMargin / netSales) * 1000) / 10 : 0,
    repeatRate,
    rtoRate,
  };
}

router.get('/summary', requireAuth, optionalPermission('dashboard.view'), async (req, res) => {
  const { range = '30d', date_from, date_to } = req.query;
  const { startIso, endIso, prevStartIso, prevEndIso } = resolveDateRange(range, date_from, date_to);

  const [
    { data: allPeriodOrders, error: ordersError },
    { data: allOrderItems },
    { data: allReturns },
    { count: customerCount, error: customersError },
    { count: productCount, error: productsError },
    { data: variants, error: variantsError },
    { data: recentOrders, error: recentError },
    { data: pendingRefundRows },
    { data: openNdrRows },
    { data: pendingSettlements },
    { data: pendingCodRemittances },
  ] = await Promise.all([
    supabaseAdmin
      .from('orders')
      .select('id, order_number, customer_id, customer_name, customer_phone, status, payment_method, payment_status, subtotal, discount_amount, shipping_fee, total, shipped_at, created_at, updated_at')
      .gte('created_at', prevStartIso)
      .lte('created_at', endIso),
    supabaseAdmin
      .from('order_items')
      .select('order_id, quantity, variant:product_variants(product:products(cost_price))'),
    supabaseAdmin.from('returns').select('id, order_id, status, refund_amount'),
    supabaseAdmin.from('customers').select('*', { count: 'exact', head: true }),
    supabaseAdmin.from('products').select('*', { count: 'exact', head: true }).eq('status', 'active'),
    supabaseAdmin
      .from('product_variants')
      .select('id, sku, size, color, stock_quantity, reserved_quantity, low_stock_threshold, product:products(name)'),
    supabaseAdmin
      .from('orders')
      .select('id, order_number, customer_name, total, status, payment_status, created_at')
      .order('created_at', { ascending: false })
      .limit(6),
    supabaseAdmin
      .from('refunds')
      .select('id, amount, status')
      .in('status', ['pending_approval', 'initiated']),
    supabaseAdmin
      .from('ndr_cases')
      .select('id, order_id, reason, status')
      .in('status', ['open', 'action_sent']),
    supabaseAdmin
      .from('settlement_batches')
      .select('net_amount, status')
      .eq('status', 'pending'),
    supabaseAdmin
      .from('cod_remittances')
      .select('expected_amount, received_amount, status')
      .eq('status', 'pending'),
  ]);

  const firstError = ordersError || customersError || productsError || variantsError || recentError;
  if (firstError) return res.status(500).json({ error: firstError.message });

  const orderItemsByOrder = new Map();
  for (const item of allOrderItems || []) {
    const list = orderItemsByOrder.get(item.order_id) || [];
    list.push(item);
    orderItemsByOrder.set(item.order_id, list);
  }

  const currentOrders = (allPeriodOrders || []).filter((o) => o.created_at >= startIso && o.created_at <= endIso);
  const previousOrders = (allPeriodOrders || []).filter((o) => o.created_at >= prevStartIso && o.created_at <= prevEndIso);

  const current = computePeriodMetrics(currentOrders, orderItemsByOrder, allReturns || []);
  const previous = computePeriodMetrics(previousOrders, orderItemsByOrder, allReturns || []);

  const ordersByStatus = {};
  for (const order of currentOrders) {
    ordersByStatus[order.status] = (ordersByStatus[order.status] || 0) + 1;
  }

  const allLowStock = (variants || []).filter((v) => computeStockStatus(v) !== 'in_stock');
  const lowStockVariants = allLowStock
    .sort((a, b) => a.stock_quantity - b.stock_quantity)
    .slice(0, 6)
    .map((v) => ({
      id: v.id,
      sku: v.sku,
      productName: v.product ? v.product.name : 'Unknown',
      variantLabel: [v.size, v.color].filter(Boolean).join(' / ') || null,
      stockQuantity: v.stock_quantity,
      status: computeStockStatus(v),
    }));

  // Cash pending: pending gateway settlements + pending COD remittances + unpaid delivered COD orders
  const pendingSettlementAmt = (pendingSettlements || []).reduce((s, r) => s + Number(r.net_amount || 0), 0);
  const pendingCodBatchAmt = (pendingCodRemittances || []).reduce(
    (s, r) => s + Math.max(0, Number(r.expected_amount || 0) - Number(r.received_amount || 0)),
    0
  );
  const unpaidDeliveredCodAmt = currentOrders
    .filter((o) => o.payment_method === 'cod' && o.payment_status !== 'paid' && o.status === 'delivered')
    .reduce((s, o) => s + Number(o.total || 0), 0);
  const cashPending = Math.round((pendingSettlementAmt + pendingCodBatchAmt + unpaidDeliveredCodAmt) * 100) / 100;

  // Action Centre queues
  const now = Date.now();
  const slaBreachedOrders = currentOrders.filter((o) => {
    const hrsCreated = (now - new Date(o.created_at).getTime()) / 3_600_000;
    const hrsUpdated = (now - new Date(o.updated_at).getTime()) / 3_600_000;
    return (
      ((o.status === 'pending' || o.status === 'confirmed') && hrsCreated > 24) ||
      ((o.status === 'packed' || o.status === 'ready_to_ship') && !o.shipped_at && hrsUpdated > 24)
    );
  });
  const failedPaymentOrders = currentOrders.filter((o) => o.payment_status === 'failed');
  const pendingReturnsCount = (allReturns || []).filter(
    (r) => !['refunded', 'rejected', 'exchanged'].includes(r.status)
  ).length;

  res.json({
    range,
    period: { start: startIso, end: endIso, prevStart: prevStartIso, prevEnd: prevEndIso },
    refreshedAt: new Date().toISOString(),
    // Backwards-compatible fields + rich Executive KPIs
    totalOrders: currentOrders.length,
    totalRevenue: current.netSales,
    totalCustomers: customerCount || 0,
    totalActiveProducts: productCount || 0,
    pendingReturns: pendingReturnsCount,
    ordersByStatus,
    lowStockVariants,
    recentOrders: recentOrders || [],
    kpis: {
      gmv: { value: current.gmv, changePct: pctChange(current.gmv, previous.gmv) },
      netSales: { value: current.netSales, changePct: pctChange(current.netSales, previous.netSales) },
      orders: { value: current.orderCount, cancelled: current.cancelledCount, changePct: pctChange(current.orderCount, previous.orderCount) },
      aov: { value: current.aov, changePct: pctChange(current.aov, previous.aov) },
      contributionMargin: {
        value: current.contributionMargin,
        marginPct: current.contributionMarginPct,
        changePct: pctChange(current.contributionMargin, previous.contributionMargin),
      },
      repeatRate: { value: current.repeatRate, changePct: pctChange(current.repeatRate, previous.repeatRate) },
      rtoRate: { value: current.rtoRate, changePct: pctChange(current.rtoRate, previous.rtoRate) },
      stockRisk: { value: allLowStock.length, outOfStock: allLowStock.filter((v) => computeStockStatus(v) === 'out_of_stock').length },
      cashPending: { value: cashPending },
    },
    actionCentre: {
      slaBreachedCount: slaBreachedOrders.length,
      failedPaymentsCount: failedPaymentOrders.length,
      pendingRefundsCount: (pendingRefundRows || []).length,
      pendingReturnsCount,
      openNdrCount: (openNdrRows || []).length,
      lowStockCount: allLowStock.length,
    },
  });
});

export default router;
