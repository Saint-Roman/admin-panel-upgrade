import { query } from '../config/db.js';

// Shared Email Service (Person 3 -> All Modules)
// Supports Brevo (Sendinblue) and Resend HTTP APIs out of the box, logs every attempt
// to `email_logs`, and fails honestly when credentials are not configured.

export const EMAIL_TEMPLATES = [
  {
    key: 'welcome',
    name: 'Welcome to Saint Roman',
    category: 'marketing',
    subject: 'Welcome to the House of Saint Roman',
    previewText: 'Discover our luxury essentials and timeless craftsmanship.',
    body: 'Welcome to Saint Roman. We are delighted to have you join our community. Explore our latest collections crafted for effortless elegance and comfort.',
  },
  {
    key: 'first_purchase',
    name: 'First-Purchase Appreciation',
    category: 'transactional',
    subject: 'Thank you for your first Saint Roman order',
    previewText: 'Your first piece from Saint Roman is being prepared with care.',
    body: 'Thank you for your first purchase with Saint Roman. Each order is carefully inspected and packaged for a premium unboxing experience.',
  },
  {
    key: 'new_collection',
    name: 'New Collection Announcement',
    category: 'marketing',
    subject: 'Introducing the New Saint Roman Collection',
    previewText: 'New silhouettes, elevated fabrics, limited seasonal pieces.',
    body: 'Our newest collection has arrived. Discover refined essentials designed with luxury fabrics and precision tailoring.',
  },
  {
    key: 'promo_offer',
    name: 'Special Promotional Offer',
    category: 'marketing',
    subject: 'A Private Offer from Saint Roman',
    previewText: 'Enjoy an exclusive seasonal privilege on your next order.',
    body: 'As a valued member of Saint Roman, enjoy our latest seasonal offer on selected collections for a limited time.',
  },
  {
    key: 'newsletter',
    name: 'Saint Roman Club Newsletter',
    category: 'newsletter',
    subject: 'Inside Saint Roman — Curated Notes & Arrivals',
    previewText: 'Style notes, care guides, and upcoming releases.',
    body: 'Read the latest stories, fabric care tips, and upcoming collection previews from the Saint Roman studio.',
  },
  {
    key: 'support_reply',
    name: 'Customer Support Reply',
    category: 'support',
    subject: 'Update on your Saint Roman Support Request',
    previewText: 'Our concierge team has replied to your inquiry.',
    body: 'Thank you for contacting Saint Roman Concierge. Our team has reviewed your request and provided an update below.',
  },
];

export function renderBrandedEmailHtml({ subject, body }) {
  const safeBody = String(body || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br/>');

  return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:#0f0f13;color:#f4f4f8;font-family:Arial,sans-serif;">
  <div style="max-width:600px;margin:0 auto;background:#17171d;border:1px solid #2b2b36;border-radius:12px;overflow:hidden;">
    <div style="padding:20px 24px;border-bottom:1px solid #2b2b36;text-align:center;">
      <div style="font-size:18px;letter-spacing:3px;font-weight:700;color:#f4f4f8;">SAINT ROMAN</div>
    </div>
    <div style="padding:24px;line-height:1.6;font-size:14px;color:#e6e6ef;">
      <h2 style="margin:0 0 12px;font-size:16px;color:#ffffff;">${String(subject || '').replace(/</g, '&lt;')}</h2>
      <p style="margin:0;">${safeBody}</p>
    </div>
    <div style="padding:16px 24px;border-top:1px solid #2b2b36;font-size:11px;color:#9696a8;text-align:center;">
      Saint Roman Luxury Fashion &middot; You can update your communication preferences anytime.
    </div>
  </div>
</body>
</html>`;
}

function parseFromAddress(fromStr) {
  const raw = String(fromStr || '').trim();
  const match = raw.match(/^(?:"?([^"]*)"?\s*)?<([^>]+)>$/);
  if (match) {
    return { name: (match[1] || 'Saint Roman').trim(), email: match[2].trim() };
  }
  return { name: 'Saint Roman', email: raw };
}

export function getEmailConfigStatus() {
  const explicitProvider = (process.env.EMAIL_PROVIDER || '').toLowerCase();
  const provider = explicitProvider || (process.env.BREVO_API_KEY ? 'brevo' : 'resend');
  const from = process.env.EMAIL_FROM || '';

  if (provider === 'brevo') {
    const configured = Boolean(process.env.BREVO_API_KEY && from);
    return {
      provider: 'brevo',
      configured,
      status: configured ? 'connected' : 'not_configured',
      from: from || null,
      message: configured
        ? null
        : 'Set BREVO_API_KEY and EMAIL_FROM in server/.env to enable Brevo email delivery.',
    };
  }
  if (provider === 'resend') {
    const configured = Boolean(process.env.RESEND_API_KEY && from);
    return {
      provider: 'resend',
      configured,
      status: configured ? 'connected' : 'not_configured',
      from: from || null,
      message: configured
        ? null
        : 'Set RESEND_API_KEY and EMAIL_FROM in server/.env to enable Resend email delivery.',
    };
  }
  return {
    provider,
    configured: false,
    status: 'unsupported_provider',
    from: from || null,
    message: `Email provider "${provider}" is not supported without an SMTP client. Set EMAIL_PROVIDER=brevo (with BREVO_API_KEY) or EMAIL_PROVIDER=resend (with RESEND_API_KEY) and EMAIL_FROM in server/.env.`,
  };
}

export async function testEmailConnection() {
  const status = getEmailConfigStatus();
  if (!status.configured) {
    return {
      ok: false,
      status: status.status || 'not_configured',
      provider: status.provider,
      error:
        status.message ||
        'Email provider is not configured. Set BREVO_API_KEY (or RESEND_API_KEY) and EMAIL_FROM in server/.env.',
    };
  }
  if (status.provider === 'brevo') {
    try {
      const res = await fetch('https://api.brevo.com/v3/account', {
        headers: {
          'api-key': process.env.BREVO_API_KEY,
          accept: 'application/json',
        },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        return {
          ok: true,
          status: 'connected',
          provider: 'brevo',
          accountEmail: data?.email || null,
          companyName: data?.companyName || null,
          from: status.from,
        };
      }
      // Scoped transactional-only Brevo API keys return 403 on /v3/account;
      // verify against /v3/smtp/email with an empty payload (returns 400 if authorized, 401/403 if not).
      if (res.status === 403) {
        const probe = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: {
            'api-key': process.env.BREVO_API_KEY,
            'Content-Type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({}),
        });
        if (probe.status === 400) {
          return {
            ok: true,
            status: 'connected',
            provider: 'brevo',
            scope: 'transactional_smtp',
            from: status.from,
          };
        }
        const probeData = await probe.json().catch(() => ({}));
        return { ok: false, status: 'error', error: probeData?.message || `Brevo SMTP returned HTTP ${probe.status}` };
      }
      return { ok: false, status: 'error', error: data?.message || `Brevo returned HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, status: 'error', error: err.message };
    }
  }
  if (status.provider === 'resend') {
    try {
      const res = await fetch('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        return { ok: false, status: 'error', error: err?.message || `Resend returned HTTP ${res.status}` };
      }
      return { ok: true, status: 'connected', provider: 'resend', from: status.from };
    } catch (err) {
      return { ok: false, status: 'error', error: err.message };
    }
  }
  return { ok: false, status: 'not_configured', error: `Provider "${status.provider}" test is not enabled without SMTP client.` };
}

async function recordEmailLog({ recipient, subject, category, campaignName, templateKey, status, providerMessageId, errorMessage }) {
  try {
    await query(
      `INSERT INTO email_logs (
         recipient, subject, category, campaign_name, template_key,
         status, provider_message_id, error_message
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        Array.isArray(recipient) ? recipient.join(', ') : String(recipient || ''),
        String(subject || ''),
        category || 'transactional',
        campaignName || null,
        templateKey || null,
        status,
        providerMessageId || null,
        errorMessage || null,
      ]
    );
  } catch {
    // swallow — email logging must never break email delivery
  }
}

export async function sendEmail({
  to,
  subject,
  html,
  text,
  category = 'transactional',
  campaignName = null,
  templateKey = null,
}) {
  const status = getEmailConfigStatus();
  if (!status.configured) {
    const reason =
      status.message ||
      (status.provider === 'brevo'
        ? 'Email provider is not configured (set BREVO_API_KEY and EMAIL_FROM in server/.env)'
        : 'Email provider is not configured (set RESEND_API_KEY and EMAIL_FROM in server/.env)');
    await recordEmailLog({ recipient: to, subject, category, campaignName, templateKey, status: 'skipped', errorMessage: reason });
    return { sent: false, skipped: true, reason };
  }

  if (!to || !subject || (!html && !text)) {
    return { sent: false, skipped: false, error: 'Missing required email fields (to, subject, body)' };
  }

  try {
    const renderedHtml = html || renderBrandedEmailHtml({ subject, body: text });

    if (status.provider === 'brevo') {
      const sender = parseFromAddress(status.from);
      const recipients = (Array.isArray(to) ? to : [to]).map((addr) =>
        typeof addr === 'string' ? { email: addr.trim() } : addr
      );
      const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': process.env.BREVO_API_KEY,
          'Content-Type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          sender,
          to: recipients,
          subject,
          htmlContent: renderedHtml,
          ...(text ? { textContent: text } : {}),
          tags: [category],
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const errorMsg = data?.message || `Brevo returned HTTP ${response.status}`;
        await recordEmailLog({ recipient: to, subject, category, campaignName, templateKey, status: 'failed', errorMessage: errorMsg });
        return { sent: false, skipped: false, error: errorMsg };
      }
      await recordEmailLog({ recipient: to, subject, category, campaignName, templateKey, status: 'sent', providerMessageId: data.messageId || null });
      return { sent: true, id: data.messageId || null };
    }

    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: status.from,
        to: Array.isArray(to) ? to : [to],
        subject,
        html: renderedHtml,
        ...(text ? { text } : {}),
        tags: [{ name: 'category', value: category }],
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const errorMsg = data?.message || `Email provider returned HTTP ${response.status}`;
      await recordEmailLog({ recipient: to, subject, category, campaignName, templateKey, status: 'failed', errorMessage: errorMsg });
      return { sent: false, skipped: false, error: errorMsg };
    }

    await recordEmailLog({ recipient: to, subject, category, campaignName, templateKey, status: 'sent', providerMessageId: data.id || null });
    return { sent: true, id: data.id || null };
  } catch (err) {
    await recordEmailLog({ recipient: to, subject, category, campaignName, templateKey, status: 'failed', errorMessage: err.message });
    return { sent: false, skipped: false, error: err.message };
  }
}
