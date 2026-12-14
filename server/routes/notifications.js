import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { LOW_STOCK_THRESHOLD, syncLowStockNotifications } from '../lib/notifications.js';

const router = Router();

// Notifications — Stock Alert Only (< 50 available units).
// Persisted in `admin_notifications` with automatic deduplication and auto-resolution on replenishment.
router.get('/', requireAuth, async (req, res) => {
  try {
    const userRole = req.user?.role || 'admin';
    const allAlerts = await syncLowStockNotifications();

    const notifications = allAlerts.filter((n) => {
      const roles = Array.isArray(n.targetRoles) ? n.targetRoles : [];
      return roles.length === 0 || roles.includes(userRole) || userRole === 'admin' || userRole === 'super_admin';
    });

    const unreadCount = notifications.filter((n) => !n.isRead).length;
    res.json({
      notifications,
      count: unreadCount,
      unreadCount,
      total: notifications.length,
      threshold: LOW_STOCK_THRESHOLD,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to load stock notifications', code: 'NOTIFICATIONS_ERROR' });
  }
});

router.patch('/:id/read', requireAuth, async (req, res) => {
  const { error } = await supabaseAdmin
    .from('admin_notifications')
    .update({ is_read: true, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('category', 'low_stock');

  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  res.json({ success: true });
});

router.post('/read-all', requireAuth, async (req, res) => {
  const { error } = await supabaseAdmin
    .from('admin_notifications')
    .update({ is_read: true, updated_at: new Date().toISOString() })
    .eq('category', 'low_stock')
    .eq('is_resolved', false)
    .eq('is_read', false);

  if (error) return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  res.json({ success: true });
});

export default router;
