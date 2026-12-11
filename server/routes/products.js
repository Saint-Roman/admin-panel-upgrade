import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../lib/audit.js';
import { generateUniqueBarcode, generateUniqueVariantBarcode } from '../lib/barcode.js';
import { adjustStock, requirePermission } from '../lib/inventoryLedger.js';

const router = Router();

const PRODUCT_SELECT = '*, category:categories(id, name), product_variants(*), product_images(*)';

const PRODUCT_ALLOWED_FIELDS = [
  'name',
  'slug',
  'sku',
  'brand',
  'hsn_code',
  'gst_percent',
  'category_id',
  'description',
  'short_description',
  'base_price',
  'compare_at_price',
  'cost_price',
  'status',
  'seo_title',
  'seo_description',
  'tags',
  'specifications',
  'image_url',
  'fabric_composition',
  'care_instructions',
  'fit_notes',
  'country_of_origin',
  'discreet_packaging',
  'publish_at',
  'unpublish_at',
];

async function applyScheduledPublishing() {
  const nowIso = new Date().toISOString();
  await Promise.all([
    supabaseAdmin
      .from('products')
      .update({ status: 'active', updated_at: nowIso })
      .eq('status', 'draft')
      .not('publish_at', 'is', null)
      .lte('publish_at', nowIso)
      .or(`unpublish_at.is.null,unpublish_at.gt.${nowIso}`)
      .then(() => {})
      .catch(() => {}),
    supabaseAdmin
      .from('products')
      .update({ status: 'draft', updated_at: nowIso })
      .eq('status', 'active')
      .not('unpublish_at', 'is', null)
      .lte('unpublish_at', nowIso)
      .then(() => {})
      .catch(() => {}),
  ]);
}

function pickAllowedProductFields(body) {
  const out = {};
  for (const key of PRODUCT_ALLOWED_FIELDS) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  if (typeof out.name === 'string') out.name = out.name.trim();
  if (typeof out.slug === 'string') out.slug = out.slug.trim().toLowerCase();
  if (out.sku !== undefined) out.sku = out.sku ? String(out.sku).trim() : null;
  if (out.brand !== undefined) out.brand = out.brand ? String(out.brand).trim() : null;
  if (out.hsn_code !== undefined) out.hsn_code = out.hsn_code ? String(out.hsn_code).trim() : null;
  if (out.category_id === '') out.category_id = null;
  if (out.compare_at_price === '') out.compare_at_price = null;
  if (out.cost_price === '') out.cost_price = null;
  if (Array.isArray(out.tags)) {
    out.tags = out.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  }
  return out;
}

function normalizeVariantPayload(v) {
  return {
    id: v.id || undefined,
    size: v.size != null ? String(v.size).trim() : '',
    cup_size: v.cup_size != null && String(v.cup_size).trim() !== '' ? String(v.cup_size).trim() : null,
    color: v.color != null ? String(v.color).trim() : '',
    sku: v.sku != null && String(v.sku).trim() !== '' ? String(v.sku).trim() : null,
    barcode: v.barcode != null && String(v.barcode).trim() !== '' ? String(v.barcode).trim() : null,
    price: Number(v.price ?? 0),
    compare_at_price:
      v.compare_at_price !== undefined && v.compare_at_price !== null && v.compare_at_price !== ''
        ? Number(v.compare_at_price)
        : null,
    pack_size: v.pack_size != null ? Number(v.pack_size) : 1,
    is_active: v.is_active !== false,
    stock_quantity: v.stock_quantity !== undefined && v.stock_quantity !== '' ? Number(v.stock_quantity) : undefined,
  };
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (m) => `\\${m}`);
}

async function validateProductAndVariantUniqueness({ productId = null, product, variants = null }) {
  // 1. Product slug uniqueness
  if (product.slug) {
    let q = supabaseAdmin.from('products').select('id, name').eq('slug', product.slug);
    if (productId) q = q.neq('id', productId);
    const { data: existingSlug, error: slugErr } = await q.maybeSingle();
    if (slugErr) return { status: 500, body: { error: slugErr.message } };
    if (existingSlug) {
      return {
        status: 409,
        body: {
          error: `Slug "${product.slug}" is already used by "${existingSlug.name}"`,
          code: 'DUPLICATE_SLUG',
          field: 'product.slug',
          value: product.slug,
        },
      };
    }
  }

  // 2. Product SKU uniqueness (case-insensitive)
  if (product.sku) {
    let q = supabaseAdmin.from('products').select('id, name').ilike('sku', escapeLike(product.sku));
    if (productId) q = q.neq('id', productId);
    const { data: existingSku, error: skuErr } = await q.maybeSingle();
    if (skuErr) return { status: 500, body: { error: skuErr.message } };
    if (existingSku) {
      return {
        status: 409,
        body: {
          error: `Product SKU "${product.sku}" is already used by "${existingSku.name}"`,
          code: 'DUPLICATE_SKU',
          field: 'product.sku',
          value: product.sku,
        },
      };
    }
  }

  // 3. Variant SKU & barcode uniqueness (in-payload + DB, case-insensitive)
  if (Array.isArray(variants) && variants.length > 0) {
    const seenSkus = new Set();
    const seenBarcodes = new Set();

    for (const v of variants) {
      if (v.sku) {
        const key = v.sku.toLowerCase();
        if (seenSkus.has(key)) {
          return {
            status: 409,
            body: {
              error: `Duplicate variant SKU "${v.sku}" within this product`,
              code: 'DUPLICATE_SKU',
              field: 'variant.sku',
              value: v.sku,
            },
          };
        }
        seenSkus.add(key);

        let q = supabaseAdmin.from('product_variants').select('id, product_id').ilike('sku', escapeLike(v.sku));
        if (productId) q = q.neq('product_id', productId);
        const { data: dbVarSku, error: varSkuErr } = await q.maybeSingle();
        if (varSkuErr) return { status: 500, body: { error: varSkuErr.message } };
        if (dbVarSku) {
          return {
            status: 409,
            body: {
              error: `Variant SKU "${v.sku}" already exists on another product`,
              code: 'DUPLICATE_SKU',
              field: 'variant.sku',
              value: v.sku,
            },
          };
        }
      }

      if (v.barcode) {
        const bKey = v.barcode.toLowerCase();
        if (seenBarcodes.has(bKey)) {
          return {
            status: 409,
            body: {
              error: `Duplicate variant barcode "${v.barcode}" within this product`,
              code: 'DUPLICATE_BARCODE',
              field: 'variant.barcode',
              value: v.barcode,
            },
          };
        }
        seenBarcodes.add(bKey);

        let vq = supabaseAdmin
          .from('product_variants')
          .select('id, product_id')
          .ilike('barcode', escapeLike(v.barcode));
        if (productId) vq = vq.neq('product_id', productId);
        const [
          { data: dbVarBarcode, error: varBcErr },
          { data: dbProdBarcode, error: prodBcErr },
        ] = await Promise.all([
          vq.maybeSingle(),
          supabaseAdmin.from('products').select('id').ilike('barcode', escapeLike(v.barcode)).maybeSingle(),
        ]);
        if (varBcErr) return { status: 500, body: { error: varBcErr.message } };
        if (prodBcErr) return { status: 500, body: { error: prodBcErr.message } };
        if (dbVarBarcode || dbProdBarcode) {
          return {
            status: 409,
            body: {
              error: `Barcode "${v.barcode}" is already assigned to another item`,
              code: 'DUPLICATE_BARCODE',
              field: 'variant.barcode',
              value: v.barcode,
            },
          };
        }
      }
    }
  }

  return null;
}

function validatePublishReadiness(effectiveProduct, effectiveVariants) {
  if (effectiveProduct.status !== 'active') return null;

  const missing = [];
  if (!effectiveProduct.name || !String(effectiveProduct.name).trim()) missing.push('name');
  if (!(Number(effectiveProduct.base_price) > 0)) missing.push('base_price');
  if (!effectiveProduct.category_id) missing.push('category_id');
  if (!Array.isArray(effectiveVariants) || effectiveVariants.length === 0) {
    missing.push('variants (at least one variant required)');
  } else {
    const missingSkuCount = effectiveVariants.filter((v) => !v.sku || !String(v.sku).trim()).length;
    if (missingSkuCount > 0) {
      missing.push(`variant SKUs (${missingSkuCount} variant${missingSkuCount === 1 ? '' : 's'} missing SKU)`);
    }
  }

  if (missing.length > 0) {
    return {
      status: 400,
      body: {
        error: `Cannot publish product as Active — missing required fields: ${missing.join(', ')}`,
        code: 'PUBLISH_VALIDATION_FAILED',
        missing_fields: missing,
      },
    };
  }
  return null;
}

// Barcode scan-to-lookup — declared before `/:id` so `/barcode/ELR...` doesn't get swallowed.
// Supports both product-level barcodes and variant-level barcodes.
router.get('/barcode/:code', requireAuth, requirePermission('products.view'), async (req, res) => {
  const code = String(req.params.code || '').trim();
  const { data: prodMatch, error: prodErr } = await supabaseAdmin
    .from('products')
    .select(PRODUCT_SELECT)
    .eq('barcode', code)
    .maybeSingle();

  if (prodErr) return res.status(500).json({ error: prodErr.message });
  if (prodMatch) {
    return res.json({ product: prodMatch, matched_variant: null });
  }

  const { data: variantMatch, error: varErr } = await supabaseAdmin
    .from('product_variants')
    .select('*, product_id')
    .eq('barcode', code)
    .maybeSingle();

  if (varErr) return res.status(500).json({ error: varErr.message });
  if (variantMatch?.product_id) {
    const { data: parentProduct, error: parentErr } = await supabaseAdmin
      .from('products')
      .select(PRODUCT_SELECT)
      .eq('id', variantMatch.product_id)
      .maybeSingle();

    if (parentErr) return res.status(500).json({ error: parentErr.message });
    if (parentProduct) {
      return res.json({ product: parentProduct, matched_variant: variantMatch });
    }
  }

  return res.status(404).json({ error: 'No product or variant matches that barcode' });
});

// Duplicate Product & SKU Audit — declared before `/:id`.
router.get('/duplicates', requireAuth, requirePermission('products.view'), async (req, res) => {
  const [{ data: products, error: prodErr }, { data: variants, error: varErr }, { data: orderItems }] =
    await Promise.all([
      supabaseAdmin
        .from('products')
        .select('id, name, slug, sku, status, base_price, image_url, created_at')
        .neq('status', 'archived')
        .order('created_at', { ascending: true }),
      supabaseAdmin.from('product_variants').select('id, product_id, sku'),
      supabaseAdmin.from('order_items').select('variant_id'),
    ]);

  if (prodErr) return res.status(500).json({ error: prodErr.message });
  if (varErr) return res.status(500).json({ error: varErr.message });

  const variantCountByProduct = new Map();
  const productByVariant = new Map();
  for (const v of variants || []) {
    variantCountByProduct.set(v.product_id, (variantCountByProduct.get(v.product_id) || 0) + 1);
    productByVariant.set(v.id, v.product_id);
  }

  const orderCountByProduct = new Map();
  for (const oi of orderItems || []) {
    const pid = oi.variant_id ? productByVariant.get(oi.variant_id) : null;
    if (pid) orderCountByProduct.set(pid, (orderCountByProduct.get(pid) || 0) + 1);
  }

  const enrich = (p) => ({
    ...p,
    variant_count: variantCountByProduct.get(p.id) || 0,
    order_item_count: orderCountByProduct.get(p.id) || 0,
  });

  const byName = new Map();
  const bySku = new Map();

  for (const p of products || []) {
    const nameKey = (p.name || '').trim().toLowerCase();
    if (nameKey) {
      const list = byName.get(nameKey) || [];
      list.push(enrich(p));
      byName.set(nameKey, list);
    }
    const skuKey = (p.sku || '').trim().toLowerCase();
    if (skuKey) {
      const list = bySku.get(skuKey) || [];
      list.push(enrich(p));
      bySku.set(skuKey, list);
    }
  }

  const groups = [];
  for (const [key, list] of byName.entries()) {
    if (list.length > 1) groups.push({ reason: 'duplicate_name', key, products: list });
  }
  for (const [key, list] of bySku.entries()) {
    if (list.length > 1) groups.push({ reason: 'duplicate_sku', key, products: list });
  }

  res.json({ groups });
});

router.get('/', requireAuth, requirePermission('products.view'), async (req, res) => {
  await applyScheduledPublishing();
  const { data, error } = await supabaseAdmin
    .from('products')
    .select(PRODUCT_SELECT)
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json({ products: data });
});

router.post('/bulk-action', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { product_ids: productIds, action, category_id: categoryId, tag } = req.body || {};
  if (!Array.isArray(productIds) || productIds.length === 0) {
    return res.status(400).json({ error: 'product_ids array is required' });
  }
  if (!['publish', 'archive', 'category', 'add_tag'].includes(action)) {
    return res.status(400).json({ error: 'Invalid bulk action' });
  }

  if (action === 'category' && categoryId) {
    const { data: cat, error: catErr } = await supabaseAdmin
      .from('categories')
      .select('id')
      .eq('id', categoryId)
      .maybeSingle();
    if (catErr) return res.status(500).json({ error: catErr.message });
    if (!cat) return res.status(400).json({ error: 'Selected category not found' });
  }

  const trimmedTag = typeof tag === 'string' ? tag.trim() : '';
  if (action === 'add_tag' && !trimmedTag) {
    return res.status(400).json({ error: 'A non-empty tag is required' });
  }

  const results = [];
  for (const id of productIds) {
    const { data: p, error: fetchErr } = await supabaseAdmin
      .from('products')
      .select('*, product_variants(*)')
      .eq('id', id)
      .maybeSingle();

    if (fetchErr || !p) {
      results.push({ id, name: String(id), ok: false, error: fetchErr?.message || 'Product not found' });
      continue;
    }

    if (action === 'publish') {
      const invalid = validatePublishReadiness({ ...p, status: 'active' }, p.product_variants || []);
      if (invalid) {
        results.push({ id, name: p.name, ok: false, error: invalid.body.error });
        continue;
      }
      const { error: updErr } = await supabaseAdmin
        .from('products')
        .update({ status: 'active', archived_at: null, updated_at: new Date().toISOString() })
        .eq('id', id);
      if (updErr) {
        results.push({ id, name: p.name, ok: false, error: updErr.message });
        continue;
      }
      logAudit({
        actorEmail: req.user?.email,
        action: 'bulk_publish',
        entityType: 'product',
        entityId: id,
        details: { changes: [{ field: 'status', from: p.status, to: 'active' }] },
      });
      results.push({ id, name: p.name, ok: true, message: 'Published' });
    } else if (action === 'archive') {
      const { error: updErr } = await supabaseAdmin
        .from('products')
        .update({
          status: 'archived',
          archived_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', id);
      if (updErr) {
        results.push({ id, name: p.name, ok: false, error: updErr.message });
        continue;
      }
      logAudit({
        actorEmail: req.user?.email,
        action: 'bulk_archive',
        entityType: 'product',
        entityId: id,
        details: { changes: [{ field: 'status', from: p.status, to: 'archived' }] },
      });
      results.push({ id, name: p.name, ok: true, message: 'Archived' });
    } else if (action === 'category') {
      const { error: updErr } = await supabaseAdmin
        .from('products')
        .update({ category_id: categoryId || null, updated_at: new Date().toISOString() })
        .eq('id', id);
      if (updErr) {
        results.push({ id, name: p.name, ok: false, error: updErr.message });
        continue;
      }
      logAudit({
        actorEmail: req.user?.email,
        action: 'bulk_category',
        entityType: 'product',
        entityId: id,
        details: { changes: [{ field: 'category_id', from: p.category_id, to: categoryId || null }] },
      });
      results.push({ id, name: p.name, ok: true, message: 'Category updated' });
    } else if (action === 'add_tag') {
      const existingTags = Array.isArray(p.tags) ? p.tags : [];
      const nextTags = existingTags.includes(trimmedTag) ? existingTags : [...existingTags, trimmedTag];
      const { error: updErr } = await supabaseAdmin
        .from('products')
        .update({ tags: nextTags, updated_at: new Date().toISOString() })
        .eq('id', id);
      if (updErr) {
        results.push({ id, name: p.name, ok: false, error: updErr.message });
        continue;
      }
      logAudit({
        actorEmail: req.user?.email,
        action: 'bulk_add_tag',
        entityType: 'product',
        entityId: id,
        details: { tag: trimmedTag },
      });
      results.push({ id, name: p.name, ok: true, message: `Tag "${trimmedTag}" added` });
    }
  }

  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;
  res.json({ results, succeeded, failed });
});

router.post('/import-csv', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { rows, dry_run: dryRun = true } = req.body || {};
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ error: 'rows array is required' });
  }

  const [{ data: categories, error: catErr }, { data: existingProducts, error: pErr }, { data: existingVariants, error: vErr }] =
    await Promise.all([
      supabaseAdmin.from('categories').select('id, name'),
      supabaseAdmin.from('products').select('id, slug, sku'),
      supabaseAdmin.from('product_variants').select('id, sku'),
    ]);

  if (catErr || pErr || vErr) {
    return res.status(500).json({ error: (catErr || pErr || vErr).message });
  }

  const categoryByName = new Map((categories || []).map((c) => [String(c.name).trim().toLowerCase(), c]));
  const dbSlugs = new Set((existingProducts || []).map((p) => String(p.slug || '').trim().toLowerCase()).filter(Boolean));
  const dbSkus = new Set([
    ...(existingProducts || []).map((p) => String(p.sku || '').trim().toLowerCase()).filter(Boolean),
    ...(existingVariants || []).map((v) => String(v.sku || '').trim().toLowerCase()).filter(Boolean),
  ]);

  const seenCsvSkus = new Set();
  const seenCsvSlugs = new Map();
  const rowResults = [];

  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i] || {};
    const errors = [];
    const name = String(r.product_name || r.name || '').trim();
    const slug = String(r.slug || '').trim().toLowerCase();
    const catName = String(r.category || '').trim();
    const cat = catName ? categoryByName.get(catName.toLowerCase()) : null;
    const status = String(r.status || 'draft').trim().toLowerCase() || 'draft';
    const basePrice = Number(r.base_price ?? 0);
    const productSku = String(r.product_sku || '').trim();
    const variantSku = String(r.variant_sku || r.sku || '').trim();
    const stockQty = Number(r.stock_quantity ?? 0);

    if (!name) errors.push('Missing product_name');
    if (!slug) errors.push('Missing slug');
    if (!catName || !cat) errors.push(`Missing or unknown category "${catName}"`);
    if (!['draft', 'active', 'archived'].includes(status)) errors.push(`Invalid status "${status}"`);
    if (Number.isNaN(basePrice) || basePrice < 0) errors.push('Invalid base_price');
    if (Number.isNaN(stockQty) || stockQty < 0 || !Number.isInteger(stockQty)) {
      errors.push('stock_quantity must be a non-negative integer');
    }

    if (slug) {
      if (dbSlugs.has(slug)) errors.push(`Duplicate slug "${slug}" already exists in DB`);
      const prevSlugProduct = seenCsvSlugs.get(slug);
      if (prevSlugProduct && prevSlugProduct !== name) {
        errors.push(`Slug "${slug}" is shared by multiple product names in CSV`);
      } else {
        seenCsvSlugs.set(slug, name);
      }
    }

    if (productSku) {
      const k = productSku.toLowerCase();
      if (dbSkus.has(k)) errors.push(`Duplicate product SKU "${productSku}"`);
    }

    if (!variantSku) {
      errors.push('Missing variant_sku');
    } else {
      const vk = variantSku.toLowerCase();
      if (dbSkus.has(vk) || seenCsvSkus.has(vk)) {
        errors.push(`Duplicate SKU "${variantSku}"`);
      } else {
        seenCsvSkus.add(vk);
      }
    }

    if (status === 'active' && (!(basePrice > 0) || !cat || !variantSku)) {
      errors.push('Active product fails publish validation (price > 0, category, variant SKU)');
    }

    rowResults.push({
      row: i + 1,
      product_name: name || '—',
      slug: slug || '—',
      variant_sku: variantSku || '—',
      category: catName || '—',
      ok: errors.length === 0,
      errors,
    });
  }

  const errorCount = rowResults.filter((r) => !r.ok).length;
  const validCount = rowResults.length - errorCount;

  if (dryRun) {
    return res.json({ dry_run: true, valid_count: validCount, error_count: errorCount, rows: rowResults });
  }

  if (errorCount > 0) {
    return res.status(400).json({
      error: `CSV import aborted: ${errorCount} row${errorCount === 1 ? '' : 's'} have validation errors`,
      dry_run: false,
      valid_count: validCount,
      error_count: errorCount,
      rows: rowResults,
    });
  }

  // Group valid rows by slug to create each product with all its variants
  const groups = new Map();
  for (const r of rows) {
    const slug = String(r.slug || '').trim().toLowerCase();
    if (!groups.has(slug)) groups.set(slug, []);
    groups.get(slug).push(r);
  }

  const createdProducts = [];
  for (const [slug, groupRows] of groups.entries()) {
    const first = groupRows[0];
    const cat = categoryByName.get(String(first.category || '').trim().toLowerCase());
    const barcode = await generateUniqueBarcode();
    const productPayload = {
      name: String(first.product_name || first.name).trim(),
      slug,
      sku: first.product_sku ? String(first.product_sku).trim() : null,
      barcode,
      category_id: cat.id,
      status: String(first.status || 'draft').trim().toLowerCase() || 'draft',
      base_price: Number(first.base_price ?? 0),
      fabric_composition: first.fabric_composition ? String(first.fabric_composition).trim() : null,
      care_instructions: first.care_instructions ? String(first.care_instructions).trim() : null,
      description: first.description ? String(first.description).trim() : null,
    };

    const { data: created, error: createErr } = await supabaseAdmin
      .from('products')
      .insert(productPayload)
      .select()
      .single();
    if (createErr) return res.status(400).json({ error: createErr.message });

    const variantRows = [];
    const initialStocks = [];
    for (const vr of groupRows) {
      const vBarcode = await generateUniqueVariantBarcode();
      const qty = Math.max(0, Number(vr.stock_quantity ?? 0));
      initialStocks.push(qty);
      variantRows.push({
        product_id: created.id,
        sku: String(vr.variant_sku || vr.sku).trim(),
        barcode: vBarcode,
        size: vr.size ? String(vr.size).trim() : '',
        cup_size: vr.cup_size ? String(vr.cup_size).trim() : '',
        color: vr.color ? String(vr.color).trim() : '',
        price: vr.variant_price !== undefined && vr.variant_price !== '' ? Number(vr.variant_price) : productPayload.base_price,
        stock_quantity: 0,
      });
    }

    const { data: insertedVars, error: vInsErr } = await supabaseAdmin
      .from('product_variants')
      .insert(variantRows)
      .select();
    if (vInsErr) {
      await supabaseAdmin.from('products').delete().eq('id', created.id);
      return res.status(400).json({ error: vInsErr.message });
    }

    for (let i = 0; i < (insertedVars || []).length; i += 1) {
      if (initialStocks[i] > 0) {
        await adjustStock({
          variantId: insertedVars[i].id,
          delta: initialStocks[i],
          reason: 'manual_adjustment',
          note: 'Imported via CSV',
          actorId: req.user?.id,
          actorEmail: req.user?.email,
        });
      }
    }

    logAudit({
      actorEmail: req.user?.email,
      action: 'csv_import_product',
      entityType: 'product',
      entityId: created.id,
      details: { slug: created.slug, variants: variantRows.length },
    });
    createdProducts.push(created);
  }

  res.status(201).json({
    dry_run: false,
    imported_products: createdProducts.length,
    imported_variants: rows.length,
    rows: rowResults,
  });
});

router.get('/:id/history', requireAuth, requirePermission('products.view'), async (req, res) => {
  const [{ data: auditRows, error: auditErr }, { data: variantRows, error: varErr }] = await Promise.all([
    supabaseAdmin
      .from('audit_logs')
      .select('*')
      .eq('entity_type', 'product')
      .eq('entity_id', req.params.id)
      .order('created_at', { ascending: false })
      .limit(100),
    supabaseAdmin.from('product_variants').select('id, sku, size, color').eq('product_id', req.params.id),
  ]);

  if (auditErr) return res.status(500).json({ error: auditErr.message });
  if (varErr) return res.status(500).json({ error: varErr.message });

  const variantById = new Map((variantRows || []).map((v) => [v.id, v]));
  const variantIds = Array.from(variantById.keys());
  let stockEvents = [];

  if (variantIds.length > 0) {
    const [{ data: adjRows }, { data: usersData }] = await Promise.all([
      supabaseAdmin
        .from('inventory_adjustments')
        .select('*')
        .in('variant_id', variantIds)
        .order('created_at', { ascending: false })
        .limit(100),
      supabaseAdmin.auth.admin.listUsers().catch(() => ({ data: { users: [] } })),
    ]);
    const emailById = new Map((usersData?.users || []).map((u) => [u.id, u.email]));
    stockEvents = (adjRows || []).map((a) => {
      const v = variantById.get(a.variant_id);
      return {
        id: `stock-${a.id}`,
        source: 'inventory_ledger',
        action: 'stock_change',
        actor_email: a.created_by ? emailById.get(a.created_by) || null : null,
        created_at: a.created_at,
        summary: `Stock ${a.change_quantity > 0 ? '+' : ''}${a.change_quantity} on ${v?.sku || 'variant'} (${a.reason})`,
        details: { change_quantity: a.change_quantity, reason: a.reason, note: a.note, sku: v?.sku },
      };
    });
  }

  const auditEvents = (auditRows || []).map((a) => ({
    id: `audit-${a.id}`,
    source: 'audit_logs',
    action: a.action,
    actor_email: a.actor_email || null,
    created_at: a.created_at,
    summary: a.action.replace(/_/g, ' '),
    details: a.details || {},
  }));

  const events = [...auditEvents, ...stockEvents].sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  );

  res.json({ events });
});

router.post('/check-sku', requireAuth, requirePermission('products.view'), async (req, res) => {
  const productId = req.body?.product_id || null;
  const sku = typeof req.body?.sku === 'string' ? req.body.sku.trim() : '';
  const variants = Array.isArray(req.body?.variants)
    ? req.body.variants.map((v) => ({
        id: v?.id || null,
        sku: typeof v?.sku === 'string' ? v.sku.trim() : '',
      }))
    : null;

  const conflict = await validateProductAndVariantUniqueness({
    productId,
    product: sku ? { sku } : {},
    variants,
  });

  if (conflict) return res.status(conflict.status).json(conflict.body);
  res.json({ available: true });
});

router.get('/:id', requireAuth, requirePermission('products.view'), async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('products')
    .select(PRODUCT_SELECT)
    .eq('id', req.params.id)
    .single();

  if (error) return res.status(404).json({ error: error.message });
  res.json({ product: data });
});

router.post('/', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { variants, images, barcode: _ignoredBarcode, clear_images: _ignoredClear } = req.body;
  const product = pickAllowedProductFields(req.body);

  if (!product.name || !product.slug) {
    return res.status(400).json({ error: 'Product name and slug are required' });
  }

  const normalizedVariants = Array.isArray(variants) ? variants.map(normalizeVariantPayload) : [];

  const uniqueConflict = await validateProductAndVariantUniqueness({
    product,
    variants: normalizedVariants,
  });
  if (uniqueConflict) return res.status(uniqueConflict.status).json(uniqueConflict.body);

  const publishInvalid = validatePublishReadiness(product, normalizedVariants);
  if (publishInvalid) return res.status(publishInvalid.status).json(publishInvalid.body);

  // Barcode is always server-generated, never client-supplied
  product.barcode = await generateUniqueBarcode();

  if (Array.isArray(images) && images.length > 0) {
    const primary = images.find((img) => img.position === 'main') || images[0];
    if (primary && primary.url) product.image_url = primary.url;
  }

  const { data: created, error } = await supabaseAdmin.from('products').insert(product).select().single();
  if (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: error.message, code: 'DUPLICATE_SKU' });
    }
    return res.status(400).json({ error: error.message });
  }

  async function rollbackCreated() {
    await supabaseAdmin.from('products').delete().eq('id', created.id);
  }

  if (normalizedVariants.length > 0) {
    const rows = [];
    const initialStocks = [];
    for (const v of normalizedVariants) {
      const targetStock = Number(v.stock_quantity ?? 0);
      const { id: _dropId, stock_quantity: _dropStock, ...rest } = v;
      if (!rest.barcode) rest.barcode = await generateUniqueVariantBarcode();
      rows.push({ ...rest, stock_quantity: 0, product_id: created.id });
      initialStocks.push(targetStock);
    }

    const { data: insertedVariants, error: variantError } = await supabaseAdmin
      .from('product_variants')
      .insert(rows)
      .select();
    if (variantError) {
      await rollbackCreated();
      if (variantError.code === '23505') {
        return res.status(409).json({ error: variantError.message, code: 'DUPLICATE_SKU' });
      }
      return res.status(400).json({ error: variantError.message });
    }

    try {
      for (let i = 0; i < (insertedVariants || []).length; i++) {
        const qty = initialStocks[i];
        if (qty > 0) {
          await adjustStock({
            variantId: insertedVariants[i].id,
            delta: qty,
            reason: 'manual_adjustment',
            note: 'Initial stock on product creation',
            actorId: req.user.id,
            actorEmail: req.user.email,
          });
        }
      }
    } catch (adjErr) {
      await rollbackCreated();
      return res.status(adjErr.statusCode || 400).json({
        error: adjErr.message || 'Failed to record initial variant stock',
        code: adjErr.code,
      });
    }
  }

  if (Array.isArray(images) && images.length > 0) {
    const rows = images.map((img) => ({ ...img, product_id: created.id }));
    const { error: imageError } = await supabaseAdmin.from('product_images').insert(rows);
    if (imageError) {
      await rollbackCreated();
      return res.status(400).json({ error: imageError.message });
    }
  }

  logAudit({
    actorEmail: req.user.email,
    action: 'create',
    entityType: 'product',
    entityId: created.id,
    details: { name: created.name, sku: created.sku, status: created.status },
  });

  res.status(201).json({ product: created });
});

router.put('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { variants, images, barcode: _ignoredBarcode, clear_images: clearImages } = req.body;
  const product = pickAllowedProductFields(req.body);

  const { data: before, error: beforeErr } = await supabaseAdmin
    .from('products')
    .select('*, product_variants(*)')
    .eq('id', req.params.id)
    .single();

  if (beforeErr || !before) {
    return res.status(404).json({ error: 'Product not found' });
  }

  const normalizedVariants = Array.isArray(variants) ? variants.map(normalizeVariantPayload) : null;

  const uniqueConflict = await validateProductAndVariantUniqueness({
    productId: req.params.id,
    product,
    variants: normalizedVariants,
  });
  if (uniqueConflict) return res.status(uniqueConflict.status).json(uniqueConflict.body);

  const effectiveProduct = { ...before, ...product };
  const effectiveVariants = normalizedVariants ?? before.product_variants ?? [];
  const publishInvalid = validatePublishReadiness(effectiveProduct, effectiveVariants);
  if (publishInvalid) return res.status(publishInvalid.status).json(publishInvalid.body);

  // Barcode is immutable once assigned. Only generate if missing.
  if (!before.barcode) {
    product.barcode = await generateUniqueBarcode();
  }

  // ── Gallery preservation guard ──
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

  if (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: error.message, code: 'DUPLICATE_SKU' });
    }
    return res.status(400).json({ error: error.message });
  }

  if (product.base_price !== undefined && Number(before.base_price) !== Number(product.base_price)) {
    logAudit({
      actorEmail: req.user.email,
      action: 'price_change',
      entityType: 'product',
      entityId: req.params.id,
      details: { name: before.name, old_price: before.base_price, new_price: product.base_price },
    });
  }

  if (Array.isArray(normalizedVariants)) {
    const existingVariants = before.product_variants || [];
    const existingById = new Map(existingVariants.map((v) => [v.id, v]));
    const variantKey = (v) => `${v.size || ''}|${v.color || ''}|${v.cup_size || ''}`;
    const existingByKey = new Map(existingVariants.map((v) => [variantKey(v), v]));

    const matchedIds = new Set();
    const matchedByIndex = new Array(normalizedVariants.length).fill(null);
    const toUpdate = [];
    const stockDeltas = [];
    const toInsert = [];

    // Pass 1: Match submitted variants carrying an existing UUID first so an id-less
    // variant earlier in the array can never steal an existing variant via fallback.
    for (let i = 0; i < normalizedVariants.length; i++) {
      const v = normalizedVariants[i];
      if (v.id) {
        const existing = existingById.get(v.id);
        if (existing && !matchedIds.has(existing.id)) {
          matchedIds.add(existing.id);
          matchedByIndex[i] = existing;
        }
      }
    }

    // Pass 2: Fall back to size|color|cup_size only for variants not matched in Pass 1.
    for (let i = 0; i < normalizedVariants.length; i++) {
      if (matchedByIndex[i]) continue;
      const fallback = existingByKey.get(variantKey(normalizedVariants[i]));
      if (fallback && !matchedIds.has(fallback.id)) {
        matchedIds.add(fallback.id);
        matchedByIndex[i] = fallback;
      }
    }

    for (let i = 0; i < normalizedVariants.length; i++) {
      const v = normalizedVariants[i];
      const existing = matchedByIndex[i];

      if (existing) {
        const { id: _ignoredId, stock_quantity: submittedStock, ...rest } = v;
        if (!rest.barcode) rest.barcode = existing.barcode || (await generateUniqueVariantBarcode());
        // Preserve stock_quantity on upsert — route any stock change through adjustStock()
        toUpdate.push({
          ...rest,
          id: existing.id,
          product_id: req.params.id,
          stock_quantity: existing.stock_quantity,
          updated_at: new Date().toISOString(),
        });

        if (submittedStock !== undefined && Number(submittedStock) !== Number(existing.stock_quantity)) {
          stockDeltas.push({
            variantId: existing.id,
            delta: Number(submittedStock) - Number(existing.stock_quantity),
          });
        }
      } else {
        const initialStock = Number(v.stock_quantity ?? 0);
        const { id: _dropId, stock_quantity: _dropStock, ...rest } = v;
        if (!rest.barcode) rest.barcode = await generateUniqueVariantBarcode();
        toInsert.push({ row: { ...rest, stock_quantity: 0, product_id: req.params.id }, initialStock });
      }
    }

    const idsToDelete = existingVariants.filter((v) => !matchedIds.has(v.id)).map((v) => v.id);

    if (idsToDelete.length > 0) {
      const { error: delVarErr } = await supabaseAdmin.from('product_variants').delete().in('id', idsToDelete);
      if (delVarErr) return res.status(400).json({ error: delVarErr.message });
    }
    if (toUpdate.length > 0) {
      const { error: updateError } = await supabaseAdmin.from('product_variants').upsert(toUpdate);
      if (updateError) {
        if (updateError.code === '23505') {
          return res.status(409).json({ error: updateError.message, code: 'DUPLICATE_SKU' });
        }
        return res.status(400).json({ error: updateError.message });
      }
    }
    if (toInsert.length > 0) {
      const { data: insertedRows, error: insertError } = await supabaseAdmin
        .from('product_variants')
        .insert(toInsert.map((item) => item.row))
        .select();
      if (insertError) {
        if (insertError.code === '23505') {
          return res.status(409).json({ error: insertError.message, code: 'DUPLICATE_SKU' });
        }
        return res.status(400).json({ error: insertError.message });
      }
      for (let i = 0; i < (insertedRows || []).length; i++) {
        const qty = toInsert[i].initialStock;
        if (qty > 0) {
          stockDeltas.push({ variantId: insertedRows[i].id, delta: qty, note: 'Initial stock on new variant' });
        }
      }
    }

    // Apply stock edits via atomic inventory ledger so ledger sums always match stock_quantity
    for (const s of stockDeltas) {
      try {
        await adjustStock({
          variantId: s.variantId,
          delta: s.delta,
          reason: 'manual_adjustment',
          note: s.note || 'Updated in product editor',
          actorId: req.user.id,
          actorEmail: req.user.email,
        });
      } catch (adjErr) {
        return res.status(adjErr.statusCode || 400).json({ error: adjErr.message, code: adjErr.code });
      }
    }
  }

  if (replaceImages) {
    const { error: deleteError } = await supabaseAdmin.from('product_images').delete().eq('product_id', req.params.id);
    if (deleteError) return res.status(400).json({ error: deleteError.message });

    if (images.length > 0) {
      const rows = images.map((img) => ({ ...img, product_id: req.params.id }));
      const { error: insertImageError } = await supabaseAdmin.from('product_images').insert(rows);
      if (insertImageError) return res.status(400).json({ error: insertImageError.message });
    }
  }

  const fieldChanges = [];
  if (Number(before.base_price) !== Number(updated.base_price)) {
    fieldChanges.push({ field: 'price', from: before.base_price, to: updated.base_price });
  }
  if (before.status !== updated.status) {
    fieldChanges.push({ field: 'status', from: before.status, to: updated.status });
  }
  if ((before.sku || null) !== (updated.sku || null)) {
    fieldChanges.push({ field: 'sku', from: before.sku || null, to: updated.sku || null });
  }
  if (Array.isArray(normalizedVariants)) {
    const beforeVarsById = new Map((before.product_variants || []).map((v) => [v.id, v]));
    for (const v of normalizedVariants) {
      const prev = v.id ? beforeVarsById.get(v.id) : null;
      if (!prev) {
        fieldChanges.push({ field: 'variant_added', from: null, to: v.sku || 'variant' });
      } else {
        if ((prev.sku || null) !== (v.sku || null)) {
          fieldChanges.push({ field: 'variant_sku', from: prev.sku, to: v.sku });
        }
        if (Number(prev.price) !== Number(v.price)) {
          fieldChanges.push({ field: 'variant_price', from: prev.price, to: v.price, sku: v.sku });
        }
      }
    }
  }

  logAudit({
    actorEmail: req.user?.email,
    action: 'update_product',
    entityType: 'product',
    entityId: req.params.id,
    details: { name: updated.name, changes: fieldChanges },
  });

  res.json({ product: updated });
});

// Safe archive / merge-into-canonical instead of destructive delete (preserves historical order_items)
router.post('/:id/archive', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const targetId = req.params.id;
  const mergedIntoId = req.body?.merged_into_product_id || null;

  if (mergedIntoId && mergedIntoId === targetId) {
    return res.status(400).json({ error: 'A product cannot be merged into itself' });
  }

  if (mergedIntoId) {
    const { data: canonical } = await supabaseAdmin.from('products').select('id').eq('id', mergedIntoId).maybeSingle();
    if (!canonical) return res.status(404).json({ error: 'Canonical target product not found' });
  }

  const { data: archived, error } = await supabaseAdmin
    .from('products')
    .update({
      status: 'archived',
      archived_at: new Date().toISOString(),
      merged_into_product_id: mergedIntoId,
      updated_at: new Date().toISOString(),
    })
    .eq('id', targetId)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  logAudit({
    actorEmail: req.user.email,
    action: 'archive_product',
    entityType: 'product',
    entityId: targetId,
    details: { name: archived.name, merged_into_product_id: mergedIntoId },
  });

  res.json({ product: archived });
});

async function allocateUniqueSlug(baseSlug) {
  const normalizedBase = String(baseSlug || 'product').trim() || 'product';
  const { data, error } = await supabaseAdmin
    .from('products')
    .select('slug')
    .ilike('slug', `${escapeLike(normalizedBase)}%`);
  if (error) throw new Error(error.message);

  const taken = new Set((data || []).map((r) => String(r.slug || '').trim().toLowerCase()));
  if (!taken.has(normalizedBase.toLowerCase())) return normalizedBase;
  let counter = 2;
  while (taken.has(`${normalizedBase}-${counter}`.toLowerCase())) counter += 1;
  return `${normalizedBase}-${counter}`;
}

async function allocateUniqueSku(baseSku, sessionTaken) {
  const normalizedBase = String(baseSku || '').trim();
  if (!normalizedBase) return null;

  const [{ data: pRows, error: pErr }, { data: vRows, error: vErr }] = await Promise.all([
    supabaseAdmin.from('products').select('sku').ilike('sku', `${escapeLike(normalizedBase)}%`),
    supabaseAdmin.from('product_variants').select('sku').ilike('sku', `${escapeLike(normalizedBase)}%`),
  ]);
  if (pErr) throw new Error(pErr.message);
  if (vErr) throw new Error(vErr.message);

  for (const r of pRows || []) {
    if (r.sku) sessionTaken.add(String(r.sku).trim().toLowerCase());
  }
  for (const r of vRows || []) {
    if (r.sku) sessionTaken.add(String(r.sku).trim().toLowerCase());
  }

  let candidate = normalizedBase;
  let counter = 2;
  while (sessionTaken.has(candidate.toLowerCase())) {
    candidate = `${normalizedBase}-${counter}`;
    counter += 1;
  }
  sessionTaken.add(candidate.toLowerCase());
  return candidate;
}

router.post('/:id/duplicate', requireAuth, requirePermission('products.edit'), async (req, res) => {
  const { data: source, error: sourceErr } = await supabaseAdmin
    .from('products')
    .select(PRODUCT_SELECT)
    .eq('id', req.params.id)
    .single();

  if (sourceErr) {
    if (sourceErr.code === 'PGRST116') return res.status(404).json({ error: 'Product not found' });
    return res.status(500).json({ error: sourceErr.message });
  }
  if (!source) return res.status(404).json({ error: 'Product not found' });

  let uniqueSlug;
  let uniqueProductSku = null;
  const takenSkus = new Set();
  const draftVariants = [];

  try {
    uniqueSlug = await allocateUniqueSlug(`copy-of-${source.slug || 'product'}`);
    if (source.sku && String(source.sku).trim()) {
      uniqueProductSku = await allocateUniqueSku(`${String(source.sku).trim()}-COPY`, takenSkus);
    }

    for (const v of source.product_variants || []) {
      const normalized = normalizeVariantPayload(v);
      delete normalized.id;
      const variantSku =
        v.sku && String(v.sku).trim()
          ? await allocateUniqueSku(`${String(v.sku).trim()}-COPY`, takenSkus)
          : (v.sku ?? null);
      draftVariants.push({
        ...normalized,
        sku: variantSku,
        barcode: null,
        stock_quantity: 0,
        reserved_quantity: 0,
        inbound_quantity: 0,
        damaged_quantity: 0,
        quarantined_quantity: 0,
      });
    }
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to generate unique identifiers' });
  }

  const draftProduct = {
    ...pickAllowedProductFields(source),
    name: `Copy of ${source.name}`,
    slug: uniqueSlug,
    sku: uniqueProductSku,
    barcode: null,
    status: 'draft',
    archived_at: null,
    merged_into_product_id: null,
  };

  const uniquenessConflict = await validateProductAndVariantUniqueness({
    product: draftProduct,
    variants: draftVariants,
  });
  if (uniquenessConflict) {
    return res.status(uniquenessConflict.status).json(uniquenessConflict.body);
  }

  const { data: created, error: createError } = await supabaseAdmin
    .from('products')
    .insert(draftProduct)
    .select()
    .single();

  if (createError) return res.status(400).json({ error: createError.message });

  const rollbackCreated = async () => {
    await supabaseAdmin.from('product_images').delete().eq('product_id', created.id);
    await supabaseAdmin.from('product_variants').delete().eq('product_id', created.id);
    await supabaseAdmin.from('products').delete().eq('id', created.id);
  };

  if (draftVariants.length > 0) {
    const variantRows = draftVariants.map((v) => ({ ...v, product_id: created.id }));
    const { error: variantError } = await supabaseAdmin.from('product_variants').insert(variantRows);
    if (variantError) {
      await rollbackCreated();
      return res.status(400).json({ error: variantError.message });
    }
  }

  const sourceImages = Array.isArray(source.product_images) ? source.product_images : [];
  if (sourceImages.length > 0) {
    const imageRows = sourceImages.map((img) => {
      const { id: _id, product_id: _pid, created_at: _ca, ...rest } = img;
      return { ...rest, product_id: created.id };
    });
    const { error: imageError } = await supabaseAdmin.from('product_images').insert(imageRows);
    if (imageError) {
      await rollbackCreated();
      return res.status(400).json({ error: imageError.message });
    }
  }

  const { data: fullCreated } = await supabaseAdmin
    .from('products')
    .select(PRODUCT_SELECT)
    .eq('id', created.id)
    .maybeSingle();

  logAudit({
    actorEmail: req.user.email,
    action: 'duplicate_product',
    entityType: 'product',
    entityId: created.id,
    details: {
      source_product_id: source.id,
      name: created.name,
      slug: created.slug,
      sku: created.sku,
    },
  });

  res.status(201).json({ product: fullCreated || created });
});

router.delete('/:id', requireAuth, requirePermission('products.edit'), async (req, res) => {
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
