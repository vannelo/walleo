import { rateLimit } from 'express-rate-limit';

const handler = (_req: unknown, res: any) =>
  res.status(429).json({
    error: { code: 'RATE_LIMITED', message: 'Demasiadas solicitudes; intenta más tarde' },
  });

/** Límite global por IP. */
export const globalLimiter = rateLimit({
  windowMs: 60_000,
  limit: 100,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler,
});

/** Límite estricto para auth: mitiga fuerza bruta de credenciales. */
export const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler,
});
