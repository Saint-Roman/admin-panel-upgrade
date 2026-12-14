import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { generateText, getHealthState, isConfigured, testConnection } from '../lib/gemini.js';

const router = Router();

const descriptionSchema = z.object({
  name: z.string().trim().min(1, 'Product name is required').max(180),
  brand: z.string().trim().max(100).optional(),
  category: z.string().trim().max(100).optional(),
  keywords: z.string().trim().max(300).optional(),
  tone: z.string().trim().max(100).optional(),
});

const seoSchema = z.object({
  name: z.string().trim().min(1, 'Product name is required').max(180),
  category: z.string().trim().max(100).optional(),
});

router.use(requireAuth, requirePermission('ai.use'));

router.get('/status', (req, res) => {
  res.json(getHealthState());
});

router.post('/test', async (req, res) => {
  const result = await testConnection();
  if (!result.ok) {
    return res.status(isConfigured() ? 502 : 503).json({
      ok: false,
      error: result.error,
      status: result.status,
    });
  }
  res.json(result);
});

router.post('/generate-description', validateBody(descriptionSchema), async (req, res) => {
  if (!isConfigured()) {
    return res.status(503).json({ error: 'AI service is not configured on the server.', code: 'AI_UNCONFIGURED' });
  }

  const { name, brand, category, keywords, tone } = req.body;
  const prompt = `You are an expert e-commerce copywriter for a luxury fashion & lifestyle store.
Write a compelling product description for the following product.

Product name: ${name}
${brand ? `Brand: ${brand}` : ''}
${category ? `Category: ${category}` : ''}
${keywords ? `Keywords to weave in: ${keywords}` : ''}
Tone: ${tone || 'premium and engaging'}

Requirements:
- Two short paragraphs, roughly 60-90 words total.
- Sell the benefit and the style, not just a list of features.
- Plain sentences only — no markdown, no headings, no bullet points.`;

  try {
    const description = await generateText(prompt);
    res.json({ description, requires_human_review: true });
  } catch (err) {
    res.status(502).json({ error: err.message, code: 'EXTERNAL_API_ERROR' });
  }
});

router.post('/generate-seo', validateBody(seoSchema), async (req, res) => {
  if (!isConfigured()) {
    return res.status(503).json({ error: 'AI service is not configured on the server.', code: 'AI_UNCONFIGURED' });
  }

  const { name, category } = req.body;
  const prompt = `Generate SEO metadata for an e-commerce fashion product.
Product: ${name}${category ? ` (category: ${category})` : ''}.
Respond with exactly two lines in this format and nothing else:
TITLE: <SEO title, under 60 characters>
META: <meta description, under 155 characters>`;

  try {
    const text = await generateText(prompt);
    const title = (text.match(/TITLE:\s*(.+)/i)?.[1] || '').trim();
    const meta = (text.match(/META:\s*(.+)/i)?.[1] || '').trim();
    res.json({ title, meta_description: meta, raw: text, requires_human_review: true });
  } catch (err) {
    res.status(502).json({ error: err.message, code: 'EXTERNAL_API_ERROR' });
  }
});

export default router;
