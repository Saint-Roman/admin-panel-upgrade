import { fileURLToPath } from 'node:url';
import path from 'node:path';
import dotenv from 'dotenv';

// Load server/.env by absolute path so this still works when run from outside server/
// (bare `dotenv/config` resolves relative to process.cwd(), not this file's location).
dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '../.env') });

const { pool, query } = await import('../config/db.js');

// One-time dummy-data seed so the new rating/review feature has something to show on products
// that don't have any real reviews yet. Only touches products with zero existing reviews, so
// it's safe to re-run — it will never duplicate reviews on a product that already has some
// (real or previously seeded).
// Run: node server/scripts/seed-dummy-reviews.js

const REVIEW_POOL = [
  { author_name: 'Priya Sharma', rating: 5, title: 'Amazing fit and comfort', body: 'Honestly one of the best purchases I\'ve made this year. The fabric feels premium and it fits true to size.' },
  { author_name: 'Ananya Iyer', rating: 5, title: 'Exceeded expectations', body: 'Was a bit skeptical ordering online but this fits perfectly and the quality is really good for the price.' },
  { author_name: 'Rhea Kapoor', rating: 4, title: 'Great quality', body: 'Really happy with this. Fabric is soft and comfortable for all-day wear. Only wish there were more colour options.' },
  { author_name: 'Sneha Reddy', rating: 4, title: 'Good value for money', body: 'Fits well and looks exactly like the pictures. Delivery was quick too.' },
  { author_name: 'Meera Nair', rating: 5, title: 'Perfect!', body: 'This is now my go-to. Comfortable, true to size, and the material holds up well after a few washes.' },
  { author_name: 'Kavya Menon', rating: 3, title: 'Decent, runs a little small', body: 'Product quality is fine but I\'d recommend sizing up. Otherwise comfortable enough for daily wear.' },
  { author_name: 'Ishita Verma', rating: 5, title: 'Loved it', body: 'Super comfortable and the stitching quality is great. Will definitely be ordering more colours.' },
  { author_name: 'Divya Pillai', rating: 4, title: 'Nice product', body: 'Good fit and fabric quality. Packaging was also neat. Would recommend.' },
  { author_name: 'Nikita Joshi', rating: 5, title: 'Worth every rupee', body: 'Fabric is breathable and the fit is exactly as described. No complaints at all.' },
  { author_name: 'Pooja Desai', rating: 4, title: 'Comfortable daily wear', body: 'Been wearing this for a few weeks now and it still holds shape well. Happy with the purchase.' },
  { author_name: 'Aarohi Singh', rating: 3, title: 'Okay for the price', body: 'It\'s decent but not exceptional. Fit is fine, fabric could be a touch softer.' },
  { author_name: 'Tanvi Rao', rating: 5, title: 'Highly recommend', body: 'This exceeded my expectations in every way — comfort, fit, and quality. Buying another one soon.' },
];

function pickRandomReviews(count) {
  const shuffled = [...REVIEW_POOL].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, count);
}

try {
  const { rows: products } = await query('SELECT id, name FROM products');

  if (!products || products.length === 0) {
    console.log('No products found. Nothing to seed.');
  } else {
    const { rows: existingReviews } = await query('SELECT DISTINCT product_id FROM product_reviews');
    const productsWithReviews = new Set((existingReviews || []).map((r) => r.product_id));
    const targets = products.filter((p) => !productsWithReviews.has(p.id));

    if (targets.length === 0) {
      console.log('Every product already has at least one review. Nothing to seed.');
    } else {
      console.log(`Seeding dummy reviews for ${targets.length} product(s) with no existing reviews...`);

      for (const product of targets) {
        const reviewCount = 3 + Math.floor(Math.random() * 4); // 3–6 reviews per product
        const rows = pickRandomReviews(reviewCount).map((r) => ({
          product_id: product.id,
          author_name: r.author_name,
          rating: r.rating,
          title: r.title,
          body: r.body,
          is_published: true,
        }));

        const values = [];
        const placeholders = rows.map((row) => {
          const base = values.length;
          values.push(row.product_id, row.author_name, row.rating, row.title, row.body, row.is_published);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
        });

        try {
          await query(
            `INSERT INTO product_reviews (product_id, author_name, rating, title, body, is_published)
             VALUES ${placeholders.join(', ')}`,
            values
          );
          console.log(`  ✓ ${product.name} → ${rows.length} review(s)`);
        } catch (insertError) {
          console.error(`  ✗ ${product.name} (${product.id}): ${insertError.message}`);
        }
      }

      console.log('Seed complete.');
    }
  }
} catch (error) {
  console.error('Seed failed:', error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
