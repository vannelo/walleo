import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { crearWalletConFondos, idem, registrar } from './helpers.js';

const app = createApp();
afterAll(() => pool.end());

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('transacciones', () => {
  it('deposita y actualiza el balance', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token, '1500.50');
    const saldo = await request(app).get(`/api/v1/wallets/${wallet}`).set(auth(token));
    expect(saldo.body.wallet.balance).toBe('1500.50');
  });

  it('retira fondos disponibles', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token, '1000.00');
    const res = await request(app)
      .post('/api/v1/transactions/withdraw')
      .set(auth(token))
      .set('Idempotency-Key', idem())
      .send({ wallet_uuid: wallet, monto: '400.00' });
    expect(res.status).toBe(201);

    const saldo = await request(app).get(`/api/v1/wallets/${wallet}`).set(auth(token));
    expect(saldo.body.wallet.balance).toBe('600.00');
  });

  it('rechaza retiro con fondos insuficientes (422) sin tocar el balance', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token, '100.00');
    const res = await request(app)
      .post('/api/v1/transactions/withdraw')
      .set(auth(token))
      .set('Idempotency-Key', idem())
      .send({ wallet_uuid: wallet, monto: '100.01' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');

    const saldo = await request(app).get(`/api/v1/wallets/${wallet}`).set(auth(token));
    expect(saldo.body.wallet.balance).toBe('100.00');
  });

  it('transfiere entre usuarios y conserva la suma de balances', async () => {
    const a = await registrar(app);
    const b = await registrar(app);
    const wa = await crearWalletConFondos(app, a.token, '800.00');
    const wb = await crearWalletConFondos(app, b.token, '200.00');

    const res = await request(app)
      .post('/api/v1/transactions/transfer')
      .set(auth(a.token))
      .set('Idempotency-Key', idem())
      .send({ wallet_origen_uuid: wa, wallet_destino_uuid: wb, monto: '300.00' });
    expect(res.status).toBe(201);

    const sa = await request(app).get(`/api/v1/wallets/${wa}`).set(auth(a.token));
    const sb = await request(app).get(`/api/v1/wallets/${wb}`).set(auth(b.token));
    expect(sa.body.wallet.balance).toBe('500.00');
    expect(sb.body.wallet.balance).toBe('500.00');
  });

  it('impide transferir desde una wallet ajena', async () => {
    const a = await registrar(app);
    const b = await registrar(app);
    const wa = await crearWalletConFondos(app, a.token, '800.00');
    const wb = await crearWalletConFondos(app, b.token, '200.00');

    // b intenta mover el dinero de a
    const res = await request(app)
      .post('/api/v1/transactions/transfer')
      .set(auth(b.token))
      .set('Idempotency-Key', idem())
      .send({ wallet_origen_uuid: wa, wallet_destino_uuid: wb, monto: '300.00' });
    expect(res.status).toBe(404);
  });

  it('valida montos: negativos, cero y más de 2 decimales', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token);
    for (const monto of ['-5', '0', '10.123', 'abc']) {
      const res = await request(app)
        .post('/api/v1/transactions/deposit')
        .set(auth(token))
        .set('Idempotency-Key', idem())
        .send({ wallet_uuid: wallet, monto });
      expect(res.status, `monto=${monto}`).toBe(400);
    }
  });
});

describe('idempotencia', () => {
  it('exige el header Idempotency-Key', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token);
    const res = await request(app)
      .post('/api/v1/transactions/deposit')
      .set(auth(token))
      .send({ wallet_uuid: wallet, monto: '10.00' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('reintento con la misma clave no duplica el movimiento', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token, '0.01');
    const clave = idem();
    const body = { wallet_uuid: wallet, monto: '250.00' };

    const primera = await request(app)
      .post('/api/v1/transactions/deposit')
      .set(auth(token)).set('Idempotency-Key', clave).send(body);
    const replay = await request(app)
      .post('/api/v1/transactions/deposit')
      .set(auth(token)).set('Idempotency-Key', clave).send(body);

    expect(primera.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotency-replay']).toBe('true');
    expect(replay.body.transaccion.uuid).toBe(primera.body.transaccion.uuid);

    const saldo = await request(app).get(`/api/v1/wallets/${wallet}`).set(auth(token));
    expect(saldo.body.wallet.balance).toBe('250.01'); // un solo depósito
  });

  it('rechaza la misma clave con payload distinto (422)', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token);
    const clave = idem();

    await request(app)
      .post('/api/v1/transactions/deposit')
      .set(auth(token)).set('Idempotency-Key', clave)
      .send({ wallet_uuid: wallet, monto: '100.00' });
    const res = await request(app)
      .post('/api/v1/transactions/deposit')
      .set(auth(token)).set('Idempotency-Key', clave)
      .send({ wallet_uuid: wallet, monto: '999.00' });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('transferencias concurrentes con la misma clave mueven el dinero una sola vez', async () => {
    const a = await registrar(app);
    const b = await registrar(app);
    const wa = await crearWalletConFondos(app, a.token, '1000.00');
    const wb = await crearWalletConFondos(app, b.token, '0.01');
    const clave = idem();
    const body = { wallet_origen_uuid: wa, wallet_destino_uuid: wb, monto: '100.00' };

    const resultados = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/v1/transactions/transfer')
          .set(auth(a.token)).set('Idempotency-Key', clave).send(body),
      ),
    );

    // Cada request terminó en 201 (procesada/replay) o 409 (en vuelo)
    for (const r of resultados) expect([201, 409]).toContain(r.status);

    const sa = await request(app).get(`/api/v1/wallets/${wa}`).set(auth(a.token));
    expect(sa.body.wallet.balance).toBe('900.00'); // una sola transferencia
  });
});
