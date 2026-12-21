import { Router } from 'express';
import { z } from 'zod';
import { query } from '../config/db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { logAudit } from '../lib/audit.js';

const router = Router();
router.use(requireAuth, requirePermission('cms.manage'));

const BLOG_POST_COLUMNS = [
  'title',
  'slug',
  'excerpt',
  'content',
  'featured_image_url',
  'status',
  'published_at',
  'author_name',
  'category',
  'seo_title',
  'seo_description',
  'scheduled_at',
];

const FAQ_COLUMNS = ['question', 'answer', 'category', 'sort_order', 'is_active'];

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
    const { rows } = excludeId
      ? await query('SELECT id FROM blog_posts WHERE slug = $1 AND id <> $2 LIMIT 1', [slug, excludeId])
      : await query('SELECT id FROM blog_posts WHERE slug = $1 LIMIT 1', [slug]);
    if (!rows[0]) return slug;
    slug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
}

router.get('/posts', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM blog_posts ORDER BY created_at DESC');
    res.json({ posts: rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/posts', async (req, res) => {
  try {
    const body = {
      ...req.body,
      title: sanitizeText(req.body.title),
      excerpt: sanitizeText(req.body.excerpt),
      content: sanitizeText(req.body.content),
    };
    if (body.slug) body.slug = await uniqueSlug(body.slug);
    if (body.status === 'published' && !body.published_at) body.published_at = new Date().toISOString();

    const cols = [];
    const vals = [];
    for (const col of BLOG_POST_COLUMNS) {
      if (body[col] !== undefined) {
        cols.push(col);
        vals.push(body[col]);
      }
    }
    if (cols.length === 0) {
      return res.status(400).json({ error: 'No valid blog post fields provided' });
    }
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows } = await query(
      `INSERT INTO blog_posts (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
      vals
    );
    const data = rows[0];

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
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/posts/:id', async (req, res) => {
  try {
    const body = {
      ...req.body,
      ...(req.body.title !== undefined ? { title: sanitizeText(req.body.title) } : {}),
      ...(req.body.excerpt !== undefined ? { excerpt: sanitizeText(req.body.excerpt) } : {}),
      ...(req.body.content !== undefined ? { content: sanitizeText(req.body.content) } : {}),
    };
    if (body.slug) body.slug = await uniqueSlug(body.slug, req.params.id);
    if (body.status === 'published' && !body.published_at) body.published_at = new Date().toISOString();

    const setClauses = [];
    const vals = [];
    for (const col of BLOG_POST_COLUMNS) {
      if (body[col] !== undefined) {
        vals.push(body[col]);
        setClauses.push(`${col} = $${vals.length}`);
      }
    }
    vals.push(new Date().toISOString());
    setClauses.push(`updated_at = $${vals.length}`);
    vals.push(req.params.id);

    const { rows } = await query(
      `UPDATE blog_posts SET ${setClauses.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    const data = rows[0];
    if (!data) return res.status(400).json({ error: 'Blog post not found' });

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
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/posts/:id', requireAuth, async (req, res) => {
  try {
    await query('DELETE FROM blog_posts WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// --- FAQs ---

router.get('/faqs', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM faqs ORDER BY sort_order ASC');
    res.json({ faqs: rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/faqs', validateBody(faqSchema), async (req, res) => {
  try {
    const cols = [];
    const vals = [];
    for (const col of FAQ_COLUMNS) {
      if (req.body[col] !== undefined) {
        cols.push(col);
        vals.push(req.body[col]);
      }
    }
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows } = await query(
      `INSERT INTO faqs (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
      vals
    );
    res.status(201).json({ faq: rows[0] });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/faqs/:id', validateBody(faqSchema.partial()), async (req, res) => {
  if (req.body.question !== undefined && !req.body.question.trim()) {
    return res.status(400).json({ error: 'Question cannot be empty' });
  }
  if (req.body.answer !== undefined && !req.body.answer.trim()) {
    return res.status(400).json({ error: 'Answer cannot be empty' });
  }
  try {
    const setClauses = [];
    const vals = [];
    for (const col of FAQ_COLUMNS) {
      if (req.body[col] !== undefined) {
        vals.push(req.body[col]);
        setClauses.push(`${col} = $${vals.length}`);
      }
    }
    vals.push(new Date().toISOString());
    setClauses.push(`updated_at = $${vals.length}`);
    vals.push(req.params.id);

    const { rows } = await query(
      `UPDATE faqs SET ${setClauses.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    if (!rows[0]) return res.status(400).json({ error: 'FAQ not found' });
    res.json({ faq: rows[0] });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/faqs/:id', requireAuth, async (req, res) => {
  try {
    await query('DELETE FROM faqs WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

export default router;
