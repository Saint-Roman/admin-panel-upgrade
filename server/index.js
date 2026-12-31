import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { apiLimiter, authLimiter, aiLimiter, publicWriteLimiter } from './middleware/rateLimit.js';
import authRoutes from './routes/auth.js';
import settingsRoutes from './routes/settings.js';
import categoriesRoutes from './routes/categories.js';
import productsRoutes from './routes/products.js';
import inventoryRoutes from './routes/inventory.js';
import ordersRoutes from './routes/orders.js';
import cmsRoutes from './routes/cms.js';
import customersRoutes from './routes/customers.js';
import returnsRoutes from './routes/returns.js';
import financeRoutes from './routes/finance.js';
import publicRoutes from './routes/public.js';
import dashboardRoutes from './routes/dashboard.js';
import couponsRoutes from './routes/coupons.js';
import reportsRoutes from './routes/reports.js';
import supportRoutes from './routes/support.js';
import notificationsRoutes from './routes/notifications.js';
import auditRoutes from './routes/audit.js';
import bannersRoutes from './routes/banners.js';
import testimonialsRoutes from './routes/testimonials.js';
import teamRoutes from './routes/team.js';
import influencersRoutes from './routes/influencers.js';
import marketingRoutes from './routes/marketing.js';
import shippingRoutes from './routes/shipping.js';
import crmRoutes from './routes/crm.js';
import aiRoutes from './routes/ai.js';
import uploadRoutes from './routes/upload.js';
import mediaRoutes from './routes/media.js';
import tagsRoutes from './routes/tags.js';
import reviewsRoutes from './routes/reviews.js';
import customerAccountRoutes from './routes/customer.js';
import whatsappRoutes from './routes/whatsapp.js';
import abandonedCartsRoutes from './routes/abandonedCarts.js';
import newsletterRoutes from './routes/newsletter.js';
// Member 1 routes
import paymentsRoutes from './routes/payments.js';
// Member 2 routes
import procurementRoutes from './routes/procurement.js';
import recentlyViewedRoutes from './routes/recentlyViewed.js';
import wishlistRoutes, { wishlistMergeRouter } from './routes/wishlist.js';
// Member 3 routes
import searchRoutes from './routes/search.js';
import communicationsRoutes from './routes/communications.js';
import { runScheduledReminders } from './lib/abandonedCarts.js';
import { checkDbHealth } from './config/db.js';
const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 4000;
const CORS_ORIGIN = (process.env.CORS_ORIGIN || 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const ALLOWED_ORIGINS = new Set([
  'https://admin-panel-upgrade-1.onrender.com',
  ...CORS_ORIGIN,
]);

// In development, browser-sync may pick any available port (3000, 3001, 3002, …).
// Instead of maintaining a fixed list, allow any localhost origin so CORS never
// silently breaks the storefront when a port shifts.
//
// In production, the Render static-site/service names actually assigned on deploy
// don't necessarily match the names in render.yaml (services created manually via
// the dashboard keep whatever name was typed in, e.g. "saint-roman-main-1" instead
// of "saint-roman-admin") — so an exact-match CORS_ORIGIN list silently breaks the
// moment a service is renamed. Any *.onrender.com subdomain starting with
// "saint-roman" is trusted the same way, on top of the explicit ALLOWED_ORIGINS set.
const isProduction = process.env.NODE_ENV === 'production';

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    const normalized = origin.trim().replace(/\/+$/, '');
    if (!isProduction && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized)) {
      return callback(null, true);
    }
    if (/^https:\/\/saint-roman[a-z0-9-]*\.onrender\.com$/.test(normalized)) {
      return callback(null, true);
    }
    if (ALLOWED_ORIGINS.has(normalized)) {
      return callback(null, true);
    }
    const err = new Error('Not allowed by CORS');
    err.status = 403;
    return callback(err);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Keep global JSON payload tight (1mb) while capturing req.rawBody for webhook HMAC verification.
// Base64 image uploads on /api/upload get a dedicated 25mb parser below.
const captureRawBody = (req, _res, buf) => { req.rawBody = buf; };
app.use('/api/upload', express.json({ limit: '25mb', verify: captureRawBody }));
app.use(express.json({ limit: '1mb', verify: captureRawBody }));

app.use('/api', apiLimiter);
app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
app.get('/api/health/db', async (req, res) => {
  const health = await checkDbHealth();
  res.status(health.ok ? 200 : 503).json({
    status: health.ok ? 'ok' : 'degraded',
    database: health.ok ? 'connected' : 'unreachable',
    ...(health.ok ? {} : { error: health.error }),
  });
});

app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/categories', categoriesRoutes);
app.use('/api/products', productsRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/cms', cmsRoutes);
app.use('/api/customers', customersRoutes);
app.use('/api/returns', returnsRoutes);
app.use('/api/finance', financeRoutes);
app.use('/api/public', (req, res, next) => (req.method === 'POST' ? publicWriteLimiter(req, res, next) : next()), publicRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/coupons', couponsRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/banners', bannersRoutes);
app.use('/api/testimonials', testimonialsRoutes);
app.use('/api/team', teamRoutes);
app.use('/api/influencers', influencersRoutes);
app.use('/api/marketing', marketingRoutes);
app.use('/api/shipping', shippingRoutes);
app.use('/api/crm', crmRoutes);
app.use('/api/ai', aiLimiter, aiRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/tags', tagsRoutes);
app.use('/api/reviews', reviewsRoutes);

// after the other app.use lines:
app.use('/api/customer', customerAccountRoutes);
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/abandoned-carts', abandonedCartsRoutes);
app.use('/api/newsletter', newsletterRoutes);
// Member 1 routes
app.use('/api/payments', paymentsRoutes);

// Member 2 routes (Catalogue / Procurement / Recently Viewed / Wishlist)
app.use('/api/procurement', procurementRoutes);
app.use('/api/recently-viewed', recentlyViewedRoutes);
app.use('/api/wishlist', wishlistRoutes);
app.use('/api/customer/wishlist/merge', wishlistMergeRouter);

// Member 3 routes (Global Search / WhatsApp & Email Communications)
app.use('/api/search', searchRoutes);
app.use('/api/communications', communicationsRoutes);
app.use((err, req, res, next) => {
  console.error(err);
  if (err.status === 403 && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Not allowed by CORS' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Image is too large. Please use a smaller file.' });
  }
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`Saint Roman admin API running on http://localhost:${PORT}`);
});

// Abandoned-cart reminder scheduler — checks every 30 minutes for carts idle 24h+ and sends a
// WhatsApp reminder (server/lib/abandonedCarts.js). No-ops entirely until WHATSAPP_TOKEN /
// WHATSAPP_PHONE_NUMBER_ID / WHATSAPP_ABANDONED_CART_TEMPLATE are all set.
// NOTE: this only fires while this process is actually running. A free-tier Render web service
// spins down after ~15 min idle and cold-starts on the next request, so this timer won't fire
// reliably there — an always-on paid plan, or an external cron hitting a dedicated endpoint,
// would be needed for this to behave like a real production scheduler.
const ABANDONED_CART_CHECK_INTERVAL_MS = 30 * 60 * 1000;
setInterval(() => {
  runScheduledReminders().catch((err) => console.error('Abandoned-cart scheduler run failed:', err.message));
}, ABANDONED_CART_CHECK_INTERVAL_MS);
