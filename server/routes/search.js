import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { hasPermission, requireAuth } from '../middleware/auth.js';
import { maskEmail, maskPhone } from '../lib/customerStats.js';

const router = Router();

// Sanitize user query for safe PostgREST `.or()` filter usage
function sanitizeTerm(raw) {
  return String(raw || '')
    .trim()
    .replace(/[%_,()]/g, '')
    .slice(0, 80);
}

// D1 §3.3 — Global Admin Search across Orders, Products/SKUs, and Customers (RBAC + PII-masked)
router.get('/', requireAuth, async (req, res) => {
  const q = sanitizeTerm(req.query.q);
  if (q.length < 2) {
    return res.json({ query: q, orders: [], products: [], customers: [] });
  }

  const pattern = `%${q}%`;
  const canOrders = hasPermission(req.user, 'orders.view');
  const canProducts = hasPermission(req.user, 'products.view');
  const canCustomers = hasPermission(req.user, 'customers.view');
  const canViewPii = hasPermission(req.user, 'customers.view_pii');

  const [ordersRes, productsRes, customersRes] = await Promise.all([
    canOrders
      ? supabaseAdmin
          .from('orders')
          .select('id, order_number, customer_name, status, total, tracking_number, created_at')
          .or(`order_number.ilike.${pattern},customer_name.ilike.${pattern},tracking_number.ilike.${pattern}`)
          .order('created_at', { ascending: false })
          .limit(6)
      : Promise.resolve({ data: [] }),
    canProducts
      ? supabaseAdmin
          .from('products')
          .select('id, name, sku, status, base_price')
          .or(`name.ilike.${pattern},sku.ilike.${pattern}`)
          .order('created_at', { ascending: false })
          .limit(6)
      : Promise.resolve({ data: [] }),
    canCustomers
      ? supabaseAdmin
          .from('customers')
          .select('id, name, email, phone')
          .or(`name.ilike.${pattern},email.ilike.${pattern},phone.ilike.${pattern}`)
          .order('created_at', { ascending: false })
          .limit(6)
      : Promise.resolve({ data: [] }),
  ]);

  const customers = (customersRes.data ?? []).map((c) => ({
    id: c.id,
    name: c.name,
    email: canViewPii ? c.email : maskEmail(c.email),
    phone: canViewPii ? c.phone : maskPhone(c.phone),
  }));

  res.json({
    query: q,
    orders: ordersRes.data ?? [],
    products: productsRes.data ?? [],
    customers,
  });
});

export default router;
