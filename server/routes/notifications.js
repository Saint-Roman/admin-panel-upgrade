import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { computeStockStatus } from '../lib/stockStatus.js';

const router = Router();

// D1 §3.4 — Combines persisted `admin_notifications` (with read/resolved state & deep links)
// with live operational alerts (recent orders, low stock, pending returns, open tickets).
router.get('/', requireAuth, async (req, res) => {
  const userRole = req.user?.role || 'admin';

  const [persistedRes, recentOrdersRes, allVariantsRes, pendingReturnsRes, openTicketsRes] = await Promise.all([
    supabaseAdmin
      .from('admin_notifications')
      .select('id, category, severity, title, message, entity_type, entity_id, link_path, target_roles, is_read, is_resolved, created_at')
      .eq('is_resolved', false)
      .order('created_at', { ascending: false })
      .limit(30),
    supabaseAdmin
      .from('orders')
      .select('id, order_number, customer_name, created_at')
      .order('created_at', { ascending: false })
      .limit(5),
    supabaseAdmin
      .from('product_variants')
      .select('id, size, color, stock_quantity, reserved_quantity, low_stock_threshold, product:products(name)'),
    supabaseAdmin
      .from('returns')
      .select('id, quantity, order:orders(order_number)')
      .not('status', 'in', '(refunded,rejected,exchanged)'),
    supabaseAdmin.from('support_tickets').select('id, subject, customer_name').eq('status', 'open'),
  ]);

  const notifications = [];

  // 1. Persisted notifications (filtered by role)
  for (const row of persistedRes.data ?? []) {
    const roles = Array.isArray(row.target_roles) ? row.target_roles : [];
    if (roles.length === 0 || roles.includes(userRole) || userRole === 'admin' || userRole === 'super_admin') {
      notifications.push({
        id: row.id,
        persisted: true,
        type: row.category,
        severity: row.severity,
        title: row.title,
        message: row.message,
        linkPath: row.link_path || '/',
        isRead: Boolean(row.is_read),
        createdAt: row.created_at,
      });
    }
  }

  // 2. Live operational alerts (with deep-links to relevant admin screens)
  for (const order of recentOrdersRes.data || []) {
    notifications.push({
      id: `order-${order.id}`,
      persisted: false,
      type: 'order',
      severity: 'info',
      title: 'New Order',
      message: `New order ${order.order_number} from ${order.customer_name}`,
      linkPath: '/orders',
      isRead: false,
      createdAt: order.created_at,
    });
  }

  const lowStockVariants = (allVariantsRes.data || []).filter((v) => computeStockStatus(v) !== 'in_stock');
  for (const variant of lowStockVariants.slice(0, 10)) {
    const label = [variant.size, variant.color].filter(Boolean).join(' / ');
    notifications.push({
      id: `stock-${variant.id}`,
      persisted: false,
      type: 'inventory',
      severity: Number(variant.stock_quantity || 0) <= 0 ? 'critical' : 'warning',
      title: 'Low Stock',
      message: `Low stock: ${variant.product ? variant.product.name : 'Unknown'} (${label}) — ${variant.stock_quantity} left`,
      linkPath: '/inventory',
      isRead: false,
      createdAt: null,
    });
  }

  for (const ret of pendingReturnsRes.data || []) {
    notifications.push({
      id: `return-${ret.id}`,
      persisted: false,
      type: 'return',
      severity: 'warning',
      title: 'Pending Return',
      message: `Return pending for order ${ret.order ? ret.order.order_number : '—'} (qty ${ret.quantity})`,
      linkPath: '/returns',
      isRead: false,
      createdAt: null,
    });
  }

  for (const ticket of openTicketsRes.data || []) {
    notifications.push({
      id: `ticket-${ticket.id}`,
      persisted: false,
      type: 'support',
      severity: 'info',
      title: 'Open Ticket',
      message: `Open ticket from ${ticket.customer_name}: ${ticket.subject}`,
      linkPath: '/support',
      isRead: false,
      createdAt: null,
    });
  }

  const unreadCount = notifications.filter((n) => !n.isRead).length;
  res.json({ notifications, count: unreadCount, total: notifications.length });
});

router.patch('/:id/read', requireAuth, async (req, res) => {
  const { error } = await supabaseAdmin
    .from('admin_notifications')
    .update({ is_read: true, updated_at: new Date().toISOString() })
    .eq('id', req.params.id);

  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  res.json({ success: true });
});

router.post('/read-all', requireAuth, async (req, res) => {
  const { error } = await supabaseAdmin
    .from('admin_notifications')
    .update({ is_read: true, updated_at: new Date().toISOString() })
    .eq('is_read', false);

  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  res.json({ success: true });
});

export default router;
