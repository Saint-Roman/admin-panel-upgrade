import { Router } from 'express';
import { query } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

const BANNER_COLUMNS = ['title', 'subtitle', 'link_url', 'image_url', 'sort_order', 'is_active'];

router.get('/', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM banners ORDER BY sort_order ASC');
    res.json({ banners: rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/', requireAuth, async (req, res) => {
  try {
    const cols = [];
    const vals = [];
    for (const col of BANNER_COLUMNS) {
      if (req.body[col] !== undefined) {
        cols.push(col);
        vals.push(req.body[col]);
      }
    }
    if (cols.length === 0) {
      return res.status(400).json({ error: 'No valid banner fields provided' });
    }
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows } = await query(
      `INSERT INTO banners (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
      vals
    );
    res.status(201).json({ banner: rows[0] });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.put('/:id', requireAuth, async (req, res) => {
  try {
    const setClauses = [];
    const vals = [];
    for (const col of BANNER_COLUMNS) {
      if (req.body[col] !== undefined) {
        vals.push(req.body[col]);
        setClauses.push(`${col} = $${vals.length}`);
      }
    }
    vals.push(new Date().toISOString());
    setClauses.push(`updated_at = $${vals.length}`);
    vals.push(req.params.id);

    const { rows } = await query(
      `UPDATE banners SET ${setClauses.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    if (!rows[0]) return res.status(400).json({ error: 'Banner not found' });
    res.json({ banner: rows[0] });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/:id', requireAuth, async (req, res) => {
  try {
    await query('DELETE FROM banners WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

export default router;
