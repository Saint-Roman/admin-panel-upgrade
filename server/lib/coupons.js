import { query } from '../config/db.js';

// Shared between the public /coupons/validate endpoint (used for the live preview while typing
// a code at checkout) and order creation (re-validated server-side, never trusts a client-supplied
// discount amount).
export async function validateCoupon(code, subtotal) {
  if (!code) return { valid: false, message: 'No coupon code provided' };

  let coupon = null;
  try {
    const { rows } = await query(
      'SELECT * FROM coupons WHERE code = $1 LIMIT 1',
      [code.toUpperCase().trim()]
    );
    coupon = rows[0] ?? null;
  } catch {
    return { valid: false, message: 'Invalid coupon code' };
  }

  if (!coupon) return { valid: false, message: 'Invalid coupon code' };
  if (!coupon.is_active) return { valid: false, message: 'This coupon is no longer active' };
  if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
    return { valid: false, message: 'This coupon has expired' };
  }
  if (coupon.usage_limit != null && Number(coupon.usage_count) >= Number(coupon.usage_limit)) {
    return { valid: false, message: 'This coupon has reached its usage limit' };
  }
  const minOrderValue = Number(coupon.min_order_value || 0);
  if (subtotal < minOrderValue) {
    return { valid: false, message: `Minimum order value for this coupon is ₹${minOrderValue}` };
  }

  let discount = 0;
  if (coupon.type === 'percentage') {
    discount = (subtotal * Number(coupon.value || 0)) / 100;
    if (coupon.max_discount != null) discount = Math.min(discount, Number(coupon.max_discount));
  } else if (coupon.type === 'flat') {
    discount = Number(coupon.value || 0);
  }
  // 'free_shipping' contributes 0 to the item discount — shipping is already free in this build,
  // so it's accepted as valid but has no numeric effect yet.
  discount = Math.min(discount, subtotal);

  return { valid: true, discount, coupon };
}
