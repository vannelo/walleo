import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { ApiError } from '../errors.js';

export interface AuthUser {
  id: number;
  uuid: string;
  rol: 'cliente' | 'admin';
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signToken(user: AuthUser): string {
  return jwt.sign({ id: user.id, rol: user.rol }, config.jwtSecret, {
    subject: user.uuid,
    expiresIn: config.jwtExpiresIn as jwt.SignOptions['expiresIn'],
  });
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.header('Authorization');
  if (!header?.startsWith('Bearer ')) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Token de autenticación requerido');
  }
  try {
    const payload = jwt.verify(header.slice(7), config.jwtSecret) as jwt.JwtPayload;
    req.user = { id: payload.id, uuid: payload.sub!, rol: payload.rol };
    next();
  } catch {
    throw new ApiError(401, 'INVALID_TOKEN', 'Token inválido o expirado');
  }
}

export function requireRole(rol: AuthUser['rol']) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (req.user?.rol !== rol) {
      throw new ApiError(403, 'FORBIDDEN', 'No tienes permisos para esta operación');
    }
    next();
  };
}
