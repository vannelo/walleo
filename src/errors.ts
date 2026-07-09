export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

/** Errores de negocio lanzados por las funciones plpgsql → HTTP */
export function fromPgError(err: unknown): ApiError | null {
  const e = err as { code?: string; message?: string; constraint?: string };
  if (!e?.code) return null;

  if (e.code === 'P0001') {
    // RAISE EXCEPTION de las funciones de negocio
    if (e.message?.includes('Fondos insuficientes')) {
      return new ApiError(422, 'INSUFFICIENT_FUNDS', e.message);
    }
    return new ApiError(422, 'BUSINESS_RULE_VIOLATION', e.message ?? 'Operación rechazada');
  }
  if (e.code === '23505') {
    return new ApiError(409, 'CONFLICT', 'El recurso ya existe', { constraint: e.constraint });
  }
  if (e.code === '23514' || e.code === '22P02' || e.code === '23503') {
    return new ApiError(400, 'INVALID_DATA', e.message ?? 'Datos inválidos');
  }
  return null;
}
