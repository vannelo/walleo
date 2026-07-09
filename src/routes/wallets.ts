import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { ApiError } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';

export const walletsRouter = Router();
walletsRouter.use(requireAuth);

/** Resuelve una wallet por uuid validando propiedad (admin ve todas). */
export async function walletDe(uuid: string, user: { id: number; rol: string }) {
  const { rows: [wallet] } = await pool.query(
    `SELECT w.*, u.uuid AS usuario_uuid
     FROM wallets w JOIN usuarios u ON u.id = w.usuario_id
     WHERE w.uuid = $1`,
    [uuid],
  );
  if (!wallet) throw new ApiError(404, 'WALLET_NOT_FOUND', 'La wallet no existe');
  if (user.rol !== 'admin' && wallet.usuario_id !== user.id) {
    // 404 (no 403): no revelar a un tercero que la wallet existe
    throw new ApiError(404, 'WALLET_NOT_FOUND', 'La wallet no existe');
  }
  return wallet;
}

const crearSchema = z.object({
  divisa: z.string().length(3).toUpperCase().default('MXN'),
});

walletsRouter.post('/', validateBody(crearSchema), async (req, res) => {
  const { rows: [wallet] } = await pool.query(
    `INSERT INTO wallets (usuario_id, divisa)
     VALUES ($1, $2)
     ON CONFLICT (usuario_id, divisa) DO NOTHING
     RETURNING uuid, divisa, balance, estado, creado_en`,
    [req.user!.id, req.body.divisa],
  );
  if (!wallet) {
    throw new ApiError(409, 'WALLET_EXISTS', `Ya tienes una wallet en ${req.body.divisa}`);
  }
  res.status(201).json({ wallet });
});

walletsRouter.get('/', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT uuid, divisa, balance, estado, creado_en
     FROM wallets WHERE usuario_id = $1 ORDER BY id`,
    [req.user!.id],
  );
  res.json({ wallets: rows });
});

walletsRouter.get('/:uuid', async (req, res) => {
  const w = await walletDe(req.params.uuid, req.user!);
  res.json({
    wallet: {
      uuid: w.uuid,
      divisa: w.divisa,
      balance: w.balance,
      estado: w.estado,
      creado_en: w.creado_en,
    },
  });
});

/**
 * Historial con paginación keyset (?cursor=<id>&limit=): estable bajo
 * inserciones concurrentes y O(log n) con los índices parciales
 * idx_tx_origen_fecha / idx_tx_destino_fecha — OFFSET degradaría linealmente.
 */
walletsRouter.get('/:uuid/transactions', async (req, res) => {
  const w = await walletDe(req.params.uuid, req.user!);
  const limit = Math.min(Number(req.query.limit) || 20, 100);
  const cursor = req.query.cursor ? Number(req.query.cursor) : null;

  const { rows } = await pool.query(
    `SELECT t.id, t.uuid, t.tipo, t.monto, t.estado, t.descripcion, t.creado_en,
            CASE WHEN t.wallet_origen_id = $1 THEN 'egreso' ELSE 'ingreso' END AS direccion
     FROM transacciones t
     WHERE (t.wallet_origen_id = $1 OR t.wallet_destino_id = $1)
       AND ($2::bigint IS NULL OR t.id < $2)
     ORDER BY t.id DESC
     LIMIT $3`,
    [w.id, cursor, limit + 1],
  );

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  res.json({
    transacciones: items.map(({ id, ...rest }) => rest),
    next_cursor: hasMore ? items[items.length - 1].id : null,
  });
});
