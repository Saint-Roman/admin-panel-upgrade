import { fileURLToPath } from 'node:url';
import path from 'node:path';
import dotenv from 'dotenv';

// Load server/.env by absolute path before importing db.js (or modules that import db.js)
// so DATABASE_URL and TLS settings are available regardless of process.cwd().
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '../.env') });

const { pool, query } = await import('../config/db.js');
const { generateUniqueBarcode } = await import('../lib/barcode.js');

// One-time backfill for products created before the barcode feature existed.
// Run: node server/scripts/backfill-barcodes.js
// Safe to re-run — only touches rows where barcode is null.

try {
    const { rows: products } = await query(
        'SELECT id, name FROM products WHERE barcode IS NULL'
    );

    if (!products || products.length === 0) {
        console.log('No products missing a barcode. Nothing to do.');
    } else {
        console.log(`Backfilling barcodes for ${products.length} product(s)...`);

        for (const product of products) {
            try {
                const barcode = await generateUniqueBarcode();
                await query(
                    'UPDATE products SET barcode = $1 WHERE id = $2',
                    [barcode, product.id]
                );
                console.log(`  ✓ ${product.name} → ${barcode}`);
            } catch (updateError) {
                console.error(`  ✗ ${product.name} (${product.id}): ${updateError.message}`);
            }
        }

        console.log('Backfill complete.');
    }
} catch (error) {
    console.error('Failed to fetch products:', error.message);
    process.exitCode = 1;
} finally {
    await pool.end();
}