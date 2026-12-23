import { query } from '../config/db.js';
import * as whatsapp from './whatsapp.js';
import { getEmailConfigStatus, sendEmail } from './email.js';

export const ABANDON_HOURS = 24;
export const FREQUENCY_CAP_HOURS = 72;
export const DEFAULT_RETRY_LIMIT = 1;

const TEMPLATE_NAME = process.env.WHATSAPP_ABANDONED_CART_TEMPLATE;
const TEMPLATE_LANG = process.env.WHATSAPP_ABANDONED_CART_TEMPLATE_LANG || 'en';

let schedulerRunning = false;

export function isReminderConfigured() {
  return whatsapp.isConfigured() && Boolean(TEMPLATE_NAME);
}

export function isEmailFallbackConfigured() {
  return getEmailConfigStatus().configured;
}

export function isAnyReminderChannelConfigured() {
  return isReminderConfigured() || isEmailFallbackConfigured();
}

export async function getAbandonedCartSettings() {
  const defaults = {
    abandoned_cart_enabled: false,
    abandoned_cart_delay_hours: ABANDON_HOURS,
    abandoned_cart_retry_limit: DEFAULT_RETRY_LIMIT,
    frequency_cap_hours: FREQUENCY_CAP_HOURS,
  };
  try {
    const { rows } = await query(
      `SELECT abandoned_cart_enabled, abandoned_cart_delay_hours,
              abandoned_cart_retry_limit, frequency_cap_hours
       FROM comms_settings
       WHERE id = 1
       LIMIT 1`
    );
    const row = rows[0];
    if (!row) return defaults;
    return {
      abandoned_cart_enabled: Boolean(row.abandoned_cart_enabled),
      abandoned_cart_delay_hours: Math.max(1, Number(row.abandoned_cart_delay_hours || ABANDON_HOURS)),
      abandoned_cart_retry_limit: Math.max(0, Number(row.abandoned_cart_retry_limit ?? DEFAULT_RETRY_LIMIT)),
      frequency_cap_hours: Math.max(12, Number(row.frequency_cap_hours || FREQUENCY_CAP_HOURS)),
    };
  } catch {
    return defaults;
  }
}

export function getWhatsAppHealth(settings = null) {
  const emailStatus = getEmailConfigStatus();
  return {
    configured: isReminderConfigured(),
    whatsapp_api_configured: whatsapp.isConfigured(),
    email_fallback_configured: emailStatus.configured,
    email_provider: emailStatus.provider,
    any_channel_configured: isAnyReminderChannelConfigured(),
    template_name: TEMPLATE_NAME || null,
    template_lang: TEMPLATE_LANG,
    enabled: settings ? Boolean(settings.abandoned_cart_enabled) : false,
    abandon_hours: settings?.abandoned_cart_delay_hours ?? ABANDON_HOURS,
    retry_limit: settings?.abandoned_cart_retry_limit ?? DEFAULT_RETRY_LIMIT,
    frequency_cap_hours: settings?.frequency_cap_hours ?? FREQUENCY_CAP_HOURS,
  };
}

/**
 * Pure decision helper: selects the best eligible reminder channel ('whatsapp', 'email', or null)
 * while enforcing opt-out suppression, promotional consent, frequency caps, and retry limits.
 */
export function selectAbandonedCartChannel({
  customer,
  whatsappConfigured,
  emailConfigured,
  recentWaSent = false,
  recentEmailSent = false,
  failedWaAttempts = 0,
  retryLimit = DEFAULT_RETRY_LIMIT,
}) {
  const canTryWhatsApp =
    Boolean(whatsappConfigured) &&
    Boolean(customer?.phone) &&
    customer?.whatsapp_opted_out !== true &&
    !recentWaSent &&
    failedWaAttempts <= retryLimit;

  if (canTryWhatsApp) {
    return { channel: 'whatsapp', reason: null };
  }

  const canTryEmail =
    Boolean(emailConfigured) &&
    Boolean(customer?.email) &&
    customer?.email_marketing_consent === true &&
    !recentEmailSent;

  if (canTryEmail) {
    return { channel: 'email', reason: null };
  }

  // Determine the clearest suppression / error reason
  if (!whatsappConfigured && !emailConfigured) {
    return { channel: null, reason: 'no_channel_configured' };
  }
  if (customer?.whatsapp_opted_out) {
    return { channel: null, reason: 'customer_opted_out' };
  }
  if (recentWaSent || recentEmailSent) {
    return { channel: null, reason: 'frequency_cap_reached' };
  }
  if (failedWaAttempts > retryLimit) {
    return { channel: null, reason: 'retry_limit_reached' };
  }
  if (!customer?.phone && !customer?.email) {
    return { channel: null, reason: 'no_contact_info' };
  }
  if (!customer?.phone && customer?.email && customer?.email_marketing_consent !== true) {
    return { channel: null, reason: 'no_email_consent' };
  }
  return { channel: null, reason: 'channel_unavailable' };
}

async function logWhatsAppAttempt({
  customerId = null,
  phone,
  status,
  providerMessageId = null,
  errorMessage = null,
  suppressionReason = null,
  retryCount = 0,
}) {
  try {
    await query(
      `INSERT INTO whatsapp_message_logs (
         customer_id, phone, message_type, template_name, status,
         provider_message_id, error_message, suppression_reason, retry_count
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        customerId,
        phone || 'unknown',
        'abandoned_cart',
        TEMPLATE_NAME || null,
        status,
        providerMessageId,
        errorMessage,
        suppressionReason,
        retryCount,
      ]
    );
  } catch {
    // swallow — logging must never break reminder processing
  }
}

export async function findAbandonedCarts(minIdleHours = null) {
  const effectiveHours = minIdleHours != null ? Number(minIdleHours) : (await getAbandonedCartSettings()).abandoned_cart_delay_hours;
  const cutoff = new Date(Date.now() - effectiveHours * 60 * 60 * 1000).toISOString();

  const { rows: cartRows } = await query(
    `SELECT
       c.id,
       c.updated_at,
       c.notified_at,
       cu.id AS customer_id,
       cu.first_name AS customer_first_name,
       cu.last_name AS customer_last_name,
       cu.name AS customer_name,
       cu.email AS customer_email,
       cu.phone AS customer_phone,
       cu.whatsapp_opted_out AS customer_whatsapp_opted_out,
       cu.whatsapp_marketing_consent AS customer_whatsapp_marketing_consent,
       cu.email_marketing_consent AS customer_email_marketing_consent
     FROM carts c
     LEFT JOIN customers cu ON cu.id = c.customer_id
     WHERE c.updated_at < $1 AND c.notified_at IS NULL
     ORDER BY c.updated_at ASC`,
    [cutoff]
  );

  if (cartRows.length === 0) return [];

  const cartIds = cartRows.map((c) => c.id);
  const { rows: itemRows } = await query(
    `SELECT
       ci.id,
       ci.cart_id,
       ci.quantity,
       pv.id AS variant_id,
       pv.size AS variant_size,
       pv.color AS variant_color,
       pv.price AS variant_price,
       p.id AS product_id,
       p.name AS product_name,
       p.image_url AS product_image_url
     FROM cart_items ci
     LEFT JOIN product_variants pv ON pv.id = ci.variant_id
     LEFT JOIN products p ON p.id = pv.product_id
     WHERE ci.cart_id = ANY($1)`,
    [cartIds]
  );

  const itemsByCart = new Map();
  for (const row of itemRows) {
    if (!itemsByCart.has(row.cart_id)) itemsByCart.set(row.cart_id, []);
    itemsByCart.get(row.cart_id).push({
      id: row.id,
      quantity: Number(row.quantity),
      variant: row.variant_id
        ? {
            id: row.variant_id,
            size: row.variant_size,
            color: row.variant_color,
            price: row.variant_price != null ? Number(row.variant_price) : null,
            product: row.product_id
              ? {
                  id: row.product_id,
                  name: row.product_name,
                  image_url: row.product_image_url,
                }
              : null,
          }
        : null,
    });
  }

  return cartRows.map((row) => ({
    id: row.id,
    updated_at: row.updated_at,
    notified_at: row.notified_at,
    customer: row.customer_id
      ? {
          id: row.customer_id,
          first_name: row.customer_first_name,
          last_name: row.customer_last_name,
          name: row.customer_name,
          email: row.customer_email,
          phone: row.customer_phone,
          whatsapp_opted_out: row.customer_whatsapp_opted_out,
          whatsapp_marketing_consent: row.customer_whatsapp_marketing_consent,
          email_marketing_consent: row.customer_email_marketing_consent,
        }
      : null,
    cart_items: itemsByCart.get(row.id) || [],
  }));
}

export function cartValue(cart) {
  return cart.cart_items.reduce((sum, item) => sum + (item.variant?.price || 0) * item.quantity, 0);
}

function buildAbandonedCartEmailText(cart) {
  const firstName = cart.customer?.first_name || cart.customer?.name || 'there';
  const lines = (cart.cart_items || [])
    .slice(0, 5)
    .map((item) => {
      const name = item.variant?.product?.name || 'Item';
      const variant = [item.variant?.size, item.variant?.color].filter(Boolean).join(' / ');
      return `• ${name}${variant ? ` (${variant})` : ''} × ${item.quantity}`;
    });
  const total = cartValue(cart);
  return [
    `Hi ${firstName},`,
    '',
    'You left a few Saint Roman pieces waiting in your bag:',
    ...(lines.length > 0 ? lines : ['• Your saved Saint Roman items']),
    total > 0 ? `\nEstimated bag total: ₹${Number(total).toLocaleString('en-IN')}` : '',
    '',
    'Return anytime to complete your order before your selected sizes sell out.',
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

async function sendEmailReminderFallback(cart, freqCapHours) {
  const email = cart.customer?.email;
  if (!isEmailFallbackConfigured() || !email || cart.customer?.email_marketing_consent !== true) {
    return { sent: false };
  }

  const capCutoff = new Date(Date.now() - freqCapHours * 60 * 60 * 1000).toISOString();
  const { rows: recentEmailRows } = await query(
    `SELECT id
     FROM email_logs
     WHERE recipient = $1 AND category = 'abandoned_cart' AND status = 'sent' AND created_at >= $2
     LIMIT 1`,
    [email, capCutoff]
  );
  if (recentEmailRows.length > 0) {
    return { sent: false, reason: `frequency_cap_${freqCapHours}h` };
  }

  const emailRes = await sendEmail({
    to: email,
    subject: 'You left something behind at Saint Roman',
    text: buildAbandonedCartEmailText(cart),
    category: 'abandoned_cart',
    templateKey: 'abandoned_cart',
  });

  if (emailRes?.sent) {
    await query('UPDATE carts SET notified_at = $1 WHERE id = $2', [
      new Date().toISOString(),
      cart.id,
    ]);
    return { sent: true, channel: 'email' };
  }
  return { sent: false, error: emailRes?.error || emailRes?.reason || 'Email fallback failed' };
}

export async function sendReminder(cart, options = {}) {
  const settings = options.settings || (await getAbandonedCartSettings());
  const freqCapHours = settings.frequency_cap_hours;
  const retryLimit = settings.abandoned_cart_retry_limit;
  const whatsappConfigured = isReminderConfigured();
  const emailConfigured = isEmailFallbackConfigured();

  const phone = cart.customer?.phone || null;
  const email = cart.customer?.email || null;
  const capCutoff = new Date(Date.now() - freqCapHours * 60 * 60 * 1000).toISOString();

  let recentWaSent = false;
  let failedWaAttempts = 0;
  if (phone) {
    const [recentRes, failedRes] = await Promise.all([
      query(
        `SELECT id
         FROM whatsapp_message_logs
         WHERE phone = $1 AND message_type = 'abandoned_cart' AND status IN ('sent', 'delivered', 'read') AND created_at >= $2
         LIMIT 1`,
        [phone, capCutoff]
      ),
      query(
        `SELECT COUNT(*)::int AS cnt
         FROM whatsapp_message_logs
         WHERE phone = $1 AND message_type = 'abandoned_cart' AND status = 'failed' AND created_at >= $2`,
        [phone, cart.updated_at || capCutoff]
      ),
    ]);
    recentWaSent = recentRes.rows.length > 0;
    failedWaAttempts = Number(failedRes.rows[0]?.cnt || 0);
  }

  let recentEmailSent = false;
  if (email) {
    const { rows: recentEmailRows } = await query(
      `SELECT id
       FROM email_logs
       WHERE recipient = $1 AND category = 'abandoned_cart' AND status = 'sent' AND created_at >= $2
       LIMIT 1`,
      [email, capCutoff]
    );
    recentEmailSent = recentEmailRows.length > 0;
  }

  const decision = selectAbandonedCartChannel({
    customer: cart.customer,
    whatsappConfigured,
    emailConfigured,
    recentWaSent,
    recentEmailSent,
    failedWaAttempts,
    retryLimit,
  });

  // Log WhatsApp suppression if customer opted out or hit WhatsApp frequency cap/retry limit
  if (phone && cart.customer?.whatsapp_opted_out) {
    await logWhatsAppAttempt({
      customerId: cart.customer.id,
      phone,
      status: 'suppressed',
      suppressionReason: 'customer_opted_out',
    });
  } else if (phone && recentWaSent && decision.channel !== 'whatsapp') {
    await logWhatsAppAttempt({
      customerId: cart.customer.id,
      phone,
      status: 'suppressed',
      suppressionReason: `frequency_cap_${freqCapHours}h`,
    });
  } else if (phone && failedWaAttempts > retryLimit && decision.channel !== 'whatsapp') {
    await logWhatsAppAttempt({
      customerId: cart.customer.id,
      phone,
      status: 'suppressed',
      suppressionReason: `retry_limit_${retryLimit}`,
      retryCount: failedWaAttempts,
    });
  }

  if (decision.channel === 'whatsapp') {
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
        retryCount: failedWaAttempts,
      });

      await query('UPDATE carts SET notified_at = $1 WHERE id = $2', [
        new Date().toISOString(),
        cart.id,
      ]);
      return { sent: true, channel: 'whatsapp' };
    } catch (err) {
      await logWhatsAppAttempt({
        customerId: cart.customer.id,
        phone,
        status: 'failed',
        errorMessage: err.message,
        retryCount: failedWaAttempts + 1,
      });

      // Attempt Email fallback if WhatsApp delivery failed and customer consented to email
      const fallback = await sendEmailReminderFallback(cart, freqCapHours);
      if (fallback.sent) {
        return { sent: true, channel: 'email', fallback_from: 'whatsapp' };
      }
      throw err;
    }
  }

  if (decision.channel === 'email') {
    const emailResult = await sendEmailReminderFallback(cart, freqCapHours);
    if (emailResult.sent) {
      return { sent: true, channel: 'email' };
    }
    throw new Error(emailResult.error || 'Failed to send abandoned-cart email reminder');
  }

  const reasonMessages = {
    no_channel_configured:
      'Neither WhatsApp abandoned-cart template (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID / WHATSAPP_ABANDONED_CART_TEMPLATE) nor Email provider is configured in server/.env.',
    customer_opted_out: 'Suppressed: customer has opted out of WhatsApp messages and has no eligible email fallback',
    frequency_cap_reached: `Suppressed: frequency cap reached (1 reminder per ${freqCapHours}h)`,
    retry_limit_reached: `Suppressed: retry limit reached (${retryLimit} retries max)`,
    no_contact_info: 'This customer has no phone number or email on file',
    no_email_consent: 'Customer has no phone number and has not opted into email marketing',
    channel_unavailable: 'No eligible reminder channel available for this customer',
  };

  throw new Error(reasonMessages[decision.reason] || 'Could not send abandoned-cart reminder');
}

export async function runScheduledReminders() {
  if (schedulerRunning) {
    return { sent: 0, sent_whatsapp: 0, sent_email: 0, skipped: 0, already_running: true };
  }

  schedulerRunning = true;
  try {
    const settings = await getAbandonedCartSettings();
    const configured = isAnyReminderChannelConfigured();

    if (!settings.abandoned_cart_enabled) {
      return {
        sent: 0,
        sent_whatsapp: 0,
        sent_email: 0,
        skipped: 0,
        configured,
        enabled: false,
      };
    }

    if (!configured) {
      return {
        sent: 0,
        sent_whatsapp: 0,
        sent_email: 0,
        skipped: 0,
        configured: false,
        enabled: true,
      };
    }

    const carts = await findAbandonedCarts(settings.abandoned_cart_delay_hours);
    let sent = 0;
    let sentWhatsapp = 0;
    let sentEmail = 0;
    let skipped = 0;

    for (const cart of carts) {
      try {
        const res = await sendReminder(cart, { settings });
        if (res?.sent) {
          sent += 1;
          if (res.channel === 'whatsapp') sentWhatsapp += 1;
          if (res.channel === 'email') sentEmail += 1;
        }
      } catch (err) {
        skipped += 1;
        console.error(`Abandoned-cart reminder skipped/failed for cart ${cart.id}:`, err.message);
      }
    }

    return {
      sent,
      sent_whatsapp: sentWhatsapp,
      sent_email: sentEmail,
      skipped,
      configured: true,
      enabled: true,
      delay_hours: settings.abandoned_cart_delay_hours,
      retry_limit: settings.abandoned_cart_retry_limit,
      frequency_cap_hours: settings.frequency_cap_hours,
    };
  } finally {
    schedulerRunning = false;
  }
}
