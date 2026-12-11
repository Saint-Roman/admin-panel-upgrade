import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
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

  const needsVariantJoin = Boolean(color || size);
  // PostgREST embeds `product_variants` as a nested array per product (not a flattened join),
  // so adding `!inner` here to enable filtering does not duplicate top-level product rows —
  // it just restricts both which products match and which variants show up in the array.
  const variantEmbed = `product_variants${needsVariantJoin ? '!inner' : ''}(id, size, color, price, stock_quantity, reserved_quantity, damaged_quantity, quarantined_quantity)`;

  let query = supabaseAdmin
    .from('products')
    .select(
      `id, name, slug, description, image_url, base_price, compare_at_price, tags, category:categories(id, name, slug), product_reviews(rating, is_published), ${variantEmbed}`,
      { count: 'exact' }
    )
    .eq('status', 'active');

  // Optional ?category=<slug> — resolve the slug to an id first, since Supabase can't filter
  // on a joined table's column directly without an !inner join.
  if (category) {
    const { data: categoryRow, error: categoryError } = await supabaseAdmin
      .from('categories')
      .select('id')
      .eq('slug', category)
      .maybeSingle();

    if (categoryError) return res.status(500).json({ error: categoryError.message });
    if (!categoryRow) return res.json({ products: [], total: 0 }); // unknown slug — no matches, not an error

    query = query.eq('category_id', categoryRow.id);
  }

  // ?tag=summer or ?tag=summer,new-arrival — matches products whose tags array
  // overlaps any of the given tags.
  if (tag) {
    const tags = String(tag).split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    if (tags.length) query = query.overlaps('tags', tags);
  }

  // ilike (not .in, which is case-sensitive) so a facet value like "Black" also matches
  // variant rows stored as "black" — the /facets endpoint merges those into one checkbox
  // with a combined count, and filtering has to agree with what that checkbox promises.
  if (color) {
    const colors = String(color).split(',').map((c) => c.trim()).filter(Boolean);
    if (colors.length) {
      query = query.or(colors.map((c) => `color.ilike.${c.replace(/,/g, '')}`).join(','), { foreignTable: 'product_variants' });
    }
  }

  if (size) {
    // Substring match (ilike *value*, not an exact match like color's): a handful of variant
    // rows store size as a space-joined pair ("90 95") — /facets splits those into separate
    // "90"/"95" checkboxes, so selecting either one still has to match that same row here.
    const sizes = String(size).split(',').map((s) => s.trim()).filter(Boolean);
    if (sizes.length) {
      query = query.or(sizes.map((s) => `size.ilike.*${s.replace(/[,*]/g, '')}*`).join(','), { foreignTable: 'product_variants' });
    }
  }

  if (price_min) query = query.gte('base_price', Number(price_min));
  if (price_max) query = query.lte('base_price', Number(price_max));

  // ?q=<free text> — what the header search box sends. Matched case-insensitively as a
  // substring against the fields a shopper would actually type: product name, brand, SKU and
  // description. Commas, parentheses, dots and asterisks are stripped rather than escaped
  // because PostgREST parses .or() as a comma-separated list wrapped in parens — an unescaped
  // one of those silently turns the whole filter into a syntax error (HTTP 400), which would
  // read to the shopper as "no results" rather than "bad query". Stripping them loses nothing
  // for a search box; nobody searches for "(" on purpose.
  if (q) {
    const term = String(q).trim().replace(/[,().*%]/g, ' ').replace(/\s+/g, ' ').trim();
    if (term) {
      query = query.or(
        ['name', 'brand', 'sku', 'description'].map((col) => `${col}.ilike.*${term}*`).join(',')
      );
    }
  }

  const pageLimit = Math.min(Number(limit) || 12, 48);
  const pageOffset = Math.max(Number(offset) || 0, 0);
  const aggregateSort = AGGREGATE_SORTS[sort];

  if (aggregateSort) {
    query = query.order('created_at', { ascending: false }).range(0, AGGREGATE_SORT_CEILING - 1);
  } else {
    const sortOpt = SORT_OPTIONS[sort] || SORT_OPTIONS.newest;
    query = query.order(sortOpt.column, { ascending: sortOpt.ascending });
    query = query.range(pageOffset, pageOffset + pageLimit - 1);
  }

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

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
  if (category) {
    const { data: categoryRow, error: categoryError } = await supabaseAdmin
      .from('categories')
      .select('id')
      .eq('slug', category)
      .maybeSingle();

    if (categoryError) return res.status(500).json({ error: categoryError.message });
    // An unknown slug matches no products, but the sidebar still has to list
    // everything — it is the only way back from a bad link.
    categoryId = categoryRow ? categoryRow.id : -1;
  }

  const tags = String(tag || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);

  // The four scopes collapse to the same query whenever the filters they differ on
  // aren't set, so the PROMISE is memoised, not the result: identical scopes then share
  // one round trip even when all four are started at once.
  const fetched = new Map();
  function productsWith(withCategory, withTag) {
    const useCategory = withCategory && categoryId !== null;
    const useTag = withTag && tags.length > 0;
    const key = `${useCategory}|${useTag}`;
    if (fetched.has(key)) return fetched.get(key);

    let q = supabaseAdmin
      .from('products')
      .select('base_price, tags, category_id, category:categories(name, slug), product_variants(color, size)')
      .eq('status', 'active');
    if (useCategory) q = q.eq('category_id', categoryId);
    if (useTag) q = q.overlaps('tags', tags);

    const promise = Promise.resolve(q).then(({ data, error }) => {
      if (error) throw error;
      return data;
    });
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
  const { data, error } = await supabaseAdmin
    .from('products')
    .select(
      'id, name, slug, description, short_description, image_url, base_price, compare_at_price, brand, sku, gst_percent, specifications, fabric_composition, care_instructions, fit_notes, country_of_origin, seo_title, seo_description, category:categories(id, name, slug), product_variants(id, size, color, cup_size, price, compare_at_price, stock_quantity, reserved_quantity, damaged_quantity, quarantined_quantity), product_images(url, alt_text, position, color, sort_order), product_reviews(id, author_name, rating, title, body, is_published, created_at)'
    )
    .eq('slug', req.params.slug)
    .eq('status', 'active')
    .single();

  if (error) return res.status(404).json({ error: 'Product not found' });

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
  const { data, error } = await supabaseAdmin
    .from('categories')
    .select('id, name, slug, description, image_url, parent_id, sort_order, seo_title, seo_description')
    .eq('is_active', true)
    .order('sort_order', { ascending: true });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ categories: data });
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

  const { data, error, count } = await supabaseAdmin
    .from('blog_posts')
    .select('id, title, slug, excerpt, featured_image_url, published_at, created_at', { count: 'exact' })
    .eq('status', 'published')
    .order('published_at', { ascending: false })
    .range(pageOffset, pageOffset + pageLimit - 1);

  if (error) return res.status(500).json({ error: error.message });
  res.json({ posts: data, total: count ?? data.length });
});

router.get('/blog-posts/:slug', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('blog_posts')
    .select('*')
    .eq('slug', req.params.slug)
    .eq('status', 'published')
    .single();

  if (error) return res.status(404).json({ error: 'Post not found' });
  res.json({ post: data });
});

router.get('/faqs', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('faqs')
    .select('id, question, answer')
    .eq('is_active', true)
    .order('sort_order', { ascending: true });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ faqs: data });
});

// Public tags list — kept for backward compatibility, now derived from real product tags
// instead of a `tags` table that was never created (the old version of this route queried
// `.from('tags')`, which doesn't exist and would 500 the moment anything called it).
router.get('/tags', async (req, res) => {
  const { data: products, error } = await supabaseAdmin
    .from('products')
    .select('tags')
    .eq('status', 'active');

  if (error) return res.status(500).json({ error: error.message });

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
  const [{ data: settings }, { data: banners }] = await Promise.all([
    supabaseAdmin.from('settings').select('site_title, announcement_text, footer_copyright_text, maintenance_mode, testimonial_bg_image_url, support_email, support_phone, business_address, business_hours, instagram_url, facebook_url, pinterest_url, twitter_url, delivery_estimate_min_days, delivery_estimate_max_days').single(),
    supabaseAdmin.from('banners').select('id, title, subtitle, link_url, image_url, badge_text, placement').eq('is_active', true).order('sort_order', { ascending: true }),
  ]);

  res.json({ settings: settings || {}, banners: banners || [] });
});

// GET /api/public/settings — the subset of the settings singleton safe to hand to the storefront.
// Only field actually consumed today is testimonial_bg_image_url (homepage-dynamic-sections.js /
// testimonials-page-dynamic.js), but this mirrors /site-content's column list so both stay in sync.
router.get('/settings', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('settings')
    .select('site_title, announcement_text, footer_copyright_text, maintenance_mode, testimonial_bg_image_url, support_email, support_phone, business_address, business_hours, instagram_url, facebook_url, pinterest_url, twitter_url, delivery_estimate_min_days, delivery_estimate_max_days')
    .single();

  if (error) return res.status(500).json({ error: error.message });
  res.json({ settings: data || {} });
});

// GET /api/public/testimonials — active testimonials only, in admin-controlled sort_order.
// Backs both the homepage "Voices of our happy customers" slider and the standalone
// testimonials.html grid.
router.get('/testimonials', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('testimonials')
    .select('id, quote, author_name, author_role, author_image_url, rating')
    .eq('is_active', true)
    .order('sort_order', { ascending: true });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ testimonials: data || [] });
});

// New endpoint: homepage offer banners only
router.get('/banners', async (req, res) => {
  const placement = req.query.placement || null;

  let query = supabaseAdmin
    .from('banners')
    .select('id, title, subtitle, link_url, image_url, badge_text, placement')
    .eq('is_active', true)
    .order('sort_order', { ascending: true });

  if (placement) {
    query = query.eq('placement', placement);
  }

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ banners: data || [] });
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

  const { data: product, error: productError } = await supabaseAdmin
    .from('products')
    .select('id')
    .eq('slug', req.params.slug)
    .eq('status', 'active')
    .maybeSingle();

  if (productError) return res.status(500).json({ error: productError.message });
  if (!product) return res.status(404).json({ error: 'Product not found' });

  let customerId = null;
  if (email) {
    const { data: existingCustomer } = await supabaseAdmin.from('customers').select('id').eq('email', email).maybeSingle();
    customerId = existingCustomer ? existingCustomer.id : null;
  }

  const { error: insertError } = await supabaseAdmin.from('product_reviews').insert({
    product_id: product.id,
    customer_id: customerId,
    author_name,
    rating: ratingNum,
    title: title || null,
    body: body || null,
    is_published: true,
  });

  if (insertError) return res.status(400).json({ error: insertError.message });
  res.status(201).json({ message: 'Review published' });
});

router.post('/support-tickets', async (req, res) => {
  const { name, email, phone, subject, message } = req.body;

  if (!name || !message) {
    return res.status(400).json({ error: 'Name and message are required' });
  }

  let customerId = null;
  if (email) {
    const { data: existingCustomer } = await supabaseAdmin.from('customers').select('id').eq('email', email).maybeSingle();
    customerId = existingCustomer ? existingCustomer.id : null;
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
  const { error } = await supabaseAdmin
    .from('newsletter_subscribers')
    .upsert(
      { email, source, is_subscribed: true, unsubscribed_at: null, updated_at: now },
      { onConflict: 'email' }
    );

  if (error) {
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

// Real checkout — requires a logged-in customer (requireCustomer, imported from customer.js;
// same bearer-token check every /api/customer/* route already uses). Never trusts client-supplied
// prices or product names — looks up each variant server-side by id and prices the order from
// that. Cash-on-delivery only (no payment gateway configured), so there's no payment step here
// beyond recording the order.
router.post('/orders', requireCustomer, async (req, res) => {
  const { customer_name, customer_email, customer_phone, shipping_address, notes, items, coupon_code } = req.body;

  if (!customer_name || !customer_phone || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Name, phone, and at least one cart item are required' });
  }

  const variantIds = items.map((item) => item.variant_id);
  const { data: variants, error: variantsError } = await supabaseAdmin
    .from('product_variants')
    .select('id, size, color, price, stock_quantity, product:products(id, name)')
    .in('id', variantIds);

  if (variantsError) return res.status(500).json({ error: variantsError.message });

  const variantMap = new Map(variants.map((v) => [v.id, v]));
  const lineItems = [];

  for (const item of items) {
    const variant = variantMap.get(item.variant_id);
    if (!variant) return res.status(400).json({ error: `Unknown product: ${item.variant_id}` });

    const quantity = Math.max(1, Number(item.quantity) || 1);
    if (variant.stock_quantity < quantity) {
      return res.status(400).json({ error: `${variant.product.name} only has ${variant.stock_quantity} left in stock` });
    }

    lineItems.push({
      variant_id: variant.id,
      product_name: variant.product.name,
      variant_label: [variant.size, variant.color].filter(Boolean).join(' / ') || null,
      quantity,
      unit_price: variant.price,
      line_total: variant.price * quantity,
    });
  }

  const subtotal = lineItems.reduce((sum, item) => sum + item.line_total, 0);

  // Re-validate the coupon server-side — never trust a discount amount computed on the client.
  let discountAmount = 0;
  let appliedCouponCode = null;
  let appliedCouponUsageCount = 0;
  if (coupon_code) {
    const couponResult = await validateCoupon(coupon_code, subtotal);
    if (!couponResult.valid) {
      return res.status(400).json({ error: couponResult.reason || 'Coupon is not valid' });
    }
    discountAmount = couponResult.discount;
    appliedCouponCode = couponResult.code;
    appliedCouponUsageCount = couponResult.usage_count;
  }

  const total = Math.max(0, subtotal - discountAmount);

  // Customer is already resolved and verified by requireCustomer above (req.customer, matched via
  // customers.auth_user_id) — no more guest lookup-or-create. This also removes the exact block
  // that used to cause the "duplicate key value violates unique constraint 'customers_email_idx'"
  // bug (a phone-only lookup could miss an existing row and collide on insert): there's nothing
  // left here to collide, since the customer already exists.
  const customerId = req.customer.id;

  // --- Create the order ---
  const { data: order, error: orderError } = await supabaseAdmin
    .from('orders')
    .insert({
      order_number: generateOrderNumber(),
      customer_id: customerId,
      customer_name,
      customer_email: customer_email || null,
      customer_phone,
      shipping_address: shipping_address || null,
      notes: notes || null,
      subtotal,
      discount_amount: discountAmount,
      coupon_code: appliedCouponCode,
      total,
      status: 'pending',
      payment_method: 'cod',
      payment_status: 'unpaid',
    })
    .select('id, order_number')
    .single();

  if (orderError) return res.status(500).json({ error: orderError.message });

  // --- Insert order items ---
  const orderItems = lineItems.map((li) => ({
    order_id: order.id,
    variant_id: li.variant_id,
    product_name: li.product_name,
    variant_label: li.variant_label,
    quantity: li.quantity,
    unit_price: li.unit_price,
    line_total: li.line_total,
  }));

  const { error: itemsError } = await supabaseAdmin.from('order_items').insert(orderItems);
  if (itemsError) return res.status(500).json({ error: itemsError.message });

  // --- Decrement stock ---
  // supabaseAdmin.rpc()/.from() return a PostgrestFilterBuilder — it's "thenable" (implements
  // .then(), so `await` works) but is NOT a real Promise and has no .catch()/.finally(). Chaining
  // .catch() directly on it (the previous version of both blocks below) throws
  // "TypeError: ...catch is not a function" the moment it actually runs — this crashed the whole
  // server process on the first real order that reached this line, since it's outside any
  // try/catch and Node has no request context left to send an HTTP response to at that point.
  // Fixed by awaiting normally and checking the returned { error } instead, same "best-effort,
  // don't fail the order over this" intent, but logged instead of silently swallowed.
  for (const li of lineItems) {
    const { error: stockError } = await supabaseAdmin.rpc('decrement_stock', { p_variant_id: li.variant_id, p_qty: li.quantity });
    if (stockError) console.error(`decrement_stock failed for variant ${li.variant_id}:`, stockError.message);
  }

  // --- Increment coupon usage ---
  if (appliedCouponCode) {
    const { error: couponUpdateError } = await supabaseAdmin
      .from('coupons')
      .update({ usage_count: appliedCouponUsageCount + 1 })
      .eq('code', appliedCouponCode);
    if (couponUpdateError) console.error(`coupon usage_count update failed for ${appliedCouponCode}:`, couponUpdateError.message);
  }

  // --- Clear the server-side cart mirror (see server/routes/customer.js POST /cart) ---
  // Converted, not abandoned — best-effort, same as the two updates above.
  const { error: cartClearError } = await supabaseAdmin.from('carts').delete().eq('customer_id', customerId);
  if (cartClearError) console.error(`cart clear failed for customer ${customerId}:`, cartClearError.message);

  res.status(201).json({ order: { id: order.id, order_number: order.order_number } });
});

// Unauthenticated, like the rest of this file — checkout itself is guest (no login), so
// order-received.html (the post-checkout "thank you" page, linked as ?order=<order_number>) has
// no session to authenticate with. Looked up by order_number (not the uuid id), matching what
// checkout.html actually receives back and puts in the URL. order_number is an unguessable
// timestamp+random string (generateOrderNumber() above), not sequential, so this is the same
// "knowing the order number is the access control" pattern most storefronts use for order
// confirmation pages.
router.get('/orders/:orderNumber', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select(
      'order_number, status, customer_name, customer_email, customer_phone, shipping_address, subtotal, shipping_fee, discount_amount, coupon_code, total, payment_method, notes, created_at, order_items(product_name, variant_label, quantity, unit_price, line_total)'
    )
    .eq('order_number', req.params.orderNumber)
    .maybeSingle();

  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'Order not found' });
  res.json({ order: data });
});

router.post('/back-in-stock', async (req, res) => {
  const { variant_id: variantId, email } = req.body || {};
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (!variantId || !cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ error: 'Valid variant_id and email are required' });
  }

  const { data: variant, error: vErr } = await supabaseAdmin
    .from('product_variants')
    .select('id, product_id, size, cup_size, color')
    .eq('id', variantId)
    .maybeSingle();

  if (vErr) return res.status(500).json({ error: vErr.message });
  if (!variant) return res.status(404).json({ error: 'Variant not found' });

  const sizeLabel = variant.cup_size ? `${variant.size || ''}${variant.cup_size}` : variant.size || null;
  const { data: inserted, error: insErr } = await supabaseAdmin
    .from('back_in_stock_alerts')
    .insert({
      variant_id: variant.id,
      product_id: variant.product_id,
      email: cleanEmail,
      size: sizeLabel,
      color: variant.color || null,
      status: 'pending',
    })
    .select()
    .single();

  if (insErr) {
    if (insErr.code === '23505') {
      return res.json({ subscribed: true, already_subscribed: true });
    }
    return res.status(400).json({ error: insErr.message });
  }

  res.status(201).json({ subscribed: true, alert: inserted });
});

export default router;