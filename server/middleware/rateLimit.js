import { rateLimit } from 'express-rate-limit';

const standardOptions = {
  standardHeaders: 'draft-7',
  legacyHeaders: false,
};

export const authLimiter = rateLimit({
  ...standardOptions,
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: { error: 'Too many authentication attempts. Please try again later.', code: 'RATE_LIMITED' },
});

export const publicWriteLimiter = rateLimit({
  ...standardOptions,
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: { error: 'Too many requests. Please try again shortly.', code: 'RATE_LIMITED' },
});

export const aiLimiter = rateLimit({
  ...standardOptions,
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: { error: 'AI rate limit reached. Please wait before generating again.', code: 'RATE_LIMITED' },
});

export const apiLimiter = rateLimit({
  ...standardOptions,
  windowMs: 15 * 60 * 1000,
  max: 600,
  message: { error: 'API rate limit exceeded.', code: 'RATE_LIMITED' },
});
