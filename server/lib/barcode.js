import { query } from '../config/db.js';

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
    query('SELECT id FROM products WHERE barcode = $1 LIMIT 1', [candidate]),
    query('SELECT id FROM product_variants WHERE barcode = $1 LIMIT 1', [candidate]).catch((err) => {
      if (err.message?.includes('column "barcode" does not exist') || err.message?.includes('column product_variants.barcode does not exist')) {
        return { rows: [] };
      }
      throw new Error(`Barcode uniqueness check failed (variants): ${err.message}`);
    }),
  ]);
  return Boolean(prodRes.rows[0] || varRes.rows[0]);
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
