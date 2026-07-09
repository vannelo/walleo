import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { pool } from '../db.js';
import { ApiError } from '../errors.js';

/**
 * Idempotencia para endpoints que mueven dinero.
 *
 * El cliente envía un header `Idempotency-Key` único por operación. La clave
 * se registra con INSERT ... ON CONFLICT DO NOTHING, de modo que dos requests
 * concurrentes con la misma clave se resuelven en el motor (unique index),
 * no en la aplicación:
 *
 *  - Primera vez  → se procesa y la respuesta queda almacenada.
 *  - Repetida     → se devuelve la respuesta almacenada (Idempotency-Replay: true)
 *                   sin volver a mover dinero.
 *  - Misma clave con body distinto → 422 (mal uso del cliente).
 *  - Repetida mientras la original sigue en vuelo → 409 (reintentar luego).
 *  - Los errores 5xx no se almacenan: el cliente puede reintentar con la misma clave.
 */
export function idempotency(req: Request, res: Response, next: NextFunction) {
  const clave = req.header('Idempotency-Key');
  if (!clave) {
    throw new ApiError(
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      'Este endpoint requiere el header Idempotency-Key',
    );
  }
  if (clave.length > 255) {
    throw new ApiError(400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key demasiado largo');
  }

  const endpoint = `${req.method} ${req.baseUrl}${req.path}`;
  const hash = createHash('sha256').update(JSON.stringify(req.body ?? {})).digest('hex');

  (async () => {
    const inserted = await pool.query(
      `INSERT INTO idempotency_keys (clave, usuario_id, endpoint, request_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (usuario_id, endpoint, clave) DO NOTHING
       RETURNING id`,
      [clave, req.user!.id, endpoint, hash],
    );

    if (inserted.rowCount === 0) {
      const { rows: [prev] } = await pool.query(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_keys
         WHERE usuario_id = $1 AND endpoint = $2 AND clave = $3`,
        [req.user!.id, endpoint, clave],
      );
      if (prev.request_hash !== hash) {
        throw new ApiError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'La Idempotency-Key ya fue usada con un payload distinto',
        );
      }
      if (prev.response_status === null) {
        throw new ApiError(
          409,
          'REQUEST_IN_PROGRESS',
          'La operación original sigue en proceso; reintenta más tarde',
        );
      }
      res.setHeader('Idempotency-Replay', 'true');
      res.status(prev.response_status).json(prev.response_body);
      return;
    }

    const keyId = inserted.rows[0].id;
    const originalJson = res.json.bind(res);
    res.json = (body: unknown) => {
      const status = res.statusCode;
      const persist =
        status < 500
          ? pool.query(
              `UPDATE idempotency_keys SET response_status = $1, response_body = $2 WHERE id = $3`,
              [status, JSON.stringify(body), keyId],
            )
          : // 5xx: liberar la clave para permitir el reintento
            pool.query(`DELETE FROM idempotency_keys WHERE id = $1`, [keyId]);
      persist.catch((err) => console.error('idempotency persist error:', err));
      return originalJson(body);
    };
    next();
  })().catch(next);
}
