import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { crearWalletConFondos, idem, registrar } from './helpers.js';

const app = createApp();
afterAll(() => pool.end());

describe('wallets', () => {
  it('crea una wallet y consulta su saldo', async () => {
    const { token } = await registrar(app);
    const crear = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({ divisa: 'MXN' });
    expect(crear.status).toBe(201);
    expect(crear.body.wallet.balance).toBe('0.00');

    const saldo = await request(app)
      .get(`/api/v1/wallets/${crear.body.wallet.uuid}`)
      .set('Authorization', `Bearer ${token}`);
    expect(saldo.status).toBe(200);
    expect(saldo.body.wallet.divisa).toBe('MXN');
  });

  it('impide dos wallets de la misma divisa (409)', async () => {
    const { token } = await registrar(app);
    await request(app).post('/api/v1/wallets').set('Authorization', `Bearer ${token}`).send({ divisa: 'MXN' });
    const res = await request(app)
      .post('/api/v1/wallets')
      .set('Authorization', `Bearer ${token}`)
      .send({ divisa: 'MXN' });
    expect(res.status).toBe(409);
  });

  it('no expone wallets de otros usuarios (404, no 403)', async () => {
    const a = await registrar(app);
    const b = await registrar(app);
    const wallet = await crearWalletConFondos(app, a.token);

    const res = await request(app)
      .get(`/api/v1/wallets/${wallet}`)
      .set('Authorization', `Bearer ${b.token}`);
    expect(res.status).toBe(404);
  });

  it('pagina el historial con cursor keyset', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token, '5000.00');
    for (let i = 0; i < 4; i++) {
      await request(app)
        .post('/api/v1/transactions/deposit')
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', idem())
        .send({ wallet_uuid: wallet, monto: '100.00' });
    }

    const p1 = await request(app)
      .get(`/api/v1/wallets/${wallet}/transactions?limit=3`)
      .set('Authorization', `Bearer ${token}`);
    expect(p1.status).toBe(200);
    expect(p1.body.transacciones).toHaveLength(3);
    expect(p1.body.next_cursor).not.toBeNull();

    const p2 = await request(app)
      .get(`/api/v1/wallets/${wallet}/transactions?limit=3&cursor=${p1.body.next_cursor}`)
      .set('Authorization', `Bearer ${token}`);
    expect(p2.body.transacciones).toHaveLength(2); // 5 depósitos en total
    expect(p2.body.next_cursor).toBeNull();
  });
});
