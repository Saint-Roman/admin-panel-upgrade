import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { generateUniqueBarcode } from '../lib/barcode.js';

const router = Router();

// Barcode scan-to-lookup — declared before `/:id` so `/barcode/ELR...` doesn't get swallowed.
router.get('/barcode/:code', requireAuth, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('products')
    .select('*, category:categories(id, name), product_variants(*), product_images(*)')
    .eq('barcode', req.params.code)
    .single();

  if (error) return res.status(404).json({ error: 'No product matches that barcode' });
  res.json({ product: data });
});

router.get('/', requireAuth, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('products')
    .select('*, category:categories(id, name), product_variants(*), product_images(*)')
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ products: data });
});

router.get('/:id', requireAuth, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('products')
    .select('*, category:categories(id, name), product_variants(*), product_images(*)')
    .eq('id', req.params.id)
    .single();

  if (error) return res.status(404).json({ error: error.message });
  res.json({ product: data });
});

router.post('/', requireAuth, async (req, res) => {
  // clear_images is a PUT-only instruction; drop it here so it never reaches the column list.
  const { variants, images, barcode: _ignoredBarcode, clear_images: _ignoredClear, ...product } = req.body;

  // Barcode is always server-generated, never client-supplied
  product.barcode = await generateUniqueBarcode();

  // Normalize tags to lowercase array
  if (product.tags && Array.isArray(product.tags)) {
    product.tags = product.tags.map(t => t.trim().toLowerCase()).filter(Boolean);
  }

  // products.image_url is a denormalised thumbnail of the gallery, used wherever the full set
  // isn't needed (admin table, product cards, cart). Derive it here instead of trusting the
  // client's copy: one live product ended up with a thumbnail and zero gallery rows because the
  // two were sent independently and disagreed.
  if (Array.isArray(images) && images.length > 0) {
    const primary = images.find((img) => img.position === 'main') || images[0];
    if (primary && primary.url) product.image_url = primary.url;
  }

  const { data: created, error } = await supabaseAdmin.from('products').insert(product).select().single();
  if (error) return res.status(400).json({ error: error.message });

  if (Array.isArray(variants) && variants.length > 0) {
    const rows = variants.map((v) => ({ ...v, product_id: created.id }));
    const { error: variantError } = await supabaseAdmin.from('product_variants').insert(rows);
    if (variantError) return res.status(400).json({ error: variantError.message });
  }

  if (Array.isArray(images) && images.length > 0) {
    const rows = images.map((img) => ({ ...img, product_id: created.id }));
    const { error: imageError } = await supabaseAdmin.from('product_images').insert(rows);
    if (imageError) return res.status(400).json({ error: imageError.message });
  }

  res.status(201).json({ product: created });
});

router.put('/:id', requireAuth, async (req, res) => {
  const { variants, images, barcode: _ignoredBarcode, clear_images: clearImages, ...product } = req.body;

  const { data: before } = await supabaseAdmin
    .from('products')
    .select('base_price, name, barcode')
    .eq('id', req.params.id)
    .single();

  // Barcode is immutable once assigned. Only generate if missing.
  if (before && !before.barcode) {
    product.barcode = await generateUniqueBarcode();
  }

  // Normalize tags to lowercase array
  if (product.tags && Array.isArray(product.tags)) {
    product.tags = product.tags.map(t => t.trim().toLowerCase()).filter(Boolean);
  }

  // ── What happens to this product's images ──────────────────────────────────────────────
  // Decided here, before the products row is written, because the decision also governs
  // image_url: a gallery we refuse to delete must keep its thumbnail too.
  //
  // A client bug once sent images: [] on an ordinary price edit — the admin filtered a
  // product's photos against its variant colours with exact string matching, so "Black"
  // images on a "black" variant matched nothing — and four of eight live products lost every
  // row. Emptying a gallery that isn't empty is now something the caller has to mean, with
  // clear_images: true. Anything else arriving empty reads as "this request carries no image
  // data" and the gallery is left alone.
  let replaceImages = Array.isArray(images);

  if (replaceImages && images.length === 0 && clearImages !== true) {
    const { count } = await supabaseAdmin
      .from('product_images')
      .select('id', { count: 'exact', head: true })
      .eq('product_id', req.params.id);

    if (count > 0) {
      console.warn(
        `products.PUT ${req.params.id}: ignored an empty images[] that would have deleted ` +
        `${count} image(s). Send clear_images: true to remove them on purpose.`
      );
      replaceImages = false;
      delete product.image_url;
    }
  }

  // products.image_url is a denormalised thumbnail of the gallery, used wherever the full set
  // isn't needed (admin table, product cards, cart). Derive it from the images actually being
  // written rather than trusting the client's separate copy: one live product ended up with a
  // thumbnail and zero gallery rows because the two were sent independently and disagreed.
  if (replaceImages && images.length > 0) {
    const primary = images.find((img) => img.position === 'main') || images[0];
    if (primary && primary.url) product.image_url = primary.url;
  }

  const { data: updated, error } = await supabaseAdmin
    .from('products')
    .update({ ...product, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  if (before && product.base_price !== undefined && Number(before.base_price) !== Number(product.base_price)) {
    logAudit({
      actorEmail: req.user.email,
      action: 'price_change',
      entityType: 'product',
      entityId: req.params.id,
      details: { name: before.name, old_price: before.base_price, new_price: product.base_price },
    });
  }

  if (Array.isArray(variants)) {
    const { data: existingVariants } = await supabaseAdmin
      .from('product_variants')
      .select('id, size, color, cup_size')
      .eq('product_id', req.params.id);

    // cup_size has to be part of this key, not just size+color — a bra's "32" band comes in
    // several cup sizes (32B, 32C, 32D), which previously all collided on the same size|color
    // key and silently overwrote each other as "the" 32/White variant.
    const variantKey = (v) => `${v.size}|${v.color}|${v.cup_size || ''}`;

    const existingByKey = new Map((existingVariants || []).map((v) => [variantKey(v), v.id]));
    const submittedKeys = new Set(variants.map(variantKey));

    const toUpdate = [];
    const toInsert = [];
    for (const v of variants) {
      const existingId = existingByKey.get(variantKey(v));
      if (existingId) {
        toUpdate.push({ ...v, id: existingId, product_id: req.params.id });
      } else {
        toInsert.push({ ...v, product_id: req.params.id });
      }
    }

    const idsToDelete = (existingVariants || [])
      .filter((v) => !submittedKeys.has(variantKey(v)))
      .map((v) => v.id);

    if (idsToDelete.length > 0) {
      await supabaseAdmin.from('product_variants').delete().in('id', idsToDelete);
    }
    if (toUpdate.length > 0) {
      const { error: updateError } = await supabaseAdmin.from('product_variants').upsert(toUpdate);
      if (updateError) return res.status(400).json({ error: updateError.message });
    }
    if (toInsert.length > 0) {
      const { error: insertError } = await supabaseAdmin.from('product_variants').insert(toInsert);
      if (insertError) return res.status(400).json({ error: insertError.message });
    }
  }

  // Images are submitted as the full set for the product (admin builds them per colour group
  // client-side), so a full replace is simpler and safer than diffing by id — nothing else
  // references product_images.id. Whether we replace at all was decided above.
  if (replaceImages) {
    const { error: deleteError } = await supabaseAdmin.from('product_images').delete().eq('product_id', req.params.id);
    if (deleteError) return res.status(400).json({ error: deleteError.message });

    if (images.length > 0) {
      const rows = images.map((img) => ({ ...img, product_id: req.params.id }));
      const { error: insertImageError } = await supabaseAdmin.from('product_images').insert(rows);
      if (insertImageError) return res.status(400).json({ error: insertImageError.message });
    }
  }

  res.json({ product: updated });
});

router.delete('/:id', requireAuth, async (req, res) => {
  const { data: deleted } = await supabaseAdmin.from('products').select('name').eq('id', req.params.id).single();

  const { error } = await supabaseAdmin.from('products').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'delete',
    entityType: 'product',
    entityId: req.params.id,
    details: { name: deleted ? deleted.name : undefined },
  });

  res.status(204).send();
});

export default router;