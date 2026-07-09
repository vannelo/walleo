# walleo — Wallet digital + Sistema de crédito

API REST para una plataforma financiera que combina wallet digital y créditos con plan de pagos, construida sobre **PostgreSQL** (funciones plpgsql, triggers, transacciones) y **Node.js + TypeScript** (Express 5).

## Stack

| Capa | Tecnología |
|---|---|
| Base de datos | PostgreSQL 16 (plpgsql, triggers, ENUMs, CHECK constraints) |
| API | Node.js 20+, TypeScript, Express 5 |
| Acceso a datos | `pg` (SQL directo, sin ORM — la lógica financiera vive en el motor) |
| Validación | Zod |
| Auth | JWT (`jsonwebtoken`) + bcrypt, roles `cliente`/`admin` |
| Seguridad HTTP | helmet, express-rate-limit |
| Tests | Vitest + Supertest (28 tests de integración) |

## Inicio rápido

```bash
pnpm install
pnpm db:up        # PostgreSQL en :5433 — crea esquema, funciones y seed automáticamente
pnpm dev          # API en http://localhost:3000

# Tests (usan una BD efímera separada en :5434)
pnpm db:test:up
pnpm test
```

Usuarios seed (password `Password123!`): `admin@walleo.dev` (admin), `maria@example.com`, `juan@example.com`, `sofia@example.com`, `carlos@example.com`, `lucia@example.com`.

## Estructura de entregables

| Ejercicio | Ubicación |
|---|---|
| 1. Esquema de BD | [`db/init/01-schema.sql`](db/init/01-schema.sql) · diagrama ER y justificación en [`docs/DATABASE.md`](docs/DATABASE.md) |
| 2. Consultas avanzadas | [`db/queries/`](db/queries/) (4 consultas comentadas) |
| 3. Funciones y triggers | [`db/init/02-functions.sql`](db/init/02-functions.sql) |
| 4. API REST | [`src/`](src/) · referencia en [`docs/API.md`](docs/API.md) |
| Colección Postman | [`postman/walleo.postman_collection.json`](postman/walleo.postman_collection.json) |
| Tests | [`tests/`](tests/) |

## Decisiones clave (resumen)

- **El dinero solo se mueve por `procesar_transaccion()`**: una función plpgsql que bloquea las wallets con `SELECT … FOR UPDATE` en orden ascendente de id (previene deadlocks), valida estado/divisa/fondos, registra en el ledger y actualiza balances — todo atómico.
- **Ledger append-only + balance materializado**: `transacciones` es la fuente de verdad; `wallets.balance` es una caché reconciliable (el seed lo demuestra). `CHECK (balance >= 0)` y el trigger `verificar_fondos_suficientes` son defensas adicionales a nivel motor.
- **Idempotencia real**: los endpoints que mueven dinero exigen `Idempotency-Key`. La clave se registra con `INSERT … ON CONFLICT DO NOTHING`, de modo que la concurrencia se resuelve en el índice único de PostgreSQL, no en la aplicación. Los replays devuelven la respuesta original (`Idempotency-Replay: true`).
- **Aprobación de crédito = un commit**: el trigger `trg_credito_aprobado` genera el plan de pagos (amortización francesa con ajuste de centavos en la última cuota) y desembolsa a la wallet en la misma transacción; si algo falla, la aprobación entera se revierte.
- **Montos como `NUMERIC`/string**: los montos viajan como texto del cliente a PostgreSQL; nunca pasan por floats de JavaScript.
- **Rendimiento**: índices parciales y compuestos alineados a los patrones de acceso, paginación keyset en historiales (estable y O(log n), sin `OFFSET`).

Detalle completo en [`docs/DATABASE.md`](docs/DATABASE.md).
