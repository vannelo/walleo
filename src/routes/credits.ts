import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { ApiError } from '../errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { idempotency } from '../middleware/idempotency.js';
import { validateBody } from '../middleware/validate.js';
import { walletDe } from './wallets.js';

export const creditsRouter = Router();
creditsRouter.use(requireAuth);

const CAMPOS_PUBLICOS = `
  c.uuid, c.monto_solicitado, c.monto_aprobado, c.tasa_interes_anual,
  c.plazo_meses, c.proposito, c.estado, c.motivo_rechazo,
  c.solicitado_en, c.resuelto_en`;

async function creditoDe(uuid: string, user: { id: number; rol: string }) {
  const { rows: [credito] } = await pool.query(
    `SELECT c.*, u.uuid AS usuario_uuid FROM creditos c
     JOIN usuarios u ON u.id = c.usuario_id WHERE c.uuid = $1`,
    [uuid],
  );
  if (!credito || (user.rol !== 'admin' && credito.usuario_id !== user.id)) {
    throw new ApiError(404, 'CREDIT_NOT_FOUND', 'El crédito no existe');
  }
  return credito;
}

// ----------------------------------------------------------------------------
// Solicitud (cliente)
// ----------------------------------------------------------------------------
const solicitudSchema = z.object({
  wallet_uuid: z.string().uuid(),
  monto: z.coerce.number().positive().max(9_999_999_999),
  plazo_meses: z.coerce.number().int().min(1).max(120),
  proposito: z.string().max(500).optional(),
});

creditsRouter.post('/', validateBody(solicitudSchema), idempotency, async (req, res) => {
  const wallet = await walletDe(req.body.wallet_uuid, req.user!);
  if (wallet.usuario_id !== req.user!.id) {
    throw new ApiError(400, 'INVALID_WALLET', 'El crédito debe desembolsarse a una wallet propia');
  }

  // Regla de negocio simple para el examen: la tasa se asigna por score.
  const { rows: [{ score_crediticio }] } = await pool.query(
    `SELECT score_crediticio FROM usuarios WHERE id = $1`,
    [req.user!.id],
  );
  const tasa = score_crediticio == null ? 36.0 : score_crediticio >= 750 ? 18.5 : score_crediticio >= 650 ? 24.0 : 32.0;

  const { rows: [credito] } = await pool.query(
    `INSERT INTO creditos (usuario_id, wallet_id, monto_solicitado, tasa_interes_anual, plazo_meses, proposito)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${CAMPOS_PUBLICOS.replaceAll('c.', '')}`,
    [req.user!.id, wallet.id, req.body.monto, tasa, req.body.plazo_meses, req.body.proposito ?? null],
  );
  res.status(201).json({ credito });
});

creditsRouter.get('/', async (req, res) => {
  const esAdmin = req.user!.rol === 'admin';
  const estado = typeof req.query.estado === 'string' ? req.query.estado : null;
  const { rows } = await pool.query(
    `SELECT ${CAMPOS_PUBLICOS}, u.email AS solicitante
     FROM creditos c JOIN usuarios u ON u.id = c.usuario_id
     WHERE ($1 OR c.usuario_id = $2)
       AND ($3::estado_credito IS NULL OR c.estado = $3::estado_credito)
     ORDER BY c.solicitado_en DESC`,
    [esAdmin, req.user!.id, estado],
  );
  res.json({ creditos: rows });
});

creditsRouter.get('/:uuid', async (req, res) => {
  const credito = await creditoDe(String(req.params.uuid), req.user!);
  const { rows: cuotas } = await pool.query(
    `SELECT numero_cuota, fecha_vencimiento, capital, interes, monto_total, estado, pagada_en
     FROM cuotas WHERE credito_id = $1 ORDER BY numero_cuota`,
    [credito.id],
  );
  const publico = Object.fromEntries(
    Object.entries(credito).filter(([k]) => !['id', 'usuario_id', 'wallet_id', 'aprobado_por'].includes(k)),
  );
  res.json({ credito: publico, plan_pagos: cuotas });
});

// ----------------------------------------------------------------------------
// Resolución (admin): aprobar dispara en un solo commit la generación del
// plan de pagos y el desembolso (triggers de la base de datos).
// ----------------------------------------------------------------------------
const aprobarSchema = z.object({
  monto_aprobado: z.coerce.number().positive().optional(), // default: lo solicitado
});

creditsRouter.post(
  '/:uuid/approve',
  requireRole('admin'),
  validateBody(aprobarSchema),
  idempotency,
  async (req, res) => {
    const credito = await creditoDe(String(req.params.uuid), req.user!);
    if (credito.estado !== 'solicitado') {
      throw new ApiError(409, 'INVALID_STATE', `El crédito ya fue resuelto (${credito.estado})`);
    }

    const resultado = await withTransaction(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE creditos
         SET estado = 'aprobado', monto_aprobado = $1, aprobado_por = $2
         WHERE id = $3 AND estado = 'solicitado'`, // guard: carrera entre dos admins
        [req.body.monto_aprobado ?? credito.monto_solicitado, req.user!.id, credito.id],
      );
      if (rowCount === 0) {
        throw new ApiError(409, 'INVALID_STATE', 'El crédito ya fue resuelto por otro admin');
      }
      const { rows: [c] } = await client.query(
        `SELECT ${CAMPOS_PUBLICOS} FROM creditos c WHERE c.id = $1`,
        [credito.id],
      );
      const { rows: cuotas } = await client.query(
        `SELECT numero_cuota, fecha_vencimiento, capital, interes, monto_total, estado
         FROM cuotas WHERE credito_id = $1 ORDER BY numero_cuota`,
        [credito.id],
      );
      return { credito: c, plan_pagos: cuotas };
    });

    res.json(resultado);
  },
);

const rechazarSchema = z.object({
  motivo: z.string().min(1).max(500),
});

creditsRouter.post(
  '/:uuid/reject',
  requireRole('admin'),
  validateBody(rechazarSchema),
  idempotency,
  async (req, res) => {
    const credito = await creditoDe(String(req.params.uuid), req.user!);
    const { rows: [c] } = await pool.query(
      `UPDATE creditos c
       SET estado = 'rechazado', motivo_rechazo = $1, aprobado_por = $2, resuelto_en = now()
       WHERE id = $3 AND estado = 'solicitado'
       RETURNING ${CAMPOS_PUBLICOS.replaceAll('c.', '')}`,
      [req.body.motivo, req.user!.id, credito.id],
    );
    if (!c) {
      throw new ApiError(409, 'INVALID_STATE', `El crédito ya fue resuelto (${credito.estado})`);
    }
    res.json({ credito: c });
  },
);

// ----------------------------------------------------------------------------
// Pago de cuota (cliente): pagar_cuota() debita la wallet por el ledger,
// marca la cuota y cierra el crédito si fue la última — todo atómico.
// ----------------------------------------------------------------------------
const pagoSchema = z.object({
  wallet_uuid: z.string().uuid(),
});

creditsRouter.post('/:uuid/payments', validateBody(pagoSchema), idempotency, async (req, res) => {
  const credito = await creditoDe(String(req.params.uuid), req.user!);
  if (credito.usuario_id !== req.user!.id) {
    throw new ApiError(403, 'FORBIDDEN', 'Solo el titular puede pagar su crédito');
  }
  const wallet = await walletDe(req.body.wallet_uuid, req.user!);

  const resultado = await withTransaction(async (client) => {
    // En FROM (no `SELECT (f()).*`): la expansión de compuestos en el SELECT
    // list evalúa la función una vez POR COLUMNA y pagaría varias cuotas.
    const { rows: [cuota] } = await client.query(
      `SELECT * FROM pagar_cuota($1, $2)`,
      [credito.id, wallet.id],
    );
    const { rows: [c] } = await client.query(
      `SELECT estado FROM creditos WHERE id = $1`,
      [credito.id],
    );
    return { cuota, estado_credito: c.estado };
  });

  res.status(201).json({
    cuota_pagada: {
      numero_cuota: resultado.cuota.numero_cuota,
      capital: resultado.cuota.capital,
      interes: resultado.cuota.interes,
      monto_total: resultado.cuota.monto_total,
      pagada_en: resultado.cuota.pagada_en,
    },
    estado_credito: resultado.estado_credito,
  });
});
