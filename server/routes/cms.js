import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { logAudit } from '../lib/audit.js';

const router = Router();
router.use(requireAuth, requirePermission('cms.manage'));

function sanitizeText(str) {
  if (typeof str !== 'string') return str;
  return str.replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '').replace(/on\w+\s*=/gi, '');
}

const faqSchema = z.object({
  question: z.string().trim().min(1, 'Question is required').max(500),
  answer: z.string().trim().min(1, 'Answer is required').max(5000),
  category: z.string().trim().max(100).optional().default('General'),
  sort_order: z.coerce.number().int().min(0).max(9999).default(0),
  is_active: z.boolean().optional().default(true),
});

// --- Blog posts ---

// The admin form derives `slug` from the title client-side with no collision check, so two
// posts titled the same (or edited to the same title) would otherwise hit blog_posts_slug_key.
// Auto-dedupe by appending -2, -3, ... instead of surfacing a raw DB error.
async function uniqueSlug(baseSlug, excludeId) {
  let slug = baseSlug;
  let suffix = 2;
  for (;;) {
    let query = supabaseAdmin.from('blog_posts').select('id').eq('slug', slug);
    if (excludeId) query = query.neq('id', excludeId);
    const { data } = await query.maybeSingle();
    if (!data) return slug;
    slug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
}

router.get('/posts', requireAuth, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('blog_posts')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ posts: data });
});

router.post('/posts', async (req, res) => {
  const body = {
    ...req.body,
    title: sanitizeText(req.body.title),
    excerpt: sanitizeText(req.body.excerpt),
    content: sanitizeText(req.body.content),
  };
  if (body.slug) body.slug = await uniqueSlug(body.slug);
  if (body.status === 'published' && !body.published_at) body.published_at = new Date().toISOString();

  const { data, error } = await supabaseAdmin.from('blog_posts').insert(body).select().single();
  if (error) return res.status(400).json({ error: error.message });
  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: data.status === 'published' ? 'blog_post_published' : 'blog_post_created',
    entityType: 'blog_post',
    entityId: data.id,
    after: { title: data.title, status: data.status },
    ip: req.ip,
  });
  res.status(201).json({ post: data });
});

router.put('/posts/:id', async (req, res) => {
  const body = {
    ...req.body,
    ...(req.body.title !== undefined ? { title: sanitizeText(req.body.title) } : {}),
    ...(req.body.excerpt !== undefined ? { excerpt: sanitizeText(req.body.excerpt) } : {}),
    ...(req.body.content !== undefined ? { content: sanitizeText(req.body.content) } : {}),
    updated_at: new Date().toISOString(),
  };
  if (body.slug) body.slug = await uniqueSlug(body.slug, req.params.id);
  if (body.status === 'published' && !body.published_at) body.published_at = new Date().toISOString();

  const { data, error } = await supabaseAdmin
    .from('blog_posts')
    .update(body)
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  await logAudit({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action: data.status === 'published' ? 'blog_post_published' : 'blog_post_updated',
    entityType: 'blog_post',
    entityId: data.id,
    after: { title: data.title, status: data.status },
    ip: req.ip,
  });
  res.json({ post: data });
});

router.delete('/posts/:id', requireAuth, async (req, res) => {
  const { error } = await supabaseAdmin.from('blog_posts').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.status(204).send();
});

// --- FAQs ---

router.get('/faqs', requireAuth, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('faqs')
    .select('*')
    .order('sort_order', { ascending: true });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ faqs: data });
});

router.post('/faqs', validateBody(faqSchema), async (req, res) => {
  const { data, error } = await supabaseAdmin.from('faqs').insert(req.body).select().single();
  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json({ faq: data });
});

router.put('/faqs/:id', validateBody(faqSchema.partial()), async (req, res) => {
  if (req.body.question !== undefined && !req.body.question.trim()) {
    return res.status(400).json({ error: 'Question cannot be empty' });
  }
  if (req.body.answer !== undefined && !req.body.answer.trim()) {
    return res.status(400).json({ error: 'Answer cannot be empty' });
  }
  const { data, error } = await supabaseAdmin
    .from('faqs')
    .update({ ...req.body, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.json({ faq: data });
});

router.delete('/faqs/:id', requireAuth, async (req, res) => {
  const { error } = await supabaseAdmin.from('faqs').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.status(204).send();
});

export default router;
