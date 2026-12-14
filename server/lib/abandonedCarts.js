import { supabaseAdmin } from '../config/supabase.js';
import * as whatsapp from './whatsapp.js';

export const ABANDON_HOURS = 24;
export const FREQUENCY_CAP_HOURS = 72;

const TEMPLATE_NAME = process.env.WHATSAPP_ABANDONED_CART_TEMPLATE;
const TEMPLATE_LANG = process.env.WHATSAPP_ABANDONED_CART_TEMPLATE_LANG || 'en';

export function isReminderConfigured() {
  return whatsapp.isConfigured() && Boolean(TEMPLATE_NAME);
}

export function getWhatsAppHealth() {
  return {
    configured: isReminderConfigured(),
    whatsapp_api_configured: whatsapp.isConfigured(),
    template_name: TEMPLATE_NAME || null,
    template_lang: TEMPLATE_LANG,
    abandon_hours: ABANDON_HOURS,
    frequency_cap_hours: FREQUENCY_CAP_HOURS,
  };
}

async function logWhatsAppAttempt({
  customerId = null,
  phone,
  status,
  providerMessageId = null,
  errorMessage = null,
  suppressionReason = null,
}) {
  await supabaseAdmin
    .from('whatsapp_message_logs')
    .insert({
      customer_id: customerId,
      phone,
      message_type: 'abandoned_cart',
      template_name: TEMPLATE_NAME || null,
      status,
      provider_message_id: providerMessageId,
      error_message: errorMessage,
      suppression_reason: suppressionReason,
    })
    .catch(() => {});
}

export async function findAbandonedCarts(minIdleHours = ABANDON_HOURS) {
  const cutoff = new Date(Date.now() - minIdleHours * 60 * 60 * 1000).toISOString();

  const { data, error } = await supabaseAdmin
    .from('carts')
    .select(
      `id, updated_at, notified_at,
       customer:customers(id, first_name, last_name, name, email, phone, whatsapp_opted_out, whatsapp_marketing_consent),
       cart_items(id, quantity, variant:product_variants(id, size, color, price, product:products(id, name, image_url)))`
    )
    .lt('updated_at', cutoff)
    .is('notified_at', null)
    .order('updated_at', { ascending: true });

  if (error) throw new Error(error.message);
  return data || [];
}

export function cartValue(cart) {
  return cart.cart_items.reduce((sum, item) => sum + (item.variant?.price || 0) * item.quantity, 0);
}

export async function sendReminder(cart) {
  if (!isReminderConfigured()) {
    throw new Error(
      'WhatsApp abandoned-cart reminders are not configured yet (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID / WHATSAPP_ABANDONED_CART_TEMPLATE).'
    );
  }
  const phone = cart.customer?.phone;
  if (!phone) throw new Error('This customer has no phone number on file');

  // 1. Honor opt-out suppression
  if (cart.customer?.whatsapp_opted_out) {
    await logWhatsAppAttempt({
      customerId: cart.customer.id,
      phone,
      status: 'suppressed',
      suppressionReason: 'customer_opted_out',
    });
    throw new Error('Suppressed: customer has opted out of WhatsApp messages');
  }

  // 2. Enforce frequency cap (max 1 abandoned-cart reminder per 72h per phone)
  const capCutoff = new Date(Date.now() - FREQUENCY_CAP_HOURS * 60 * 60 * 1000).toISOString();
  const { data: recentLogs } = await supabaseAdmin
    .from('whatsapp_message_logs')
    .select('id')
    .eq('phone', phone)
    .eq('message_type', 'abandoned_cart')
    .eq('status', 'sent')
    .gte('created_at', capCutoff)
    .limit(1);

  if (recentLogs && recentLogs.length > 0) {
    await logWhatsAppAttempt({
      customerId: cart.customer.id,
      phone,
      status: 'suppressed',
      suppressionReason: `frequency_cap_${FREQUENCY_CAP_HOURS}h`,
    });
    throw new Error(`Suppressed: frequency cap reached (1 reminder per ${FREQUENCY_CAP_HOURS}h)`);
  }

  const firstName = cart.customer.first_name || cart.customer.name || 'there';

  try {
    const response = await whatsapp.sendTemplate(phone, TEMPLATE_NAME, TEMPLATE_LANG, [
      { type: 'body', parameters: [{ type: 'text', text: firstName }] },
    ]);

    const providerMessageId = response?.messages?.[0]?.id || null;
    await logWhatsAppAttempt({
      customerId: cart.customer.id,
      phone,
      status: 'sent',
      providerMessageId,
    });
  } catch (err) {
    await logWhatsAppAttempt({
      customerId: cart.customer.id,
      phone,
      status: 'failed',
      errorMessage: err.message,
    });
    throw err;
  }

  const { error } = await supabaseAdmin
    .from('carts')
    .update({ notified_at: new Date().toISOString() })
    .eq('id', cart.id);
  if (error) throw new Error(error.message);
}

export async function runScheduledReminders() {
  if (!isReminderConfigured()) return { sent: 0, skipped: 0, configured: false };

  const carts = await findAbandonedCarts();
  let sent = 0;
  let skipped = 0;
  for (const cart of carts) {
    try {
      await sendReminder(cart);
      sent += 1;
    } catch (err) {
      skipped += 1;
      console.error(`Abandoned-cart reminder skipped/failed for cart ${cart.id}:`, err.message);
    }
  }
  return { sent, skipped, configured: true };
}
