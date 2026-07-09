import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/db.js';
import { PASSWORD, registrar } from './helpers.js';

const app = createApp();
afterAll(() => pool.end());

describe('POST /api/v1/auth/register', () => {
  it('registra un usuario y devuelve token', async () => {
    const res = await request(app).post('/api/v1/auth/register').send({
      email: `nuevo-${Date.now()}@example.com`,
      password: PASSWORD,
      nombre: 'Ana',
      apellido: 'Prueba',
    });
    expect(res.status).toBe(201);
    expect(res.body.token).toBeTruthy();
    expect(res.body.usuario.rol).toBe('cliente');
    expect(res.body.usuario.password_hash).toBeUndefined();
  });

  it('rechaza email duplicado con 409', async () => {
    const { email } = await registrar(app);
    const res = await request(app).post('/api/v1/auth/register').send({
      email,
      password: PASSWORD,
      nombre: 'Otro',
      apellido: 'Usuario',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('rechaza contraseña débil con 400 y detalle de validación', async () => {
    const res = await request(app).post('/api/v1/auth/register').send({
      email: `debil-${Date.now()}@example.com`,
      password: 'corta',
      nombre: 'Ana',
      apellido: 'Prueba',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.some((d: any) => d.campo === 'password')).toBe(true);
  });
});

describe('POST /api/v1/auth/login', () => {
  it('autentica credenciales válidas', async () => {
    const { email } = await registrar(app);
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
  });

  it('rechaza contraseña incorrecta con 401', async () => {
    const { email } = await registrar(app);
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: 'Incorrecta1!' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });
});

describe('protección de rutas', () => {
  it('rechaza requests sin token', async () => {
    const res = await request(app).get('/api/v1/wallets');
    expect(res.status).toBe(401);
  });

  it('rechaza token inválido', async () => {
    const res = await request(app)
      .get('/api/v1/wallets')
      .set('Authorization', 'Bearer no-es-un-jwt');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });
});
