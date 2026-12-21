import { Router } from 'express';
import { query } from '../config/db.js';
import { hasPermission, requireAuth } from '../middleware/auth.js';
import { maskEmail, maskPhone } from '../lib/customerStats.js';

const router = Router();

// Sanitize user query for safe ILIKE pattern matching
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

  try {
    const [ordersRes, productsRes, customersRes] = await Promise.all([
      canOrders
        ? query(
            `SELECT id, order_number, customer_name, status, total, tracking_number, created_at
             FROM orders
             WHERE order_number ILIKE $1 OR customer_name ILIKE $1 OR tracking_number ILIKE $1
             ORDER BY created_at DESC
             LIMIT 6`,
            [pattern]
          )
        : Promise.resolve({ rows: [] }),
      canProducts
        ? query(
            `SELECT id, name, sku, status, base_price
             FROM products
             WHERE name ILIKE $1 OR sku ILIKE $1
             ORDER BY created_at DESC
             LIMIT 6`,
            [pattern]
          )
        : Promise.resolve({ rows: [] }),
      canCustomers
        ? query(
            `SELECT id, name, email, phone
             FROM customers
             WHERE name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1
             ORDER BY created_at DESC
             LIMIT 6`,
            [pattern]
          )
        : Promise.resolve({ rows: [] }),
    ]);

    const customers = (customersRes.rows ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      email: canViewPii ? c.email : maskEmail(c.email),
      phone: canViewPii ? c.phone : maskPhone(c.phone),
    }));

    res.json({
      query: q,
      orders: ordersRes.rows ?? [],
      products: productsRes.rows ?? [],
      customers,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
