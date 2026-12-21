import { Router } from 'express';
import { query } from '../config/db.js';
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
  try {
    await query(
      `UPDATE admin_notifications
       SET is_read = true, updated_at = $1
       WHERE id = $2 AND category = 'low_stock'`,
      [new Date().toISOString(), req.params.id]
    );
    res.json({ success: true });
  } catch (error) {
    return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  }
});

router.post('/read-all', requireAuth, async (req, res) => {
  try {
    await query(
      `UPDATE admin_notifications
       SET is_read = true, updated_at = $1
       WHERE category = 'low_stock' AND is_resolved = false AND is_read = false`,
      [new Date().toISOString()]
    );
    res.json({ success: true });
  } catch (error) {
    return res.status(400).json({ error: error.message, code: 'DB_ERROR' });
  }
});

export default router;
