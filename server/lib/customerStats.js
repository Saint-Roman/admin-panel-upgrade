import { supabaseAdmin } from '../config/supabase.js';

const EXCLUDED_ORDER_STATUSES = new Set(['cancelled', 'refund_completed']);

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

// Computes each customer's order_count + lifetime_value excluding cancelled/refunded orders.
export async function loadCustomersWithStats({ maskPii = false } = {}) {
  const { data, error } = await supabaseAdmin
    .from('customers')
    .select('id, name, email, phone, notes, orders(id, total, status)');
  if (error) throw new Error(error.message);

  return (data ?? []).map(({ orders, ...customer }) => {
    const validOrders = (orders ?? []).filter((o) => !EXCLUDED_ORDER_STATUSES.has(o.status));
    return {
      ...customer,
      email: maskPii ? maskEmail(customer.email) : customer.email,
      phone: maskPii ? maskPhone(customer.phone) : customer.phone,
      order_count: validOrders.length,
      lifetime_value: validOrders.reduce((sum, o) => sum + Number(o.total || 0), 0),
    };
  });
}
