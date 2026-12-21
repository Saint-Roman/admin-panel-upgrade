import { Router } from 'express';
import { z } from 'zod';
import { query } from '../config/db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { EMAIL_TEMPLATES, getEmailConfigStatus, renderBrandedEmailHtml, sendEmail, testEmailConnection } from '../lib/email.js';
import * as wa from '../lib/whatsapp.js';
import { getWhatsAppHealth } from '../lib/abandonedCarts.js';
import { maskPhone } from '../lib/customerStats.js';
import { logAudit } from '../lib/audit.js';

const router = Router();

const settingsSchema = z.object({
  welcome_enabled: z.boolean().optional(),
  welcome_template: z.string().max(120).optional(),
  promo_enabled: z.boolean().optional(),
  abandoned_cart_enabled: z.boolean().optional(),
  abandoned_cart_delay_hours: z.coerce.number().int().min(1).max(168).optional(),
  abandoned_cart_retry_limit: z.coerce.number().int().min(0).max(5).optional(),
  frequency_cap_hours: z.coerce.number().int().min(12).max(720).optional(),
});

const waCampaignSchema = z.object({
  campaign_name: z.string().trim().min(2).max(120),
  template_name: z.string().trim().min(1).max(120),
  template_lang: z.string().trim().max(10).default('en'),
  segment: z.string().default('all_consented'),
  preview_message: z.string().max(1000).optional(),
  link_url: z.string().max(500).optional(),
});

const emailCampaignSchema = z.object({
  campaign_name: z.string().trim().min(2).max(120),
  subject: z.string().trim().min(2).max(200),
  body: z.string().trim().min(5).max(8000),
  template_key: z.string().max(60).optional(),
  audience: z.enum(['newsletter_subscribers', 'consented_customers']).default('newsletter_subscribers'),
});

// Pure eligibility helper (unit-testable): enforces explicit promotional opt-in & opt-out suppression
export function isCustomerEligibleForWhatsAppPromo(customer) {
  if (!customer || !customer.phone) return false;
  if (customer.whatsapp_opted_out === true) return false;
  return customer.whatsapp_marketing_consent === true;
}

// Pure idempotency helper for First-Purchase Welcome automation
export function canSendFirstPurchaseWelcome({ customer, eligibleOrderCount, whatsappConfigured }) {
  if (!whatsappConfigured) return { allowed: false, reason: 'whatsapp_not_configured' };
  if (!customer || !customer.phone) return { allowed: false, reason: 'no_phone' };
  if (customer.whatsapp_opted_out) return { allowed: false, reason: 'opted_out' };
  if (!customer.whatsapp_marketing_consent) return { allowed: false, reason: 'no_promotional_consent' };
  if (customer.first_purchase_welcome_sent_at) return { allowed: false, reason: 'already_sent' };
  if (eligibleOrderCount !== 1) return { allowed: false, reason: 'not_first_order' };
  return { allowed: true };
}

router.use(requireAuth, requirePermission('marketing.manage'));

// ─── Connection Status & Settings ───────────────────────────────────────
router.get('/status', async (req, res) => {
  const emailStatus = getEmailConfigStatus();

  const [settingsRes, customersRes, newsletterRes] = await Promise.all([
    query('SELECT * FROM comms_settings WHERE id = 1 LIMIT 1'),
    query('SELECT id, phone, whatsapp_marketing_consent, whatsapp_opted_out, email, email_marketing_consent FROM customers'),
    query('SELECT id, is_subscribed FROM newsletter_subscribers'),
  ]);

  const settings = settingsRes.rows[0] ?? null;
  const waHealth = getWhatsAppHealth(settings);
  const allCustomers = customersRes.rows ?? [];
  const waEligibleCount = allCustomers.filter(isCustomerEligibleForWhatsAppPromo).length;
  const waOptedOutCount = allCustomers.filter((c) => c.whatsapp_opted_out).length;
  const emailConsentedCount = allCustomers.filter((c) => c.email && c.email_marketing_consent).length;
  const newsletterActiveCount = (newsletterRes.rows ?? []).filter((s) => s.is_subscribed).length;

  res.json({
    whatsapp: {
      ...waHealth,
      status: waHealth.whatsapp_api_configured ? 'connected' : 'not_configured',
      eligible_audience_count: waEligibleCount,
      opted_out_count: waOptedOutCount,
    },
    email: {
      ...emailStatus,
      consented_customers_count: emailConsentedCount,
      newsletter_subscribers_count: newsletterActiveCount,
      templates: EMAIL_TEMPLATES,
    },
    settings: settings ?? {
      welcome_enabled: false,
      welcome_template: 'saint_roman_welcome',
      promo_enabled: false,
      abandoned_cart_enabled: false,
      abandoned_cart_delay_hours: 24,
      abandoned_cart_retry_limit: 1,
      frequency_cap_hours: 72,
    },
  });
});

// Honest WhatsApp connection test — never simulates success
router.post('/whatsapp/test', async (req, res) => {
  if (!wa.isConfigured()) {
    return res.status(503).json({
      ok: false,
      status: 'not_configured',
      error: 'WhatsApp Business API is not configured. Add WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID in server/.env.',
    });
  }

  try {
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const response = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneId)}?fields=verified_name,display_phone_number`, {
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` },
    });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) {
      return res.status(502).json({
        ok: false,
        status: 'error',
        error: json?.error?.message || `Meta Graph API returned HTTP ${response.status}`,
      });
    }
    res.json({
      ok: true,
      status: 'connected',
      verified_name: json.verified_name || null,
      display_phone_number: json.display_phone_number || null,
    });
  } catch (err) {
    res.status(502).json({ ok: false, status: 'error', error: err.message });
  }
});

// Honest Email connection test — never simulates success
router.post('/email/test', async (req, res) => {
  const result = await testEmailConnection();
  if (!result.ok) {
    return res.status(result.status === 'not_configured' ? 503 : 502).json(result);
  }
  res.json(result);
});

router.put('/settings', validateBody(settingsSchema), async (req, res) => {
  const { rows: beforeRows } = await query('SELECT * FROM comms_settings WHERE id = 1 LIMIT 1');
  const before = beforeRows[0] ?? null;

  const payload = { id: 1, ...req.body, updated_at: new Date().toISOString() };
  const cols = Object.keys(payload);
  const vals = cols.map((c) => payload[c]);
  const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
  const updates = cols
    .filter((c) => c !== 'id')
    .map((c) => `${c} = EXCLUDED.${c}`)
    .join(', ');

  let data;
  try {
    const { rows } = await query(
      `INSERT INTO comms_settings (${cols.join(', ')})
       VALUES (${placeholders})
       ON CONFLICT (id) DO UPDATE SET ${updates}
       RETURNING *`,
      vals
    );
    data = rows[0];
  } catch (err) {
    return res.status(400).json({ error: err.message, code: 'DB_ERROR' });
  }

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'comms_settings_updated',
    entityType: 'comms_settings',
    entityId: '1',
    before,
    after: data,
    ip: req.ip,
  });

  res.json({ settings: data });
});

// ─── WhatsApp Promotional Campaign Send (Strictly Consented Audience) ───
router.post('/whatsapp/campaigns/send', validateBody(waCampaignSchema), async (req, res) => {
  if (!wa.isConfigured()) {
    return res.status(503).json({
      error: 'WhatsApp provider is not configured. Connect WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID before sending campaigns.',
      code: 'WHATSAPP_NOT_CONFIGURED',
    });
  }

  const { campaign_name, template_name, template_lang } = req.body;
  let customers;
  try {
    const result = await query(
      'SELECT id, name, first_name, phone, whatsapp_marketing_consent, whatsapp_opted_out FROM customers'
    );
    customers = result.rows;
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  const eligible = (customers ?? []).filter(isCustomerEligibleForWhatsAppPromo);
  let sent = 0;
  let failed = 0;

  for (const c of eligible) {
    try {
      const resp = await wa.sendTemplate(c.phone, template_name, template_lang, [
        { type: 'body', parameters: [{ type: 'text', text: c.first_name || c.name || 'Customer' }] },
      ]);
      sent += 1;
      await query(
        `INSERT INTO whatsapp_message_logs
           (customer_id, phone, message_type, campaign_name, template_name, status, provider_message_id, consent_verified)
         VALUES ($1, $2, 'promotional_campaign', $3, $4, 'sent', $5, true)`,
        [c.id, c.phone, campaign_name, template_name, resp?.messages?.[0]?.id || null]
      );
    } catch (err) {
      failed += 1;
      await query(
        `INSERT INTO whatsapp_message_logs
           (customer_id, phone, message_type, campaign_name, template_name, status, error_message, consent_verified)
         VALUES ($1, $2, 'promotional_campaign', $3, $4, 'failed', $5, true)`,
        [c.id, c.phone, campaign_name, template_name, err.message]
      );
    }
  }

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'whatsapp_campaign_sent',
    entityType: 'whatsapp_campaign',
    entityId: campaign_name,
    after: { eligible: eligible.length, sent, failed, template_name },
    ip: req.ip,
  });

  res.json({ eligible: eligible.length, sent, failed });
});

// ─── Email / Newsletter Broadcast (Honors Unsubscribe & Missing Creds) ──
router.post('/email/send-broadcast', validateBody(emailCampaignSchema), async (req, res) => {
  const emailStatus = getEmailConfigStatus();
  if (!emailStatus.configured) {
    return res.status(503).json({
      error: 'Email provider is not configured. Set RESEND_API_KEY and EMAIL_FROM in server/.env before sending.',
      code: 'EMAIL_NOT_CONFIGURED',
    });
  }

  const { campaign_name, subject, body, template_key, audience } = req.body;
  let recipients = [];

  if (audience === 'newsletter_subscribers') {
    const { rows } = await query(
      'SELECT email FROM newsletter_subscribers WHERE is_subscribed = true'
    );
    recipients = rows.map((r) => r.email).filter(Boolean);
  } else {
    const { rows } = await query(
      'SELECT email FROM customers WHERE email_marketing_consent = true AND email IS NOT NULL'
    );
    recipients = rows.map((r) => r.email).filter(Boolean);
  }

  const uniqueRecipients = Array.from(new Set(recipients.map((e) => e.toLowerCase())));
  const html = renderBrandedEmailHtml({ subject, body });

  let sent = 0;
  let failed = 0;
  for (const to of uniqueRecipients) {
    const result = await sendEmail({
      to,
      subject,
      html,
      text: body,
      category: audience === 'newsletter_subscribers' ? 'newsletter' : 'marketing',
      campaignName: campaign_name,
      templateKey: template_key || null,
    });
    if (result.sent) sent += 1;
    else failed += 1;
  }

  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: 'email_campaign_sent',
    entityType: 'email_campaign',
    entityId: campaign_name,
    after: { audience, eligible: uniqueRecipients.length, sent, failed },
    ip: req.ip,
  });

  res.json({ eligible: uniqueRecipients.length, sent, failed });
});

// ─── WhatsApp & Email Message Logs ──────────────────────────────────────
router.get('/whatsapp/logs', async (req, res) => {
  let rows;
  try {
    const result = await query(
      `SELECT wml.*,
              c.id AS customer_ref_id, c.name AS customer_ref_name,
              c.whatsapp_marketing_consent AS customer_ref_consent,
              c.whatsapp_opted_out AS customer_ref_opted_out
       FROM whatsapp_message_logs wml
       LEFT JOIN customers c ON c.id = wml.customer_id
       ORDER BY wml.created_at DESC
       LIMIT 100`
    );
    rows = result.rows;
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  const logs = (rows ?? []).map((row) => {
    const {
      customer_ref_id,
      customer_ref_name,
      customer_ref_consent,
      customer_ref_opted_out,
      ...logFields
    } = row;
    const customer = customer_ref_id
      ? {
          id: customer_ref_id,
          name: customer_ref_name,
          whatsapp_marketing_consent: customer_ref_consent,
          whatsapp_opted_out: customer_ref_opted_out,
        }
      : null;

    return {
      ...logFields,
      customer,
      masked_phone: maskPhone(row.phone),
      customer_name: customer?.name || 'Unknown',
      consent_status: customer?.whatsapp_opted_out
        ? 'opted_out'
        : customer?.whatsapp_marketing_consent
        ? 'opted_in'
        : 'no_promo_consent',
    };
  });

  res.json({ logs });
});

router.get('/email/logs', async (req, res) => {
  try {
    const { rows } = await query(
      'SELECT * FROM email_logs ORDER BY created_at DESC LIMIT 100'
    );
    res.json({ logs: rows ?? [] });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
