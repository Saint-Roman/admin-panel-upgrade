import { query } from '../config/db.js';
import { EMAIL_TEMPLATES, getEmailConfigStatus, sendEmail } from './email.js';
import * as whatsapp from './whatsapp.js';

const DEFAULT_WELCOME_TEMPLATE = 'saint_roman_welcome';

/**
 * Pure helper: decides whether first-purchase welcome automation should fire
 * and over which channels, strictly respecting consent, opt-out, and idempotency.
 */
export function evaluateFirstPurchaseWelcome({
  customer,
  eligibleOrderCount,
  settings,
  whatsappConfigured,
  emailConfigured,
}) {
  if (!settings?.welcome_enabled) {
    return { sendWhatsApp: false, sendEmail: false, templateName: null, reason: 'welcome_disabled' };
  }
  if (!customer) {
    return { sendWhatsApp: false, sendEmail: false, templateName: null, reason: 'customer_not_found' };
  }
  if (customer.first_purchase_welcome_sent_at) {
    return { sendWhatsApp: false, sendEmail: false, templateName: null, reason: 'already_sent' };
  }
  if (Number(eligibleOrderCount) !== 1) {
    return { sendWhatsApp: false, sendEmail: false, templateName: null, reason: 'not_first_order' };
  }

  const templateName = (settings.welcome_template || DEFAULT_WELCOME_TEMPLATE).trim() || DEFAULT_WELCOME_TEMPLATE;
  const sendWhatsApp = Boolean(
    whatsappConfigured &&
      customer.phone &&
      customer.whatsapp_opted_out !== true &&
      customer.whatsapp_marketing_consent === true
  );
  const sendEmailFlag = Boolean(
    emailConfigured &&
      customer.email &&
      customer.email_marketing_consent === true
  );

  if (!sendWhatsApp && !sendEmailFlag) {
    const reason = !whatsappConfigured && !emailConfigured
      ? 'no_channel_configured'
      : customer.whatsapp_opted_out
      ? 'opted_out'
      : 'no_promotional_consent';
    return { sendWhatsApp: false, sendEmail: false, templateName, reason };
  }

  return { sendWhatsApp, sendEmail: sendEmailFlag, templateName, reason: null };
}

/**
 * Pure helper: builds transactional email subject/body for order & shipment milestones.
 */
export function buildTransactionalEmailContent(eventType, order, meta = {}) {
  const orderNumber = order?.order_number || 'your order';
  const customerName = order?.customer_name || 'Valued Customer';
  const totalFormatted = order?.total != null ? `₹${Number(order.total).toLocaleString('en-IN')}` : '';
  const courier = meta.courier || order?.courier || 'our courier partner';
  const awb = meta.awb || order?.tracking_number || null;

  switch (eventType) {
    case 'order_confirmed':
      return {
        templateKey: 'order_confirmed',
        subject: `Order Confirmed — ${orderNumber}`,
        text: [
          `Hi ${customerName},`,
          '',
          `Thank you for shopping with Saint Roman. Your order ${orderNumber}${totalFormatted ? ` (${totalFormatted})` : ''} has been confirmed and is now being prepared for dispatch.`,
          '',
          'We will notify you again as soon as your shipment is on its way.',
        ].join('\n'),
      };
    case 'payment_failed':
      return {
        templateKey: 'payment_failed',
        subject: `Payment Could Not Be Completed — ${orderNumber}`,
        text: [
          `Hi ${customerName},`,
          '',
          `Your payment for order ${orderNumber}${totalFormatted ? ` (${totalFormatted})` : ''} could not be completed${meta.reason ? ` (${meta.reason})` : ''}.`,
          '',
          'No stock has been charged. You can retry checkout anytime from your Saint Roman account.',
        ].join('\n'),
      };
    case 'order_shipped':
      return {
        templateKey: 'order_shipped',
        subject: `Your Saint Roman Order ${orderNumber} Has Shipped`,
        text: [
          `Hi ${customerName},`,
          '',
          `Great news! Your order ${orderNumber} has been dispatched via ${courier}${awb ? ` (AWB / Tracking: ${awb})` : ''}.`,
          '',
          'You can follow your delivery updates from your Saint Roman account.',
        ].join('\n'),
      };
    case 'order_delivered':
      return {
        templateKey: 'order_delivered',
        subject: `Delivered — Saint Roman Order ${orderNumber}`,
        text: [
          `Hi ${customerName},`,
          '',
          `Your Saint Roman order ${orderNumber} has been delivered${awb ? ` (Tracking: ${awb})` : ''}.`,
          '',
          'We hope you love your pieces. Reply or contact Saint Roman Concierge if you need any assistance.',
        ].join('\n'),
      };
    default:
      return null;
  }
}

/**
 * Sends a transactional notification for key order lifecycle events.
 * Never throws so payment/shipping webhooks and order transitions cannot break.
 */
export async function sendTransactionalOrderNotification({ eventType, order, meta = {} }) {
  try {
    if (!order) return { sent: false, reason: 'missing_order' };
    const content = buildTransactionalEmailContent(eventType, order, meta);
    if (!content) return { sent: false, reason: 'unsupported_event' };

    let email = order.customer_email || null;
    if (!email && order.customer_id) {
      const { rows } = await query('SELECT email FROM customers WHERE id = $1 LIMIT 1', [order.customer_id]);
      email = rows[0]?.email || null;
    }

    if (!email) {
      return { sent: false, reason: 'no_customer_email' };
    }

    const emailStatus = getEmailConfigStatus();
    if (!emailStatus.configured) {
      return { sent: false, skipped: true, reason: 'email_not_configured' };
    }

    const res = await sendEmail({
      to: email,
      subject: content.subject,
      text: content.text,
      category: 'transactional',
      templateKey: content.templateKey,
    });
    return { sent: Boolean(res?.sent), channel: 'email', result: res };
  } catch (err) {
    console.error(`[orderNotifications] Failed (${eventType}):`, err.message);
    return { sent: false, error: err.message };
  }
}

/**
 * Fires First-Purchase Welcome automation once per customer (idempotent via
 * customers.first_purchase_welcome_sent_at) when enabled in comms_settings.
 * Never throws.
 */
export async function maybeSendFirstPurchaseWelcome({ customerId }) {
  try {
    if (!customerId) return { sent: false, reason: 'no_customer_id' };

    const [settingsRes, customerRes, countRes] = await Promise.all([
      query('SELECT welcome_enabled, welcome_template FROM comms_settings WHERE id = 1 LIMIT 1'),
      query(
        `SELECT id, name, first_name, email, phone,
                whatsapp_marketing_consent, whatsapp_opted_out,
                email_marketing_consent, first_purchase_welcome_sent_at
         FROM customers
         WHERE id = $1
         LIMIT 1`,
        [customerId]
      ),
      query(
        `SELECT COUNT(*)::int AS paid_count
         FROM orders
         WHERE customer_id = $1
           AND payment_status = 'paid'
           AND status <> 'cancelled'`,
        [customerId]
      ),
    ]);

    const settings = settingsRes.rows[0] || { welcome_enabled: false, welcome_template: DEFAULT_WELCOME_TEMPLATE };
    const customer = customerRes.rows[0] || null;
    const eligibleOrderCount = Number(countRes.rows[0]?.paid_count || 0);

    const decision = evaluateFirstPurchaseWelcome({
      customer,
      eligibleOrderCount,
      settings,
      whatsappConfigured: whatsapp.isConfigured(),
      emailConfigured: getEmailConfigStatus().configured,
    });

    if (!decision.sendWhatsApp && !decision.sendEmail) {
      return { sent: false, reason: decision.reason };
    }

    let anySent = false;
    const channels = [];

    if (decision.sendWhatsApp) {
      const firstName = customer.first_name || customer.name || 'Customer';
      try {
        const resp = await whatsapp.sendTemplate(customer.phone, decision.templateName, 'en', [
          { type: 'body', parameters: [{ type: 'text', text: firstName }] },
        ]);
        anySent = true;
        channels.push('whatsapp');
        await query(
          `INSERT INTO whatsapp_message_logs
             (customer_id, phone, message_type, template_name, status, provider_message_id, consent_verified)
           VALUES ($1, $2, 'first_purchase_welcome', $3, 'sent', $4, true)`,
          [customer.id, customer.phone, decision.templateName, resp?.messages?.[0]?.id || null]
        ).catch(() => {});
      } catch (err) {
        await query(
          `INSERT INTO whatsapp_message_logs
             (customer_id, phone, message_type, template_name, status, error_message, consent_verified)
           VALUES ($1, $2, 'first_purchase_welcome', $3, 'failed', $4, true)`,
          [customer.id, customer.phone, decision.templateName, err.message]
        ).catch(() => {});
      }
    }

    if (decision.sendEmail) {
      const tpl = EMAIL_TEMPLATES.find((t) => t.key === 'first_purchase') || {
        subject: 'Thank you for your first Saint Roman order',
        body: 'Thank you for your first purchase with Saint Roman. Each order is carefully inspected and packaged for a premium unboxing experience.',
      };
      const emailRes = await sendEmail({
        to: customer.email,
        subject: tpl.subject,
        text: tpl.body,
        category: 'transactional',
        templateKey: 'first_purchase',
      });
      if (emailRes?.sent) {
        anySent = true;
        channels.push('email');
      }
    }

    if (anySent) {
      await query(
        'UPDATE customers SET first_purchase_welcome_sent_at = $1 WHERE id = $2 AND first_purchase_welcome_sent_at IS NULL',
        [new Date().toISOString(), customer.id]
      );
    }

    return { sent: anySent, channels };
  } catch (err) {
    console.error('[orderNotifications] First-purchase welcome failed:', err.message);
    return { sent: false, error: err.message };
  }
}
