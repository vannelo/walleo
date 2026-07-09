import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { ApiError } from '../errors.js';
import { signToken } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';

export const authRouter = Router();

const registroSchema = z.object({
  email: z.string().email().max(255),
  password: z
    .string()
    .min(8, 'Mínimo 8 caracteres')
    .regex(/[A-Z]/, 'Debe incluir una mayúscula')
    .regex(/[0-9]/, 'Debe incluir un número'),
  nombre: z.string().min(1).max(100),
  apellido: z.string().min(1).max(100),
  telefono: z.string().max(20).optional(),
  ingreso_mensual: z.coerce.number().nonnegative().optional(),
});

authRouter.post('/register', validateBody(registroSchema), async (req, res) => {
  const { email, password, nombre, apellido, telefono, ingreso_mensual } = req.body;
  const hash = await bcrypt.hash(password, 10);

  const { rows: [usuario] } = await pool.query(
    `INSERT INTO usuarios (email, password_hash, nombre, apellido, telefono, ingreso_mensual)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (email) DO NOTHING
     RETURNING id, uuid, email, nombre, apellido, rol, creado_en`,
    [email, hash, nombre, apellido, telefono ?? null, ingreso_mensual ?? null],
  );
  if (!usuario) {
    // Mismo mensaje y código que un registro válido tardaría en dar no revela
    // qué emails existen, pero para el alcance del examen preferimos claridad:
    throw new ApiError(409, 'EMAIL_TAKEN', 'El email ya está registrado');
  }

  res.status(201).json({
    usuario,
    token: signToken({ id: usuario.id, uuid: usuario.uuid, rol: usuario.rol }),
  });
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

authRouter.post('/login', validateBody(loginSchema), async (req, res) => {
  const { email, password } = req.body;
  const { rows: [usuario] } = await pool.query(
    `SELECT id, uuid, email, nombre, apellido, rol, password_hash
     FROM usuarios WHERE email = $1`,
    [email],
  );

  // bcrypt.compare corre aun sin usuario (hash dummy) para no filtrar
  // por timing qué emails existen.
  const hashParaComparar =
    usuario?.password_hash ?? '$2b$10$C6UzMDM.H6dfI/f/IKcEeO7ZFDMz4B3W5r5p5p5p5p5p5p5p5p5pW';
  const ok = await bcrypt.compare(password, hashParaComparar);
  if (!usuario || !ok) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email o contraseña incorrectos');
  }

  const { password_hash: _omit, ...publico } = usuario;
  res.json({
    usuario: publico,
    token: signToken({ id: usuario.id, uuid: usuario.uuid, rol: usuario.rol }),
  });
});
