import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { ApiError } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';
import { idempotency } from '../middleware/idempotency.js';
import { validateBody } from '../middleware/validate.js';
import { walletDe } from './wallets.js';

export const transactionsRouter = Router();
transactionsRouter.use(requireAuth);

/**
 * Montos como string decimal ("150.00") o número: se validan a ≤ 2 decimales
 * y viajan a PostgreSQL como texto → NUMERIC, nunca como float de JS.
 */
const montoSchema = z
  .union([z.string(), z.number()])
  .transform((v) => String(v))
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v), 'Monto inválido: decimal positivo con máx. 2 decimales')
  .refine((v) => Number(v) > 0, 'El monto debe ser mayor a cero')
  .refine((v) => Number(v) <= 9_999_999_999_999.99, 'Monto fuera de rango');

const depositoRetiroSchema = z.object({
  wallet_uuid: z.string().uuid(),
  monto: montoSchema,
  descripcion: z.string().max(500).optional(),
});

const transferenciaSchema = z.object({
  wallet_origen_uuid: z.string().uuid(),
  wallet_destino_uuid: z.string().uuid(),
  monto: montoSchema,
  descripcion: z.string().max(500).optional(),
});

async function ejecutar(
  origenId: number | null,
  destinoId: number | null,
  monto: string,
  tipo: string,
  descripcion?: string,
) {
  return withTransaction(async (client) => {
    const { rows: [{ procesar_transaccion: txId }] } = await client.query(
      `SELECT procesar_transaccion($1, $2, $3, $4, $5)`,
      [origenId, destinoId, monto, tipo, descripcion ?? null],
    );
    const { rows: [tx] } = await client.query(
      `SELECT uuid, tipo, monto, estado, descripcion, creado_en FROM transacciones WHERE id = $1`,
      [txId],
    );
    return tx;
  });
}

transactionsRouter.post(
  '/deposit',
  validateBody(depositoRetiroSchema),
  idempotency,
  async (req, res) => {
    const wallet = await walletDe(req.body.wallet_uuid, req.user!);
    const tx = await ejecutar(null, wallet.id, req.body.monto, 'deposito', req.body.descripcion);
    res.status(201).json({ transaccion: tx });
  },
);

transactionsRouter.post(
  '/withdraw',
  validateBody(depositoRetiroSchema),
  idempotency,
  async (req, res) => {
    const wallet = await walletDe(req.body.wallet_uuid, req.user!);
    const tx = await ejecutar(wallet.id, null, req.body.monto, 'retiro', req.body.descripcion);
    res.status(201).json({ transaccion: tx });
  },
);

transactionsRouter.post(
  '/transfer',
  validateBody(transferenciaSchema),
  idempotency,
  async (req, res) => {
    // El origen debe ser del usuario autenticado; el destino puede ser de
    // cualquier usuario (es el caso de uso de una transferencia).
    const origen = await walletDe(req.body.wallet_origen_uuid, req.user!);

    const { rows: [destino] } = await pool.query(
      `SELECT id FROM wallets WHERE uuid = $1`,
      [req.body.wallet_destino_uuid],
    );
    if (!destino) throw new ApiError(404, 'WALLET_NOT_FOUND', 'La wallet destino no existe');

    const tx = await ejecutar(
      origen.id,
      destino.id,
      req.body.monto,
      'transferencia',
      req.body.descripcion,
    );
    res.status(201).json({ transaccion: tx });
  },
);

/** Consulta de una transacción por uuid (estado de la operación). */
transactionsRouter.get('/:uuid', async (req, res) => {
  const { rows: [tx] } = await pool.query(
    `SELECT t.uuid, t.tipo, t.monto, t.estado, t.descripcion, t.creado_en,
            wo.uuid AS wallet_origen_uuid, wd.uuid AS wallet_destino_uuid,
            wo.usuario_id AS origen_usuario, wd.usuario_id AS destino_usuario
     FROM transacciones t
     LEFT JOIN wallets wo ON wo.id = t.wallet_origen_id
     LEFT JOIN wallets wd ON wd.id = t.wallet_destino_id
     WHERE t.uuid = $1`,
    [req.params.uuid],
  );
  const esParte =
    tx && (tx.origen_usuario === req.user!.id || tx.destino_usuario === req.user!.id);
  if (!tx || (req.user!.rol !== 'admin' && !esParte)) {
    throw new ApiError(404, 'TRANSACTION_NOT_FOUND', 'La transacción no existe');
  }
  const { origen_usuario: _o, destino_usuario: _d, ...publica } = tx;
  res.json({ transaccion: publica });
});
