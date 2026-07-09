import type { NextFunction, Request, Response } from 'express';
import type { ZodType } from 'zod';
import { ApiError } from '../errors.js';

/** Valida y normaliza req.body contra un esquema Zod. */
export function validateBody(schema: ZodType) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Datos de entrada inválidos',
        result.error.issues.map((i) => ({ campo: i.path.join('.'), error: i.message })),
      );
    }
    req.body = result.data;
    next();
  };
}
