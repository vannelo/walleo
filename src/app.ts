import express from 'express';
import helmet from 'helmet';
import { pool } from './db.js';
import { errorHandler, notFound } from './middleware/error-handler.js';
import { authLimiter, globalLimiter } from './middleware/rate-limit.js';
import { authRouter } from './routes/auth.js';
import { creditsRouter } from './routes/credits.js';
import { transactionsRouter } from './routes/transactions.js';
import { walletsRouter } from './routes/wallets.js';

export function createApp() {
  const app = express();

  app.use(helmet());
  app.use(express.json({ limit: '100kb' }));
  app.use(globalLimiter);

  app.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', db: 'ok' });
    } catch {
      res.status(503).json({ status: 'degraded', db: 'unreachable' });
    }
  });

  app.use('/api/v1/auth', authLimiter, authRouter);
  app.use('/api/v1/wallets', walletsRouter);
  app.use('/api/v1/transactions', transactionsRouter);
  app.use('/api/v1/credits', creditsRouter);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
