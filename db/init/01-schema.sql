-- ============================================================================
-- walleo — Wallet digital + Sistema de crédito
-- Ejercicio 1: Modelado de base de datos financiera
-- PostgreSQL 16
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS citext; -- emails case-insensitive a nivel motor

-- Tipos enumerados: restringen los estados posibles a nivel de motor,
-- imposible insertar un estado inválido.
CREATE TYPE rol_usuario AS ENUM ('cliente', 'admin');
CREATE TYPE estado_wallet AS ENUM ('activa', 'congelada', 'cerrada');
CREATE TYPE tipo_transaccion AS ENUM (
  'deposito',
  'retiro',
  'transferencia',
  'desembolso_credito',  -- el crédito aprobado entra a la wallet por el mismo ledger
  'pago_credito'         -- los pagos de cuotas salen de la wallet por el mismo ledger
);
CREATE TYPE estado_transaccion AS ENUM ('pendiente', 'completada', 'fallida', 'revertida');
CREATE TYPE estado_credito AS ENUM (
  'solicitado', 'aprobado', 'rechazado', 'activo', 'pagado', 'en_mora'
);
CREATE TYPE estado_cuota AS ENUM ('pendiente', 'pagada', 'vencida');

-- ----------------------------------------------------------------------------
-- Usuarios: información personal y crediticia
-- ----------------------------------------------------------------------------
CREATE TABLE usuarios (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  uuid             UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE, -- id público para la API
  email            CITEXT NOT NULL UNIQUE,
  password_hash    TEXT NOT NULL,                -- bcrypt; nunca se almacena la contraseña
  nombre           VARCHAR(100) NOT NULL,
  apellido         VARCHAR(100) NOT NULL,
  telefono         VARCHAR(20),
  rol              rol_usuario NOT NULL DEFAULT 'cliente',
  -- Información crediticia
  ingreso_mensual  NUMERIC(15,2) CHECK (ingreso_mensual >= 0),
  score_crediticio SMALLINT CHECK (score_crediticio BETWEEN 300 AND 850),
  creado_en        TIMESTAMPTZ NOT NULL DEFAULT now(),
  actualizado_en   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- Wallets: un usuario puede tener varias (una por divisa)
-- ----------------------------------------------------------------------------
CREATE TABLE wallets (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  uuid           UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  usuario_id     BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT,
  divisa         CHAR(3) NOT NULL DEFAULT 'MXN',
  -- El balance es una caché materializada del ledger (tabla transacciones).
  -- Solo se modifica dentro de procesar_transaccion(), bajo FOR UPDATE.
  balance        NUMERIC(15,2) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  estado         estado_wallet NOT NULL DEFAULT 'activa',
  creado_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (usuario_id, divisa)
);

-- ----------------------------------------------------------------------------
-- Transacciones: ledger append-only. Nunca se hace UPDATE del monto;
-- una reversión es una nueva transacción.
-- ----------------------------------------------------------------------------
CREATE TABLE transacciones (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  uuid               UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  tipo               tipo_transaccion NOT NULL,
  wallet_origen_id   BIGINT REFERENCES wallets(id) ON DELETE RESTRICT,
  wallet_destino_id  BIGINT REFERENCES wallets(id) ON DELETE RESTRICT,
  monto              NUMERIC(15,2) NOT NULL CHECK (monto > 0),
  estado             estado_transaccion NOT NULL DEFAULT 'completada',
  descripcion        TEXT,
  creado_en          TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Coherencia origen/destino según el tipo de movimiento:
  CONSTRAINT chk_direccion_por_tipo CHECK (
    (tipo IN ('deposito', 'desembolso_credito')
       AND wallet_origen_id IS NULL AND wallet_destino_id IS NOT NULL)
    OR
    (tipo IN ('retiro', 'pago_credito')
       AND wallet_origen_id IS NOT NULL AND wallet_destino_id IS NULL)
    OR
    (tipo = 'transferencia'
       AND wallet_origen_id IS NOT NULL AND wallet_destino_id IS NOT NULL
       AND wallet_origen_id <> wallet_destino_id)
  )
);

-- ----------------------------------------------------------------------------
-- Créditos: solicitud → aprobación/rechazo → activo → pagado / en_mora
-- ----------------------------------------------------------------------------
CREATE TABLE creditos (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  uuid                UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  usuario_id          BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE RESTRICT,
  wallet_id           BIGINT NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT, -- wallet de desembolso y cobro
  monto_solicitado    NUMERIC(15,2) NOT NULL CHECK (monto_solicitado > 0),
  monto_aprobado      NUMERIC(15,2) CHECK (monto_aprobado > 0),
  tasa_interes_anual  NUMERIC(5,2) NOT NULL CHECK (tasa_interes_anual >= 0), -- % anual
  plazo_meses         SMALLINT NOT NULL CHECK (plazo_meses BETWEEN 1 AND 120),
  proposito           TEXT,
  estado              estado_credito NOT NULL DEFAULT 'solicitado',
  motivo_rechazo      TEXT,
  aprobado_por        BIGINT REFERENCES usuarios(id),  -- admin que resolvió
  solicitado_en       TIMESTAMPTZ NOT NULL DEFAULT now(),
  resuelto_en         TIMESTAMPTZ,

  -- Un crédito aprobado/activo debe tener monto aprobado y quién lo aprobó.
  CONSTRAINT chk_aprobacion_completa CHECK (
    estado NOT IN ('aprobado', 'activo', 'pagado', 'en_mora')
    OR (monto_aprobado IS NOT NULL AND aprobado_por IS NOT NULL)
  )
);

-- ----------------------------------------------------------------------------
-- Cuotas (plan de pagos): generadas por generar_plan_pagos() al aprobar
-- ----------------------------------------------------------------------------
CREATE TABLE cuotas (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  credito_id        BIGINT NOT NULL REFERENCES creditos(id) ON DELETE RESTRICT,
  numero_cuota      SMALLINT NOT NULL CHECK (numero_cuota > 0),
  fecha_vencimiento DATE NOT NULL,
  capital           NUMERIC(15,2) NOT NULL CHECK (capital >= 0),
  interes           NUMERIC(15,2) NOT NULL CHECK (interes >= 0),
  monto_total       NUMERIC(15,2) NOT NULL CHECK (monto_total > 0),
  estado            estado_cuota NOT NULL DEFAULT 'pendiente',
  pagada_en         TIMESTAMPTZ,
  transaccion_id    BIGINT REFERENCES transacciones(id), -- trazabilidad del pago en el ledger
  UNIQUE (credito_id, numero_cuota)
);

-- ----------------------------------------------------------------------------
-- Idempotencia a nivel API: la clave única previene doble procesamiento
-- de la misma operación (reintentos de red, doble click, replays).
-- ----------------------------------------------------------------------------
CREATE TABLE idempotency_keys (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clave           VARCHAR(255) NOT NULL,
  usuario_id      BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  endpoint        VARCHAR(255) NOT NULL,
  request_hash    CHAR(64) NOT NULL,          -- SHA-256 del body: detecta reuso con payload distinto
  response_status SMALLINT,
  response_body   JSONB,
  creado_en       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (usuario_id, endpoint, clave)
);

-- ============================================================================
-- Índices (Rendimiento)
-- Los PK/UNIQUE ya crean índices; estos cubren los patrones de acceso reales.
-- ============================================================================

-- Historial de una wallet ordenado por fecha (paginación keyset):
CREATE INDEX idx_tx_origen_fecha  ON transacciones (wallet_origen_id, creado_en DESC)
  WHERE wallet_origen_id IS NOT NULL;
CREATE INDEX idx_tx_destino_fecha ON transacciones (wallet_destino_id, creado_en DESC)
  WHERE wallet_destino_id IS NOT NULL;

-- Reportes mensuales por tipo (Ejercicio 2.2):
CREATE INDEX idx_tx_fecha_tipo ON transacciones (creado_en, tipo) WHERE estado = 'completada';

-- Wallets por usuario (reporte de balances):
CREATE INDEX idx_wallets_usuario ON wallets (usuario_id);

-- Créditos por usuario y por estado (dashboard):
CREATE INDEX idx_creditos_usuario ON creditos (usuario_id);
CREATE INDEX idx_creditos_estado  ON creditos (estado);

-- Cuotas vencidas: índice parcial, solo indexa lo que el job de mora consulta.
CREATE INDEX idx_cuotas_pendientes ON cuotas (fecha_vencimiento)
  WHERE estado IN ('pendiente', 'vencida');
CREATE INDEX idx_cuotas_credito ON cuotas (credito_id);

-- Limpieza periódica de claves de idempotencia (TTL por job externo):
CREATE INDEX idx_idem_creado ON idempotency_keys (creado_en);

-- ============================================================================
-- Trigger genérico de actualizado_en
-- ============================================================================
CREATE OR REPLACE FUNCTION touch_actualizado_en()
RETURNS TRIGGER AS $$
BEGIN
  NEW.actualizado_en = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_usuarios_touch BEFORE UPDATE ON usuarios
  FOR EACH ROW EXECUTE FUNCTION touch_actualizado_en();
CREATE TRIGGER trg_wallets_touch BEFORE UPDATE ON wallets
  FOR EACH ROW EXECUTE FUNCTION touch_actualizado_en();
