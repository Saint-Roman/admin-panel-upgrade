import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import {
  findAbandonedCarts,
  cartValue,
  sendReminder,
  isReminderConfigured,
  isAnyReminderChannelConfigured,
  getAbandonedCartSettings,
  getWhatsAppHealth,
  runScheduledReminders,
  ABANDON_HOURS,
} from '../lib/abandonedCarts.js';

const router = Router();

const ALLOWED_HOURS = [1, 12, 24];

// External cron endpoint (Render Cron / GitHub Actions) authenticated via CRON_SECRET
router.post('/run-scheduled', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.authorization || '';
  if (!secret || auth !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Invalid cron authorization', code: 'UNAUTHORIZED' });
  }
  try {
    const result = await runScheduledReminders();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message, code: 'CRON_RUN_FAILED' });
  }
});

router.use(requireAuth, requirePermission('marketing.manage'));

router.get('/health', async (req, res) => {
  const settings = await getAbandonedCartSettings();
  res.json(getWhatsAppHealth(settings));
});

router.get('/logs', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id, phone, message_type, template_name, status, provider_message_id, error_message, suppression_reason, created_at
       FROM whatsapp_message_logs
       ORDER BY created_at DESC
       LIMIT 50`
    );
    res.json({ logs: rows ?? [] });
  } catch (err) {
    return res.status(500).json({ error: err.message, code: 'DB_ERROR' });
  }
});

router.get('/', async (req, res) => {
  try {
    const settings = await getAbandonedCartSettings();
    const hours = ALLOWED_HOURS.includes(Number(req.query.hours))
      ? Number(req.query.hours)
      : settings.abandoned_cart_delay_hours || ABANDON_HOURS;
    const carts = await findAbandonedCarts(hours);
    res.json({
      configured: isReminderConfigured(),
      any_channel_configured: isAnyReminderChannelConfigured(),
      health: getWhatsAppHealth(settings),
      hours,
      carts: carts.map((cart) => ({
        id: cart.id,
        updated_at: cart.updated_at,
        notified_at: cart.notified_at,
        value: cartValue(cart),
        customer: cart.customer,
        items: cart.cart_items.map((item) => ({
          id: item.id,
          quantity: item.quantity,
          variant_id: item.variant?.id,
          size: item.variant?.size,
          color: item.variant?.color,
          price: item.variant?.price,
          product_name: item.variant?.product?.name,
          image_url: item.variant?.product?.image_url,
        })),
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to load abandoned carts' });
  }
});

router.post('/:id/send-reminder', async (req, res) => {
  let cart;
  try {
    const { rows: cartRows } = await query(
      `SELECT c.id, c.updated_at, c.notified_at,
              cust.id AS customer_id_ref, cust.first_name, cust.last_name, cust.name AS customer_name,
              cust.email AS customer_email, cust.phone AS customer_phone,
              cust.whatsapp_opted_out, cust.whatsapp_marketing_consent,
              cust.email_marketing_consent
       FROM carts c
       LEFT JOIN customers cust ON cust.id = c.customer_id
       WHERE c.id = $1
       LIMIT 1`,
      [req.params.id]
    );

    const row = cartRows[0];
    if (!row) return res.status(404).json({ error: 'Cart not found' });

    const { rows: itemRows } = await query(
      `SELECT ci.id, ci.quantity,
              pv.id AS variant_id, pv.size, pv.color, pv.price,
              p.id AS product_id, p.name AS product_name, p.image_url
       FROM cart_items ci
       LEFT JOIN product_variants pv ON pv.id = ci.variant_id
       LEFT JOIN products p ON p.id = pv.product_id
       WHERE ci.cart_id = $1`,
      [row.id]
    );

    cart = {
      id: row.id,
      updated_at: row.updated_at,
      notified_at: row.notified_at,
      customer: row.customer_id_ref
        ? {
            id: row.customer_id_ref,
            first_name: row.first_name,
            last_name: row.last_name,
            name: row.customer_name,
            email: row.customer_email,
            phone: row.customer_phone,
            whatsapp_opted_out: row.whatsapp_opted_out,
            whatsapp_marketing_consent: row.whatsapp_marketing_consent,
            email_marketing_consent: row.email_marketing_consent,
          }
        : null,
      cart_items: itemRows.map((item) => ({
        id: item.id,
        quantity: item.quantity,
        variant: item.variant_id
          ? {
              id: item.variant_id,
              size: item.size,
              color: item.color,
              price: item.price,
              product: item.product_id
                ? {
                    id: item.product_id,
                    name: item.product_name,
                    image_url: item.image_url,
                  }
                : null,
            }
          : null,
      })),
    };
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  try {
    const result = await sendReminder(cart);
    res.json({ success: true, channel: result?.channel || 'whatsapp' });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to send reminder' });
  }
});

export default router;
