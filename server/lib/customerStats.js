import { supabaseAdmin } from '../config/supabase.js';

export const EXCLUDED_ORDER_STATUSES = new Set(['cancelled', 'refund_completed']);
export const HIGH_VALUE_SPEND_THRESHOLD = 5000;

export function maskEmail(email) {
  if (!email || typeof email !== 'string') return email ?? null;
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  const visible = local.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(2, local.length - 2))}@${domain}`;
}

export function maskPhone(phone) {
  if (!phone || typeof phone !== 'string') return phone ?? null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
}

// Pure calculation helper (unit-testable) for net customer spend, AOV, and automatic segments.
export function computeCustomerMetrics({ customer, orders = [], returns = [], lastActiveDate = null, now = new Date() }) {
  const nowMs = now.getTime();
  const dayMs = 24 * 60 * 60 * 1000;

  const eligibleOrders = orders.filter((o) => !EXCLUDED_ORDER_STATUSES.has(o.status));
  const eligibleOrderIds = new Set(eligibleOrders.map((o) => o.id));

  const grossEligibleSpend = eligibleOrders.reduce((sum, o) => sum + Number(o.total || 0), 0);

  // Subtract partial/full refunds on still-eligible orders (never double-subtract refund_completed orders)
  const partialRefunds = returns
    .filter((r) => r.status === 'refunded' && eligibleOrderIds.has(r.order_id))
    .reduce((sum, r) => sum + Number(r.refund_amount || 0), 0);

  const netSpend = Math.max(0, Number((grossEligibleSpend - partialRefunds).toFixed(2)));
  const orderCount = eligibleOrders.length;
  const aov = orderCount > 0 ? Number((netSpend / orderCount).toFixed(2)) : 0;

  const sortedOrderDates = eligibleOrders
    .map((o) => o.created_at)
    .filter(Boolean)
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());

  const firstOrderDate = sortedOrderDates[0] ?? null;
  const lastOrderDate = sortedOrderDates[sortedOrderDates.length - 1] ?? null;

  const regAgeDays = customer?.created_at
    ? (nowMs - new Date(customer.created_at).getTime()) / dayMs
    : 999;
  const daysSinceLastOrder = lastOrderDate
    ? (nowMs - new Date(lastOrderDate).getTime()) / dayMs
    : null;
  const daysSinceLastActive = lastActiveDate
    ? (nowMs - new Date(lastActiveDate).getTime()) / dayMs
    : null;

  const autoSegments = [];
  if (regAgeDays <= 30) autoSegments.push('new');
  if (orderCount === 1) autoSegments.push('first_time');
  if (orderCount >= 2) autoSegments.push('returning');
  if (orderCount >= 4) autoSegments.push('frequent');
  if (netSpend >= HIGH_VALUE_SPEND_THRESHOLD) autoSegments.push('high_value');
  if (daysSinceLastOrder !== null && daysSinceLastOrder > 60) autoSegments.push('at_risk');

  const isActive =
    (daysSinceLastOrder !== null && daysSinceLastOrder <= 90) ||
    (daysSinceLastActive !== null && daysSinceLastActive <= 30) ||
    regAgeDays <= 30;

  if (!isActive) autoSegments.push('inactive');

  return {
    order_count: orderCount,
    total_orders_all: orders.length,
    lifetime_value: netSpend,
    net_spend: netSpend,
    total_refunded: partialRefunds,
    average_order_value: aov,
    first_order_date: firstOrderDate,
    last_order_date: lastOrderDate,
    last_active_date: lastActiveDate, // Strictly real recorded activity (null -> "Not Available" in UI)
    status: isActive ? 'active' : 'inactive',
    auto_segments: autoSegments,
  };
}

function formatAddress(addr) {
  if (!addr) return null;
  if (typeof addr === 'string') return addr;
  if (typeof addr === 'object') {
    const parts = [addr.address, addr.line1, addr.city, addr.state, addr.pincode].filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : null;
  }
  return null;
}

// Loads all customers enriched with real order counts, net spend (excluding cancelled & accounting
// for partial refunds), last_order_date, and real last_active_date (from carts/tickets/activity).
export async function loadCustomersWithStats({ maskPii = false } = {}) {
  const [customersRes, ordersRes, returnsRes, cartsRes, ticketsRes] = await Promise.all([
    supabaseAdmin.from('customers').select('*').order('created_at', { ascending: false }),
    supabaseAdmin.from('orders').select('id, customer_id, total, status, shipping_address, created_at'),
    supabaseAdmin.from('returns').select('id, order_id, status, refund_amount'),
    supabaseAdmin.from('carts').select('customer_id, updated_at'),
    supabaseAdmin.from('support_tickets').select('customer_id, created_at'),
  ]);

  if (customersRes.error) throw new Error(customersRes.error.message);

  const ordersByCustomer = new Map();
  for (const o of ordersRes.data ?? []) {
    if (!o.customer_id) continue;
    if (!ordersByCustomer.has(o.customer_id)) ordersByCustomer.set(o.customer_id, []);
    ordersByCustomer.get(o.customer_id).push(o);
  }

  const allReturns = returnsRes.data ?? [];

  // Build real Last Active Date map strictly from non-order recorded activity (carts + support tickets)
  const lastActiveByCustomer = new Map();
  const recordActivity = (cid, iso) => {
    if (!cid || !iso) return;
    const prev = lastActiveByCustomer.get(cid);
    if (!prev || new Date(iso).getTime() > new Date(prev).getTime()) {
      lastActiveByCustomer.set(cid, iso);
    }
  };
  for (const c of cartsRes.data ?? []) recordActivity(c.customer_id, c.updated_at);
  for (const t of ticketsRes.data ?? []) recordActivity(t.customer_id, t.created_at);

  return (customersRes.data ?? []).map((customer) => {
    const custOrders = ordersByCustomer.get(customer.id) ?? [];
    const custOrderIds = new Set(custOrders.map((o) => o.id));
    const custReturns = allReturns.filter((r) => custOrderIds.has(r.order_id));

    const lastActiveDate = customer.last_active_at || lastActiveByCustomer.get(customer.id) || null;
    const metrics = computeCustomerMetrics({
      customer,
      orders: custOrders,
      returns: custReturns,
      lastActiveDate,
    });

    // Best available address from customer row or latest order shipping address
    const latestShippingAddr = custOrders
      .slice()
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
      .find((o) => o.shipping_address)?.shipping_address;

    return {
      ...customer,
      email: maskPii ? maskEmail(customer.email) : customer.email,
      phone: maskPii ? maskPhone(customer.phone) : customer.phone,
      address_summary: formatAddress(customer.address) || formatAddress(latestShippingAddr) || null,
      ...metrics,
    };
  });
}
