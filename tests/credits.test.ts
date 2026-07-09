import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { crearWalletConFondos, idem, loginAdmin, registrar } from './helpers.js';

const app = createApp();
afterAll(() => pool.end());

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function solicitarCredito(token: string, wallet: string, monto = 12000, plazo = 6) {
  const res = await request(app)
    .post('/api/v1/credits')
    .set(auth(token))
    .set('Idempotency-Key', idem())
    .send({ wallet_uuid: wallet, monto, plazo_meses: plazo, proposito: 'test' });
  expect(res.status).toBe(201);
  return res.body.credito.uuid as string;
}

describe('flujo de créditos', () => {
  it('solicita un crédito (queda en estado solicitado)', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token);
    const res = await request(app)
      .post('/api/v1/credits')
      .set(auth(token))
      .set('Idempotency-Key', idem())
      .send({ wallet_uuid: wallet, monto: 5000, plazo_meses: 12 });
    expect(res.status).toBe(201);
    expect(res.body.credito.estado).toBe('solicitado');
    expect(Number(res.body.credito.tasa_interes_anual)).toBeGreaterThan(0);
  });

  it('un cliente no puede aprobar créditos (403)', async () => {
    const { token } = await registrar(app);
    const wallet = await crearWalletConFondos(app, token);
    const credito = await solicitarCredito(token, wallet);
    const res = await request(app)
      .post(`/api/v1/credits/${credito}/approve`)
      .set(auth(token))
      .set('Idempotency-Key', idem())
      .send({});
    expect(res.status).toBe(403);
  });

  it('al aprobar: genera plan de pagos, desembolsa a la wallet y activa el crédito', async () => {
    const { token } = await registrar(app);
    const admin = await loginAdmin(app);
    const wallet = await crearWalletConFondos(app, token, '100.00');
    const credito = await solicitarCredito(token, wallet, 12000, 6);

    const res = await request(app)
      .post(`/api/v1/credits/${credito}/approve`)
      .set(auth(admin))
      .set('Idempotency-Key', idem())
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.credito.estado).toBe('activo');
    expect(res.body.plan_pagos).toHaveLength(6);

    // La suma del capital de las cuotas es exactamente el monto aprobado
    const capital = res.body.plan_pagos.reduce((s: number, q: any) => s + Number(q.capital), 0);
    expect(capital).toBeCloseTo(12000, 2);

    // Amortización francesa: cuota fija (la última puede variar centavos por el ajuste)
    const totales = res.body.plan_pagos.map((q: any) => Number(q.monto_total));
    for (const t of totales.slice(0, -1)) expect(t).toBe(totales[0]);
    expect(Math.abs(totales.at(-1) - totales[0])).toBeLessThan(1);

    // El desembolso quedó en la wallet
    const saldo = await request(app).get(`/api/v1/wallets/${wallet}`).set(auth(token));
    expect(saldo.body.wallet.balance).toBe('12100.00');
  });

  it('no se puede aprobar dos veces (409)', async () => {
    const { token } = await registrar(app);
    const admin = await loginAdmin(app);
    const wallet = await crearWalletConFondos(app, token);
    const credito = await solicitarCredito(token, wallet);

    await request(app)
      .post(`/api/v1/credits/${credito}/approve`)
      .set(auth(admin)).set('Idempotency-Key', idem()).send({});
    const otra = await request(app)
      .post(`/api/v1/credits/${credito}/approve`)
      .set(auth(admin)).set('Idempotency-Key', idem()).send({});
    expect(otra.status).toBe(409);
  });

  it('rechaza un crédito con motivo', async () => {
    const { token } = await registrar(app);
    const admin = await loginAdmin(app);
    const wallet = await crearWalletConFondos(app, token);
    const credito = await solicitarCredito(token, wallet);

    const res = await request(app)
      .post(`/api/v1/credits/${credito}/reject`)
      .set(auth(admin))
      .set('Idempotency-Key', idem())
      .send({ motivo: 'Capacidad de pago insuficiente' });
    expect(res.status).toBe(200);
    expect(res.body.credito.estado).toBe('rechazado');
    expect(res.body.credito.motivo_rechazo).toBeTruthy();
  });

  it('paga cuotas en orden y liquida el crédito con la última', async () => {
    const { token } = await registrar(app);
    const admin = await loginAdmin(app);
    const wallet = await crearWalletConFondos(app, token, '5000.00');
    const credito = await solicitarCredito(token, wallet, 3000, 3);

    await request(app)
      .post(`/api/v1/credits/${credito}/approve`)
      .set(auth(admin)).set('Idempotency-Key', idem()).send({});

    let estado = '';
    for (let n = 1; n <= 3; n++) {
      const pago = await request(app)
        .post(`/api/v1/credits/${credito}/payments`)
        .set(auth(token))
        .set('Idempotency-Key', idem())
        .send({ wallet_uuid: wallet });
      expect(pago.status).toBe(201);
      expect(pago.body.cuota_pagada.numero_cuota).toBe(n);
      estado = pago.body.estado_credito;
    }
    expect(estado).toBe('pagado');

    // No hay cuotas pendientes: otro pago debe fallar
    const extra = await request(app)
      .post(`/api/v1/credits/${credito}/payments`)
      .set(auth(token))
      .set('Idempotency-Key', idem())
      .send({ wallet_uuid: wallet });
    expect(extra.status).toBe(422);
  });

  it('los créditos de otros usuarios no son visibles (404)', async () => {
    const a = await registrar(app);
    const b = await registrar(app);
    const wallet = await crearWalletConFondos(app, a.token);
    const credito = await solicitarCredito(a.token, wallet);

    const res = await request(app)
      .get(`/api/v1/credits/${credito}`)
      .set(auth(b.token));
    expect(res.status).toBe(404);
  });
});
