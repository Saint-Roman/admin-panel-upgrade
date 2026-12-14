import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import {
  findAbandonedCarts,
  cartValue,
  sendReminder,
  isReminderConfigured,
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

router.get('/health', (req, res) => {
  res.json(getWhatsAppHealth());
});

router.get('/logs', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('whatsapp_message_logs')
    .select('id, phone, message_type, template_name, status, provider_message_id, error_message, suppression_reason, created_at')
    .order('created_at', { ascending: false })
    .limit(50);

  if (error) return res.status(500).json({ error: error.message, code: 'DB_ERROR' });
  res.json({ logs: data ?? [] });
});

router.get('/', async (req, res) => {
  const hours = ALLOWED_HOURS.includes(Number(req.query.hours)) ? Number(req.query.hours) : ABANDON_HOURS;

  try {
    const carts = await findAbandonedCarts(hours);
    res.json({
      configured: isReminderConfigured(),
      health: getWhatsAppHealth(),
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
  const { data: cart, error } = await supabaseAdmin
    .from('carts')
    .select(
      `id, updated_at, notified_at,
       customer:customers(id, first_name, last_name, name, email, phone, whatsapp_opted_out, whatsapp_marketing_consent),
       cart_items(id, quantity, variant:product_variants(id, size, color, price, product:products(id, name, image_url)))`
    )
    .eq('id', req.params.id)
    .maybeSingle();

  if (error) return res.status(500).json({ error: error.message });
  if (!cart) return res.status(404).json({ error: 'Cart not found' });

  try {
    await sendReminder(cart);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to send reminder' });
  }
});

export default router;
