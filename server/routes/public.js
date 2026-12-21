import { Router } from 'express';
import { query } from '../config/db.js';
import { validateCoupon } from '../lib/coupons.js';
import { createTicket } from '../lib/supportTickets.js';
import { requireCustomer } from './customer.js';
import { computeAvailableStock } from '../lib/stockStatus.js';
import { recordRecentlyViewed, getPublicRecentlyViewed } from './recentlyViewed.js';
import { getGuestWishlist, addGuestWishlist, removeGuestWishlist } from './wishlist.js';

const router = Router();

// Unauthenticated — served to the public storefront (html/), unlike every other route in this
// server which requires an admin JWT. Only exposes fields safe for a shopper to see, and only
// active/published rows (no drafts, no cost price, no internal fields like HSN/barcode).

const SORT_OPTIONS = {
  price_asc: { column: 'base_price', ascending: true },
  price_desc: { column: 'base_price', ascending: false },
  newest: { column: 'created_at', ascending: false },
};

// Sorts that rank by an aggregate of the embedded product_reviews rows rather than
// by a column on products. PostgREST can't ORDER BY an embedded aggregate in the
// same request, so these are applied after ratingSummary() has collapsed the
// reviews — which means the page slice has to be taken here too, not via .range().
// Ties fall back to the other rating measure so the order is stable.
const AGGREGATE_SORTS = {
  rating_desc: (a, b) =>
    (b.rating_avg == null ? -1 : b.rating_avg) - (a.rating_avg == null ? -1 : a.rating_avg) ||
    b.rating_count - a.rating_count,
  reviews_desc: (a, b) =>
    b.rating_count - a.rating_count ||
    (b.rating_avg == null ? -1 : b.rating_avg) - (a.rating_avg == null ? -1 : a.rating_avg),
};

// Ceiling on the rows an aggregate sort pulls back before slicing. Well above the
// current catalogue; past it the ranking only covers the newest ROW_CEILING products,
// which is the point to move these aggregates into the database instead.
const AGGREGATE_SORT_CEILING = 500;

// Collapses an embedded product_reviews array into the aggregate a product card/detail page
// actually needs — published reviews only, rounded to 1 decimal (e.g. "4.3 (12)" Zivame-style,
// instead of the old static 5-star icon block).
function ratingSummary(reviews) {
  const published = (reviews || []).filter((r) => r.is_published);
  if (published.length === 0) return { rating_avg: null, rating_count: 0 };
  const sum = published.reduce((total, r) => total + r.rating, 0);
  return { rating_avg: Math.round((sum / published.length) * 10) / 10, rating_count: published.length };
}

// GET /api/public/products — supports combinable filters (Myntra/Flipkart-style facets):
//   ?category=<slug>            single category
//   ?tag=summer,new-arrival     comma-separated, OR-matched against products.tags
//   ?color=Black,Blue           comma-separated, OR-matched against variant color
//   ?size=M,L                   comma-separated, OR-matched against variant size
//   ?price_min=&price_max=      on base_price
//   ?sort=price_asc|price_desc|newest|rating_desc|reviews_desc
//   ?q=black+bra                free-text search over name / description / brand / sku
//   ?limit=&offset=             pagination (limit capped at 48)
// All provided filters are combined with AND; multiple values within one filter are OR'd.
router.get('/products', async (req, res) => {
  const { category, tag, color, size, price_min, price_max, sort, limit, offset, q } = req.query;

  const conditions = [`p.status = 'active'`];
  const params = [];

  // Optional ?category=<slug> — resolve the slug to an id first.
  if (category) {
    let categoryRow;
    try {
      const { rows } = await query('SELECT id FROM categories WHERE slug = $1 LIMIT 1', [category]);
      categoryRow = rows[0] || null;
    } catch (categoryError) {
      return res.status(500).json({ error: categoryError.message });
    }
    if (!categoryRow) return res.json({ products: [], total: 0 }); // unknown slug — no matches, not an error

    params.push(categoryRow.id);
    conditions.push(`p.category_id = $${params.length}`);
  }

  // ?tag=summer or ?tag=summer,new-arrival — matches products whose tags array
  // overlaps any of the given tags.
  if (tag) {
    const tags = String(tag).split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    if (tags.length) {
      params.push(tags);
      conditions.push(`p.tags && $${params.length}::text[]`);
    }
  }

  // Build variant filter clauses (applied to both EXISTS and the embedded product_variants array).
  const variantFilterClauses = [];

  if (color) {
    const colors = String(color).split(',').map((c) => c.trim().replace(/,/g, '')).filter(Boolean);
    if (colors.length) {
      params.push(colors);
      variantFilterClauses.push(`pv.color ILIKE ANY($${params.length}::text[])`);
    }
  }

  if (size) {
    // Substring match (ILIKE %value%, not an exact match like color's): a handful of variant
    // rows store size as a space-joined pair ("90 95") — /facets splits those into separate
    // "90"/"95" checkboxes, so selecting either one still has to match that same row here.
    const sizes = String(size).split(',').map((s) => s.trim().replace(/[,*]/g, '')).filter(Boolean);
    if (sizes.length) {
      params.push(sizes.map((s) => `%${s}%`));
      variantFilterClauses.push(`pv.size ILIKE ANY($${params.length}::text[])`);
    }
  }

  if (variantFilterClauses.length) {
    conditions.push(
      `EXISTS (SELECT 1 FROM product_variants pv WHERE pv.product_id = p.id AND ${variantFilterClauses.join(' AND ')})`
    );
  }

  if (price_min) {
    params.push(Number(price_min));
    conditions.push(`p.base_price >= $${params.length}`);
  }
  if (price_max) {
    params.push(Number(price_max));
    conditions.push(`p.base_price <= $${params.length}`);
  }

  if (q) {
    const term = String(q).trim().replace(/[,().*%]/g, ' ').replace(/\s+/g, ' ').trim();
    if (term) {
      params.push(`%${term}%`);
      const idx = params.length;
      conditions.push(
        `(p.name ILIKE $${idx} OR p.brand ILIKE $${idx} OR p.sku ILIKE $${idx} OR p.description ILIKE $${idx})`
      );
    }
  }

  const pageLimit = Math.min(Number(limit) || 12, 48);
  const pageOffset = Math.max(Number(offset) || 0, 0);
  const aggregateSort = AGGREGATE_SORTS[sort];

  const whereSql = `WHERE ${conditions.join(' AND ')}`;
  const variantSubqueryAnd = variantFilterClauses.length ? `AND ${variantFilterClauses.join(' AND ')}` : '';

  let orderBySql;
  let sqlLimit;
  let sqlOffset;
  if (aggregateSort) {
    orderBySql = 'p.created_at DESC';
    sqlLimit = AGGREGATE_SORT_CEILING;
    sqlOffset = 0;
  } else {
    const sortOpt = SORT_OPTIONS[sort] || SORT_OPTIONS.newest;
    orderBySql = `p.${sortOpt.column} ${sortOpt.ascending ? 'ASC' : 'DESC'}`;
    sqlLimit = pageLimit;
    sqlOffset = pageOffset;
  }

  const dataParams = [...params, sqlLimit, sqlOffset];
  const limitParamIdx = params.length + 1;
  const offsetParamIdx = params.length + 2;

  let data;
  let count;
  try {
    const [dataRes, countRes] = await Promise.all([
      query(
        `SELECT p.id, p.name, p.slug, p.description, p.image_url, p.base_price, p.compare_at_price, p.tags,
                CASE WHEN c.id IS NOT NULL THEN json_build_object('id', c.id, 'name', c.name, 'slug', c.slug) ELSE NULL END AS category,
                COALESCE((
                  SELECT json_agg(json_build_object('rating', pr.rating, 'is_published', pr.is_published))
                  FROM product_reviews pr
                  WHERE pr.product_id = p.id
                ), '[]'::json) AS product_reviews,
                COALESCE((
                  SELECT json_agg(json_build_object(
                    'id', pv.id,
                    'size', pv.size,
                    'color', pv.color,
                    'price', pv.price,
                    'stock_quantity', pv.stock_quantity,
                    'reserved_quantity', pv.reserved_quantity,
                    'damaged_quantity', pv.damaged_quantity,
                    'quarantined_quantity', pv.quarantined_quantity
                  ))
                  FROM product_variants pv
                  WHERE pv.product_id = p.id ${variantSubqueryAnd}
                ), '[]'::json) AS product_variants
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
         ${whereSql}
         ORDER BY ${orderBySql}
         LIMIT $${limitParamIdx} OFFSET $${offsetParamIdx}`,
        dataParams
      ),
      query(`SELECT COUNT(*)::int AS total FROM products p ${whereSql}`, params),
    ]);
    data = dataRes.rows;
    count = countRes.rows[0]?.total;
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  let products = data.map((p) => ({
    ...p,
    product_variants: (p.product_variants || []).map((v) => ({
      id: v.id,
      size: v.size,
      color: v.color,
      price: v.price,
      stock_quantity: computeAvailableStock(v),
    })),
    ...ratingSummary(p.product_reviews),
    product_reviews: undefined,
  }));

  if (aggregateSort) {
    products = products.sort(aggregateSort).slice(pageOffset, pageOffset + pageLimit);
  }

  res.json({ products, total: count ?? data.length, limit: pageLimit, offset: pageOffset });
});

// GET /api/public/facets — real filter-sidebar data (categories/tags/colors/sizes with live
// counts + the active price range), computed from products that are actually active right now.
// Replaces the old hardcoded "Women's Fashion (520)" template checkboxes.
//
// Optional ?category=<slug>&tag=<tag> scope the sidebar to the current selection, so a
// Men's Fashion page doesn't list Women's-only colors just because they exist elsewhere
// in the catalog.
//
// Every group always lists EVERY value in the catalogue, whatever is selected. The
// sidebar is how a shopper changes their mind, so dropping options because the current
// selection excludes them removes the controls at exactly the moment they are needed —
// pick Winter and the other collections vanish, pick a category and half the colours go
// with it, and a combination matching nothing leaves a sidebar with nothing in it.
//
// What the selection changes is the COUNT beside each value, not whether it is listed.
// Counts follow the standard faceted-search rule — every filter applied except the
// group's own — so they answer "how many would I get if I picked this instead", and a
// value that would return nothing shows (0) rather than disappearing:
//
//   Categories  <- counted with tag applied, category not
//   Collection  <- counted with category applied, tag not
//   Color/Size  <- counted with both applied
//   price_range <- the whole catalogue, so the bands don't move underfoot while filtering
router.get('/facets', async (req, res) => {
  const { category, tag } = req.query;

  let categoryId = null;
  let unknownCategory = false;
  if (category) {
    try {
      const { rows } = await query('SELECT id FROM categories WHERE slug = $1 LIMIT 1', [category]);
      if (rows[0]) {
        categoryId = rows[0].id;
      } else {
        // An unknown slug matches no products, but the sidebar still has to list
        // everything — it is the only way back from a bad link.
        unknownCategory = true;
      }
    } catch (categoryError) {
      return res.status(500).json({ error: categoryError.message });
    }
  }

  const tags = String(tag || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);

  // The four scopes collapse to the same query whenever the filters they differ on
  // aren't set, so the PROMISE is memoised, not the result: identical scopes then share
  // one round trip even when all four are started at once.
  const fetched = new Map();
  function productsWith(withCategory, withTag) {
    if (withCategory && unknownCategory) return Promise.resolve([]);

    const useCategory = withCategory && categoryId !== null;
    const useTag = withTag && tags.length > 0;
    const key = `${useCategory}|${useTag}`;
    if (fetched.has(key)) return fetched.get(key);

    const conditions = [`p.status = 'active'`];
    const params = [];
    if (useCategory) {
      params.push(categoryId);
      conditions.push(`p.category_id = $${params.length}`);
    }
    if (useTag) {
      params.push(tags);
      conditions.push(`p.tags && $${params.length}::text[]`);
    }

    const promise = query(
      `SELECT p.base_price, p.tags, p.category_id,
              CASE WHEN c.id IS NOT NULL THEN json_build_object('name', c.name, 'slug', c.slug) ELSE NULL END AS category,
              COALESCE((
                SELECT json_agg(json_build_object('color', pv.color, 'size', pv.size))
                FROM product_variants pv
                WHERE pv.product_id = p.id
              ), '[]'::json) AS product_variants
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE ${conditions.join(' AND ')}`,
      params
    ).then((result) => result.rows);

    fetched.set(key, promise);
    return promise;
  }

  // Started together, not one after another. These are independent reads, and awaiting
  // them in sequence made the sidebar wait for up to four round trips before it could
  // render anything — the single slowest thing about the page.
  let allProducts, productsForCategories, productsForTags, productsForFacets;
  try {
    [allProducts, productsForCategories, productsForTags, productsForFacets] = await Promise.all([
      productsWith(false, false),   // the full option list
      productsWith(false, true),
      productsWith(true, false),
      productsWith(true, true),
    ]);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  const categoryCounts = new Map();
  const tagCounts = new Map();
  const colorCounts = new Map();
  const sizeCounts = new Map();
  let minPrice = null;
  let maxPrice = null;

  // Variant colors/sizes are free-text, so "Black", "black" and "Black " (case/whitespace
  // variants of the same value) would otherwise show up as separate checkboxes with split
  // counts. Group by a normalized key, and render a consistent label rather than whichever
  // spelling happened to be seen first — that produced sidebars reading "Black, grey,
  // White, blue, peach", capitalised or not according to how each row was typed.
  // splitWhitespace handles the few variant rows whose size is stored as a space-joined pair
  // ("90 95") — each token becomes its own checkbox instead of one unreadable combined one.
  // registerOnly adds the value at count 0 if it isn't known yet, without counting it —
  // used by the seeding pass that lists the catalogue's full set of values.
  function addFacetValue(counts, raw, splitWhitespace, registerOnly) {
    if (!raw) return;
    const cleaned = String(raw).trim().replace(/\s+/g, ' ');
    if (!cleaned) return;
    const tokens = splitWhitespace ? cleaned.split(' ') : [cleaned];
    for (const token of tokens) {
      const key = token.toLowerCase();
      // Title-case the display label, but leave two kinds of value alone: anything
      // containing a digit ("32", "90-95") and short all-caps codes ("XL", "S"), which
      // title-casing would mangle into "Xl".
      const hasDigit = /\d/.test(token);
      const isShortCode = token.length <= 3 && token === token.toUpperCase();
      const label = hasDigit || isShortCode
        ? token
        : token.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
      const entry = counts.get(key) || { label, count: 0 };
      if (!registerOnly) entry.count += 1;
      counts.set(key, entry);
    }
  }

  // Seed every group from the whole catalogue at count 0, so each one lists all of its
  // values no matter what is selected, then add the real counts from the scoped sets on
  // top. A value nobody can reach right now stays listed and reads (0).
  for (const p of allProducts) {
    if (p.category && !categoryCounts.has(p.category.slug)) {
      categoryCounts.set(p.category.slug, { name: p.category.name, count: 0 });
    }
    for (const t of p.tags || []) {
      if (!tagCounts.has(t)) tagCounts.set(t, 0);
    }
    for (const v of p.product_variants || []) {
      addFacetValue(colorCounts, v.color, false, true);
      addFacetValue(sizeCounts, v.size, true, true);
    }
    // Price bands come from the full catalogue so they stay put as filters change,
    // rather than resegmenting under the shopper on every click.
    const price = Number(p.base_price);
    if (!Number.isNaN(price)) {
      minPrice = minPrice === null ? price : Math.min(minPrice, price);
      maxPrice = maxPrice === null ? price : Math.max(maxPrice, price);
    }
  }

  for (const p of productsForCategories) {
    if (p.category) {
      const entry = categoryCounts.get(p.category.slug) || { name: p.category.name, count: 0 };
      entry.count += 1;
      categoryCounts.set(p.category.slug, entry);
    }
  }

  for (const p of productsForTags) {
    for (const t of p.tags || []) {
      tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    }
  }

  for (const p of productsForFacets) {
    for (const v of p.product_variants || []) {
      addFacetValue(colorCounts, v.color, false);
      addFacetValue(sizeCounts, v.size, true);
    }
  }

  res.json({
    categories: Array.from(categoryCounts.entries())
      .map(([slug, v]) => ({ slug, name: v.name, count: v.count }))
      .sort((a, b) => b.count - a.count),
    tags: Array.from(tagCounts.entries())
      .map(([t, count]) => ({ tag: t, count }))
      .sort((a, b) => b.count - a.count),
    colors: Array.from(colorCounts.values())
      .map(({ label, count }) => ({ value: label, count }))
      .sort((a, b) => b.count - a.count),
    sizes: Array.from(sizeCounts.values())
      .map(({ label, count }) => ({ value: label, count }))
      .sort((a, b) => b.count - a.count),
    // Whole-catalogue range: see the seeding pass above.
    price_range: { min: minPrice ?? 0, max: maxPrice ?? 0 },
  });
});

router.get('/products/:slug', async (req, res) => {
  let data;
  try {
    const { rows } = await query(
      `SELECT p.id, p.name, p.slug, p.description, p.short_description, p.image_url,
              p.base_price, p.compare_at_price, p.brand, p.sku, p.gst_percent,
              p.specifications, p.fabric_composition, p.care_instructions, p.fit_notes,
              p.country_of_origin, p.seo_title, p.seo_description,
              CASE WHEN c.id IS NOT NULL THEN json_build_object('id', c.id, 'name', c.name, 'slug', c.slug) ELSE NULL END AS category,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', pv.id,
                  'size', pv.size,
                  'color', pv.color,
                  'cup_size', pv.cup_size,
                  'price', pv.price,
                  'compare_at_price', pv.compare_at_price,
                  'stock_quantity', pv.stock_quantity,
                  'reserved_quantity', pv.reserved_quantity,
                  'damaged_quantity', pv.damaged_quantity,
                  'quarantined_quantity', pv.quarantined_quantity
                ))
                FROM product_variants pv
                WHERE pv.product_id = p.id
              ), '[]'::json) AS product_variants,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'url', pi.url,
                  'alt_text', pi.alt_text,
                  'position', pi.position,
                  'color', pi.color,
                  'sort_order', pi.sort_order
                ))
                FROM product_images pi
                WHERE pi.product_id = p.id
              ), '[]'::json) AS product_images,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', pr.id,
                  'author_name', pr.author_name,
                  'rating', pr.rating,
                  'title', pr.title,
                  'body', pr.body,
                  'is_published', pr.is_published,
                  'created_at', pr.created_at
                ))
                FROM product_reviews pr
                WHERE pr.product_id = p.id
              ), '[]'::json) AS product_reviews
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.slug = $1 AND p.status = 'active'
       LIMIT 1`,
      [req.params.slug]
    );
    data = rows[0] || null;
  } catch {
    return res.status(404).json({ error: 'Product not found' });
  }

  if (!data) return res.status(404).json({ error: 'Product not found' });

  const safeVariants = (data.product_variants || []).map((v) => ({
    id: v.id,
    size: v.size,
    color: v.color,
    cup_size: v.cup_size,
    price: v.price,
    compare_at_price: v.compare_at_price,
    stock_quantity: computeAvailableStock(v),
  }));

  const product = {
    ...data,
    product_variants: safeVariants,
    ...ratingSummary(data.product_reviews),
    product_reviews: (data.product_reviews || [])
      .filter((r) => r.is_published)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .map(({ is_published, ...r }) => r),
  };

  res.json({ product });
});

router.get('/categories', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id, name, slug, description, image_url, parent_id, sort_order, seo_title, seo_description
       FROM categories
       WHERE is_active = true
       ORDER BY sort_order ASC`
    );
    res.json({ categories: rows });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// Member 2 storefront engagement endpoints (Recently Viewed & Guest Wishlist)
router.post('/recently-viewed', recordRecentlyViewed);
router.get('/recently-viewed', getPublicRecentlyViewed);
router.get('/wishlist', getGuestWishlist);
router.post('/wishlist', addGuestWishlist);
router.delete('/wishlist/:productId', removeGuestWishlist);

// GET /api/public/blog-posts — published posts only, list view (no `content`, kept for the
// single-post page below). Supports ?limit= (default 12, max 48) and ?offset= pagination.
router.get('/blog-posts', async (req, res) => {
  const { limit, offset } = req.query;
  const pageLimit = Math.min(Number(limit) || 12, 48);
  const pageOffset = Math.max(Number(offset) || 0, 0);

  try {
    const [dataRes, countRes] = await Promise.all([
      query(
        `SELECT id, title, slug, excerpt, featured_image_url, published_at, created_at
         FROM blog_posts
         WHERE status = 'published'
         ORDER BY published_at DESC
         LIMIT $1 OFFSET $2`,
        [pageLimit, pageOffset]
      ),
      query(`SELECT COUNT(*)::int AS total FROM blog_posts WHERE status = 'published'`),
    ]);
    const data = dataRes.rows;
    const count = countRes.rows[0]?.total;
    res.json({ posts: data, total: count ?? data.length });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.get('/blog-posts/:slug', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT * FROM blog_posts WHERE slug = $1 AND status = 'published' LIMIT 1`,
      [req.params.slug]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Post not found' });
    res.json({ post: rows[0] });
  } catch {
    return res.status(404).json({ error: 'Post not found' });
  }
});

router.get('/faqs', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id, question, answer FROM faqs WHERE is_active = true ORDER BY sort_order ASC`
    );
    res.json({ faqs: rows });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// Public tags list — kept for backward compatibility, now derived from real product tags
// instead of a `tags` table that was never created.
router.get('/tags', async (req, res) => {
  let products;
  try {
    const { rows } = await query(`SELECT tags FROM products WHERE status = 'active'`);
    products = rows;
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  const counts = new Map();
  for (const p of products) {
    for (const t of p.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
  }

  const tags = Array.from(counts.entries())
    .map(([slug, count]) => ({ slug, name: slug.replace(/-/g, ' '), count }))
    .sort((a, b) => b.count - a.count);

  res.json({ tags });
});

router.get('/site-content', async (req, res) => {
  const [settingsRes, bannersRes] = await Promise.all([
    query(
      `SELECT site_title, announcement_text, footer_copyright_text, maintenance_mode,
              testimonial_bg_image_url, support_email, support_phone, business_address,
              business_hours, instagram_url, facebook_url, pinterest_url, twitter_url,
              delivery_estimate_min_days, delivery_estimate_max_days
       FROM settings
       LIMIT 1`
    ),
    query(
      `SELECT id, title, subtitle, link_url, image_url, badge_text, placement
       FROM banners
       WHERE is_active = true
       ORDER BY sort_order ASC`
    ),
  ]);

  res.json({ settings: settingsRes.rows[0] || {}, banners: bannersRes.rows || [] });
});

// GET /api/public/settings — the subset of the settings singleton safe to hand to the storefront.
// Only field actually consumed today is testimonial_bg_image_url (homepage-dynamic-sections.js /
// testimonials-page-dynamic.js), but this mirrors /site-content's column list so both stay in sync.
router.get('/settings', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT site_title, announcement_text, footer_copyright_text, maintenance_mode,
              testimonial_bg_image_url, support_email, support_phone, business_address,
              business_hours, instagram_url, facebook_url, pinterest_url, twitter_url,
              delivery_estimate_min_days, delivery_estimate_max_days
       FROM settings
       LIMIT 1`
    );
    res.json({ settings: rows[0] || {} });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// GET /api/public/testimonials — active testimonials only, in admin-controlled sort_order.
// Backs both the homepage "Voices of our happy customers" slider and the standalone
// testimonials.html grid.
router.get('/testimonials', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id, quote, author_name, author_role, author_image_url, rating
       FROM testimonials
       WHERE is_active = true
       ORDER BY sort_order ASC`
    );
    res.json({ testimonials: rows || [] });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// New endpoint: homepage offer banners only
router.get('/banners', async (req, res) => {
  const placement = req.query.placement || null;

  try {
    const { rows } = placement
      ? await query(
          `SELECT id, title, subtitle, link_url, image_url, badge_text, placement
           FROM banners
           WHERE is_active = true AND placement = $1
           ORDER BY sort_order ASC`,
          [placement]
        )
      : await query(
          `SELECT id, title, subtitle, link_url, image_url, badge_text, placement
           FROM banners
           WHERE is_active = true
           ORDER BY sort_order ASC`
        );
    res.json({ banners: rows || [] });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// Customer-submitted reviews publish immediately (is_published: true, ignoring anything the
// client sends for that field) — they count toward the rating/review count right away and show
// up on the storefront in real time. The admin retains full control after the fact: every review
// (customer- or admin-submitted) still shows in the product's Reviews panel, where an admin can
// edit, disable, or delete it at any time.
router.post('/products/:slug/reviews', async (req, res) => {
  const { author_name, rating, title, body, email } = req.body;

  const ratingNum = Number(rating);
  if (!author_name || !Number.isInteger(ratingNum) || ratingNum < 1 || ratingNum > 5) {
    return res.status(400).json({ error: 'author_name and a rating between 1 and 5 are required' });
  }

  let product;
  try {
    const { rows } = await query(
      `SELECT id FROM products WHERE slug = $1 AND status = 'active' LIMIT 1`,
      [req.params.slug]
    );
    product = rows[0] || null;
  } catch (productError) {
    return res.status(500).json({ error: productError.message });
  }

  if (!product) return res.status(404).json({ error: 'Product not found' });

  let customerId = null;
  if (email) {
    const { rows: custRows } = await query(
      'SELECT id FROM customers WHERE email = $1 LIMIT 1',
      [email]
    );
    customerId = custRows[0] ? custRows[0].id : null;
  }

  try {
    await query(
      `INSERT INTO product_reviews (product_id, customer_id, author_name, rating, title, body, is_published)
       VALUES ($1, $2, $3, $4, $5, $6, true)`,
      [product.id, customerId, author_name, ratingNum, title || null, body || null]
    );
  } catch (insertError) {
    return res.status(400).json({ error: insertError.message });
  }

  res.status(201).json({ message: 'Review published' });
});

router.post('/support-tickets', async (req, res) => {
  const { name, email, phone, subject, message } = req.body;

  if (!name || !message) {
    return res.status(400).json({ error: 'Name and message are required' });
  }

  let customerId = null;
  if (email) {
    const { rows: custRows } = await query(
      'SELECT id FROM customers WHERE email = $1 LIMIT 1',
      [email]
    );
    customerId = custRows[0] ? custRows[0].id : null;
  }

  try {
    const ticket = await createTicket({
      customer_id: customerId,
      customer_name: name,
      customer_email: email || null,
      customer_phone: phone || null,
      subject: subject || 'Contact form submission',
      message,
    });
    res.status(201).json({ ticket: { id: ticket.id, ticket_number: ticket.ticket_number } });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/coupons/validate', async (req, res) => {
  const { code, subtotal } = req.body;
  const result = await validateCoupon(code, Number(subtotal) || 0);
  res.json(result);
});

// POST /api/public/newsletter — the footer "Join the Saint Roman Club" form.
//
// Always answers 200 with the same body for any syntactically valid address, whether it was
// new, already on the list, or previously unsubscribed. Returning "you're already subscribed"
// would turn this open endpoint into an address checker: anyone could enumerate who has
// signed up. The admin list shows the real state; the visitor just gets confirmation.
router.post('/newsletter', async (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const source = String(req.body?.source ?? '').trim().slice(0, 120) || null;

  // Deliberately permissive: something@something.tld with no spaces. Tight regexes reject
  // real addresses (plus-tags, long TLDs, unicode domains) more often than they catch typos,
  // and the only real proof an address works is a delivered email.
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const now = new Date().toISOString();

  // Upsert on the case-insensitive unique index: a resubscribe flips is_subscribed back on
  // and clears unsubscribed_at rather than inserting a second row for the same person.
  try {
    await query(
      `INSERT INTO newsletter_subscribers (email, source, is_subscribed, unsubscribed_at, updated_at)
       VALUES ($1, $2, true, NULL, $3)
       ON CONFLICT (email) DO UPDATE
         SET source = EXCLUDED.source,
             is_subscribed = true,
             unsubscribed_at = NULL,
             updated_at = EXCLUDED.updated_at`,
      [email, source, now]
    );
  } catch (error) {
    console.error('newsletter signup failed:', error.message);
    return res.status(500).json({ error: 'We could not save your email just now. Please try again.' });
  }

  res.status(201).json({ message: 'Subscribed' });
});

function generateOrderNumber() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
  return `SR-${stamp}-${rand}`;
}

// Public shipping-rate + GST preview for checkout summary (read-only, server-authoritative).
router.post('/checkout/quote', async (req, res) => {
  try {
    const { items, coupon_code } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.json({ subtotal: 0, discount_amount: 0, shipping_fee: 0, tax_amount: 0, total: 0 });
    }
    const { calculateCheckoutPricing } = await import('../lib/razorpay.js');
    const pricing = await calculateCheckoutPricing(items, coupon_code || null);
    res.json({
      subtotal: pricing.subtotal,
      discount_amount: pricing.discountAmount,
      shipping_fee: pricing.shippingFee,
      tax_amount: pricing.taxAmount,
      total: pricing.total,
      coupon_code: pricing.appliedCoupon?.code || null,
    });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

// Real COD checkout — requires a logged-in customer (requireCustomer).
// Recalculates variant prices, coupon discount, shipping_rates, and item GST server-side — never
// trusts client totals. Fixes the couponResult.coupon.* bug and increments coupon usage atomically.
router.post('/orders', requireCustomer, async (req, res) => {
  const { customer_name, customer_email, customer_phone, shipping_address, notes, items, coupon_code } = req.body;

  if (!customer_name || !customer_phone || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Name, phone, and at least one cart item are required' });
  }

  let pricing;
  const {
    calculateCheckoutPricing,
    incrementCouponUsageAtomic,
    generateConfirmationToken,
  } = await import('../lib/razorpay.js');

  try {
    pricing = await calculateCheckoutPricing(items, coupon_code || null);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }

  const customerId = req.customer.id;
  const orderNumber = generateOrderNumber();
  const confirmationToken = generateConfirmationToken(orderNumber);

  // --- Create the order ---
  let order;
  try {
    const { rows } = await query(
      `INSERT INTO orders (
         order_number, customer_id, customer_name, customer_email, customer_phone,
         shipping_address, notes, subtotal, shipping_fee, tax_amount, discount_amount,
         coupon_code, total, status, payment_method, payment_status, confirmation_token
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, 'pending', 'cod', 'unpaid', $14)
       RETURNING id, order_number, subtotal, shipping_fee, tax_amount, discount_amount, total`,
      [
        orderNumber,
        customerId,
        customer_name,
        customer_email || null,
        customer_phone,
        shipping_address != null ? JSON.stringify(shipping_address) : null,
        notes || null,
        pricing.subtotal,
        pricing.shippingFee,
        pricing.taxAmount,
        pricing.discountAmount,
        pricing.appliedCoupon?.code || null,
        pricing.total,
        confirmationToken,
      ]
    );
    order = rows[0];
  } catch (orderError) {
    return res.status(500).json({ error: orderError.message });
  }

  // --- Insert order items (with GST & HSN snapshot) ---
  const itemTuples = [];
  const itemParams = [];
  pricing.lineItems.forEach((li, idx) => {
    const base = idx * 11;
    itemTuples.push(
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11})`
    );
    itemParams.push(
      order.id,
      li.variant_id,
      li.sku,
      li.hsn_code,
      li.gst_percent,
      li.gst_amount,
      li.product_name,
      li.variant_label,
      li.quantity,
      li.unit_price,
      li.line_total
    );
  });

  try {
    await query(
      `INSERT INTO order_items (
         order_id, variant_id, sku, hsn_code, gst_percent, gst_amount,
         product_name, variant_label, quantity, unit_price, line_total
       )
       VALUES ${itemTuples.join(', ')}`,
      itemParams
    );
  } catch (itemsError) {
    return res.status(500).json({ error: itemsError.message });
  }

  // --- Decrement stock ---
  for (const li of pricing.lineItems) {
    try {
      await query(
        'SELECT decrement_stock(p_variant_id => $1::uuid, p_qty => $2::int)',
        [li.variant_id, Number(li.quantity)]
      );
    } catch (stockError) {
      console.error(`decrement_stock failed for variant ${li.variant_id}:`, stockError.message);
    }
  }

  // --- Increment coupon usage atomically ---
  if (pricing.appliedCoupon) {
    await incrementCouponUsageAtomic(pricing.appliedCoupon);
  }

  // --- Clear the server-side cart mirror ---
  try {
    await query('DELETE FROM carts WHERE customer_id = $1', [customerId]);
  } catch (cartClearError) {
    console.error(`cart clear failed for customer ${customerId}:`, cartClearError.message);
  }

  res.status(201).json({
    order: {
      id: order.id,
      order_number: order.order_number,
      subtotal: order.subtotal,
      shipping_fee: order.shipping_fee,
      tax_amount: order.tax_amount,
      discount_amount: order.discount_amount,
      total: order.total,
    },
    confirmation_token: confirmationToken,
  });
});

// Protected order confirmation lookup — returns full customer PII (phone/email/street address)
// ONLY if the caller presents either:
//   1. A valid signed confirmation token (?token=...), OR
//   2. A valid customer Bearer session belonging to the order's customer_id.
// Unauthenticated requests without a valid token receive only masked/non-PII confirmation fields.
router.get('/orders/:orderNumber', async (req, res) => {
  let data;
  try {
    const { rows } = await query(
      `SELECT o.order_number, o.customer_id, o.status, o.customer_name, o.customer_email, o.customer_phone,
              o.shipping_address, o.subtotal, o.shipping_fee, o.tax_amount, o.discount_amount, o.coupon_code,
              o.total, o.payment_method, o.payment_status, o.confirmation_token, o.notes, o.created_at,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'product_name', oi.product_name,
                  'variant_label', oi.variant_label,
                  'quantity', oi.quantity,
                  'unit_price', oi.unit_price,
                  'line_total', oi.line_total
                ))
                FROM order_items oi
                WHERE oi.order_id = o.id
              ), '[]'::json) AS order_items
       FROM orders o
       WHERE o.order_number = $1
       LIMIT 1`,
      [req.params.orderNumber]
    );
    data = rows[0] || null;
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  if (!data) return res.status(404).json({ error: 'Order not found' });

  const { verifyConfirmationToken } = await import('../lib/razorpay.js');
  const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
  let authorizedForPii =
    (queryToken && data.confirmation_token && queryToken === data.confirmation_token) ||
    verifyConfirmationToken(data.order_number, queryToken);

  if (!authorizedForPii) {
    const authHeader = req.headers.authorization ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (bearer) {
      const { supabaseAnon } = await import('../config/supabase.js');
      const { data: userRes } = await supabaseAnon.auth.getUser(bearer);
      if (userRes?.user) {
        const { rows: custRows } = await query(
          'SELECT id FROM customers WHERE auth_user_id = $1 LIMIT 1',
          [userRes.user.id]
        );
        const cust = custRows[0] || null;
        if (cust && cust.id === data.customer_id) {
          authorizedForPii = true;
        }
      }
    }
  }

  const { customer_id: _cid, confirmation_token: _tok, ...safeOrder } = data;
  if (!authorizedForPii) {
    const firstName = String(safeOrder.customer_name || '').trim().split(/\s+/)[0] || 'Customer';
    const addr = safeOrder.shipping_address || {};
    safeOrder.customer_name = firstName;
    safeOrder.customer_email = null;
    safeOrder.customer_phone = null;
    safeOrder.shipping_address = addr.city || addr.state
      ? { city: addr.city || null, state: addr.state || addr.district || null, country: addr.country || 'India' }
      : null;
    safeOrder.pii_masked = true;
  }

  res.json({ order: safeOrder });
});

router.post('/back-in-stock', async (req, res) => {
  const { variant_id: variantId, email } = req.body || {};
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (!variantId || !cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ error: 'Valid variant_id and email are required' });
  }

  let variant;
  try {
    const { rows } = await query(
      'SELECT id, product_id, size, cup_size, color FROM product_variants WHERE id = $1 LIMIT 1',
      [variantId]
    );
    variant = rows[0] || null;
  } catch (vErr) {
    return res.status(500).json({ error: vErr.message });
  }

  if (!variant) return res.status(404).json({ error: 'Variant not found' });

  const sizeLabel = variant.cup_size ? `${variant.size || ''}${variant.cup_size}` : variant.size || null;
  try {
    const { rows } = await query(
      `INSERT INTO back_in_stock_alerts (variant_id, product_id, email, size, color, status)
       VALUES ($1, $2, $3, $4, $5, 'pending')
       RETURNING *`,
      [variant.id, variant.product_id, cleanEmail, sizeLabel, variant.color || null]
    );
    res.status(201).json({ subscribed: true, alert: rows[0] });
  } catch (insErr) {
    if (insErr.code === '23505') {
      return res.json({ subscribed: true, already_subscribed: true });
    }
    return res.status(400).json({ error: insErr.message });
  }
});

export default router;