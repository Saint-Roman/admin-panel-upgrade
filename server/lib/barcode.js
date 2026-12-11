import { supabaseAdmin } from '../config/supabase.js';

// Internal-only barcode, same idea as Myntra/Flipkart's own SKU barcodes — NOT a retail
// EAN/UPC (those have to be licensed from GS1). Format: ELR + 10 digits (products) or
// ELRV + 10 digits (variants), Code128-safe. Never exposed on the public API.
function randomDigits(length) {
  let out = '';
  for (let i = 0; i < length; i++) out += Math.floor(Math.random() * 10);
  return out;
}

async function isBarcodeUsed(candidate) {
  const [prodRes, varRes] = await Promise.all([
    supabaseAdmin.from('products').select('id').eq('barcode', candidate).maybeSingle(),
    supabaseAdmin.from('product_variants').select('id').eq('barcode', candidate).maybeSingle(),
  ]);
  if (prodRes.error) throw new Error(`Barcode uniqueness check failed (products): ${prodRes.error.message}`);
  if (varRes.error && !varRes.error.message?.includes('column product_variants.barcode does not exist')) {
    throw new Error(`Barcode uniqueness check failed (variants): ${varRes.error.message}`);
  }
  return Boolean(prodRes.data || varRes.data);
}

async function generateWithPrefix(prefix) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = `${prefix}${randomDigits(10)}`;
    if (!(await isBarcodeUsed(candidate))) return candidate;
  }
  throw new Error(`Could not generate a unique barcode (${prefix}) after 8 attempts`);
}

// Generates a product barcode guaranteed unique across both products and product_variants.
export async function generateUniqueBarcode() {
  return generateWithPrefix('ELR');
}

// Generates a variant-level barcode guaranteed unique across both products and product_variants.
export async function generateUniqueVariantBarcode() {
  return generateWithPrefix('ELRV');
}
