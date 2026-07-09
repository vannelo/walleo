import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';

export const PASSWORD = 'Password123!';

/** Registra un usuario nuevo y devuelve token + datos. */
export async function registrar(app: Express, extra: Record<string, unknown> = {}) {
  const email = `test-${randomUUID()}@example.com`;
  const res = await request(app).post('/api/v1/auth/register').send({
    email,
    password: PASSWORD,
    nombre: 'Test',
    apellido: 'User',
    ingreso_mensual: 30000,
    ...extra,
  });
  if (res.status !== 201) throw new Error(`registro falló: ${JSON.stringify(res.body)}`);
  return { token: res.body.token as string, usuario: res.body.usuario, email };
}

export async function loginAdmin(app: Express) {
  const res = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'admin@walleo.dev', password: PASSWORD });
  if (res.status !== 200) throw new Error(`login admin falló: ${JSON.stringify(res.body)}`);
  return res.body.token as string;
}

export async function crearWalletConFondos(app: Express, token: string, monto = '10000.00') {
  const wallet = await request(app)
    .post('/api/v1/wallets')
    .set('Authorization', `Bearer ${token}`)
    .send({ divisa: 'MXN' });
  const uuid = wallet.body.wallet.uuid as string;
  await request(app)
    .post('/api/v1/transactions/deposit')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', randomUUID())
    .send({ wallet_uuid: uuid, monto });
  return uuid;
}

export const idem = () => randomUUID();
