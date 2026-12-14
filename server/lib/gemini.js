// Thin wrapper around Google Gemini's generateContent REST API.
// Key + model come from server/.env (GEMINI_API_KEY, optional GEMINI_MODEL).
// The key is sent via `x-goog-api-key` header (never in URLs, browser responses, or logs).

const DEFAULT_MODEL = 'gemini-2.0-flash';

const healthState = {
  lastCheckedAt: null,
  lastSuccessAt: null,
  lastError: null,
  available: false,
};

export function getModel() {
  return process.env.GEMINI_MODEL || DEFAULT_MODEL;
}

export function isConfigured() {
  return Boolean(process.env.GEMINI_API_KEY);
}

export function getHealthState() {
  return {
    configured: isConfigured(),
    provider: 'gemini',
    model: getModel(),
    available: isConfigured() ? healthState.available : false,
    last_checked_at: healthState.lastCheckedAt,
    last_success_at: healthState.lastSuccessAt,
    last_error: isConfigured() ? healthState.lastError : 'GEMINI_API_KEY is not configured on the server.',
    features: {
      product_description: true,
      seo_metadata: true,
      require_human_approval: true,
    },
  };
}

export async function generateText(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set in server/.env');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(getModel())}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.7 },
    }),
  });

  const json = await res.json().catch(() => ({}));
  healthState.lastCheckedAt = new Date().toISOString();

  if (!res.ok) {
    const msg = json?.error?.message || `Gemini request failed (${res.status})`;
    healthState.available = false;
    healthState.lastError = msg;
    throw new Error(msg);
  }

  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    healthState.available = false;
    healthState.lastError = 'Gemini returned no usable text';
    throw new Error('Gemini returned no usable text');
  }

  healthState.available = true;
  healthState.lastSuccessAt = healthState.lastCheckedAt;
  healthState.lastError = null;
  return text.trim();
}

export async function testConnection() {
  if (!isConfigured()) {
    healthState.lastCheckedAt = new Date().toISOString();
    healthState.available = false;
    healthState.lastError = 'GEMINI_API_KEY is not set in server/.env';
    return { ok: false, error: healthState.lastError, status: getHealthState() };
  }

  try {
    await generateText('Reply with OK.');
    return { ok: true, status: getHealthState() };
  } catch (err) {
    return { ok: false, error: err.message, status: getHealthState() };
  }
}
