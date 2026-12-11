// Shared Email Service (Person 3 -> All Modules)
// Supports Resend HTTP API out of the box and fails safely when unconfigured.

export function getEmailConfigStatus() {
  const provider = (process.env.EMAIL_PROVIDER || 'resend').toLowerCase();
  const from = process.env.EMAIL_FROM || '';
  if (provider === 'resend') {
    const configured = Boolean(process.env.RESEND_API_KEY && from);
    return { provider: 'resend', configured, from: from || null };
  }
  return { provider, configured: false, from: from || null };
}

export async function sendEmail({ to, subject, html, text, category = 'transactional' }) {
  const status = getEmailConfigStatus();
  if (!status.configured) {
    return {
      sent: false,
      skipped: true,
      reason: 'Email provider is not configured (set RESEND_API_KEY and EMAIL_FROM)',
    };
  }

  if (!to || !subject || (!html && !text)) {
    return { sent: false, skipped: false, error: 'Missing required email fields (to, subject, body)' };
  }

  try {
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
        ...(html ? { html } : {}),
        ...(text ? { text } : {}),
        tags: [{ name: 'category', value: category }],
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        sent: false,
        skipped: false,
        error: data?.message || `Email provider returned HTTP ${response.status}`,
      };
    }

    return { sent: true, id: data.id || null };
  } catch (err) {
    return { sent: false, skipped: false, error: err.message };
  }
}
