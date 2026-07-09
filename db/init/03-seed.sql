-- ============================================================================
-- Seed: datos de demostración
--
-- Los movimientos históricos se insertan directamente al ledger con fechas
-- retroactivas (procesar_transaccion siempre usa now()), y al final los
-- balances se reconcilian desde el ledger — la misma operación que usaría
-- un job de auditoría para verificar que la caché de balance es consistente.
-- ============================================================================
CREATE EXTENSION IF NOT EXISTS pgcrypto; -- crypt()/gen_salt para hashes bcrypt

-- ----------------------------------------------------------------------------
-- Usuarios (password de todos: "Password123!")
-- ----------------------------------------------------------------------------
INSERT INTO usuarios (email, password_hash, nombre, apellido, rol, ingreso_mensual, score_crediticio) VALUES
  ('admin@walleo.dev',   crypt('Password123!', gen_salt('bf', 10)), 'Ada',    'Admin',     'admin',   NULL,     NULL),
  ('maria@example.com',  crypt('Password123!', gen_salt('bf', 10)), 'María',  'García',    'cliente', 45000.00, 780),
  ('juan@example.com',   crypt('Password123!', gen_salt('bf', 10)), 'Juan',   'Pérez',     'cliente', 32000.00, 690),
  ('sofia@example.com',  crypt('Password123!', gen_salt('bf', 10)), 'Sofía',  'Hernández', 'cliente', 58000.00, 810),
  ('carlos@example.com', crypt('Password123!', gen_salt('bf', 10)), 'Carlos', 'López',     'cliente', 25000.00, 610),
  ('lucia@example.com',  crypt('Password123!', gen_salt('bf', 10)), 'Lucía',  'Martínez',  'cliente', 39000.00, 725);

-- ----------------------------------------------------------------------------
-- Wallets: una MXN por cliente, más una USD para María
-- ----------------------------------------------------------------------------
INSERT INTO wallets (usuario_id, divisa)
SELECT id, 'MXN' FROM usuarios WHERE rol = 'cliente';

INSERT INTO wallets (usuario_id, divisa)
SELECT id, 'USD' FROM usuarios WHERE email = 'maria@example.com';

-- ----------------------------------------------------------------------------
-- Ledger histórico: 6 meses de depósitos, retiros y transferencias.
-- Se desactiva temporalmente el trigger de fondos porque los balances
-- todavía son 0; la reconciliación final los deja consistentes.
-- ----------------------------------------------------------------------------
ALTER TABLE transacciones DISABLE TRIGGER trg_verificar_fondos;

DO $$
DECLARE
  w RECORD;
  v_mes INTEGER;
  v_fecha TIMESTAMPTZ;
  v_wallets BIGINT[];
  v_destino BIGINT;
BEGIN
  SELECT array_agg(id ORDER BY id) INTO v_wallets FROM wallets WHERE divisa = 'MXN';

  FOR w IN SELECT id, row_number() OVER (ORDER BY id) AS pos FROM wallets WHERE divisa = 'MXN' LOOP
    FOR v_mes IN 0..5 LOOP  -- 0 = hace 5 meses ... 5 = mes actual
      v_fecha := date_trunc('month', now()) - interval '5 months'
                 + (v_mes || ' months')::interval
                 + ((3 + w.pos * 4) || ' days')::interval;

      -- Depósito quincenal (dos por mes, montos crecientes → la query de
      -- crecimiento mensual tiene algo que mostrar)
      INSERT INTO transacciones (tipo, wallet_destino_id, monto, descripcion, creado_en)
      VALUES ('deposito', w.id, 8000 + w.pos * 1500 + v_mes * 400, 'Depósito de nómina', v_fecha),
             ('deposito', w.id, 3000 + w.pos * 500  + v_mes * 150, 'Depósito quincena', v_fecha + interval '12 days');

      -- Retiro mensual
      INSERT INTO transacciones (tipo, wallet_origen_id, monto, descripcion, creado_en)
      VALUES ('retiro', w.id, 1500 + w.pos * 200 + v_mes * 100, 'Retiro en cajero', v_fecha + interval '5 days');

      -- Transferencia a la siguiente wallet (circular)
      v_destino := v_wallets[(w.pos % array_length(v_wallets, 1)) + 1];
      INSERT INTO transacciones (tipo, wallet_origen_id, wallet_destino_id, monto, descripcion, creado_en)
      VALUES ('transferencia', w.id, v_destino, 800 + v_mes * 120, 'Transferencia entre usuarios', v_fecha + interval '8 days');
    END LOOP;
  END LOOP;
END $$;

ALTER TABLE transacciones ENABLE TRIGGER trg_verificar_fondos;

-- Reconciliación: balance = suma del ledger (entradas - salidas)
WITH movimientos AS (
  SELECT wallet_destino_id AS wallet_id, monto
  FROM transacciones WHERE estado = 'completada' AND wallet_destino_id IS NOT NULL
  UNION ALL
  SELECT wallet_origen_id, -monto
  FROM transacciones WHERE estado = 'completada' AND wallet_origen_id IS NOT NULL
)
UPDATE wallets w
SET balance = t.total
FROM (SELECT wallet_id, sum(monto) AS total FROM movimientos GROUP BY wallet_id) t
WHERE w.id = t.wallet_id;

-- ----------------------------------------------------------------------------
-- Créditos en distintos estados (los flujos de aprobación pasan por los
-- triggers reales: generan plan de pagos y desembolso)
-- ----------------------------------------------------------------------------

-- 1) Solicitado (pendiente de revisión): Juan
INSERT INTO creditos (usuario_id, wallet_id, monto_solicitado, tasa_interes_anual, plazo_meses, proposito)
SELECT u.id, w.id, 20000, 24.00, 12, 'Compra de equipo de cómputo'
FROM usuarios u JOIN wallets w ON w.usuario_id = u.id AND w.divisa = 'MXN'
WHERE u.email = 'juan@example.com';

-- 2) Rechazado: Carlos (score bajo)
INSERT INTO creditos (usuario_id, wallet_id, monto_solicitado, tasa_interes_anual, plazo_meses, proposito, estado, motivo_rechazo, resuelto_en)
SELECT u.id, w.id, 50000, 32.00, 24, 'Consolidación de deudas', 'rechazado', 'Score crediticio insuficiente para el monto solicitado', now() - interval '2 months'
FROM usuarios u JOIN wallets w ON w.usuario_id = u.id AND w.divisa = 'MXN'
WHERE u.email = 'carlos@example.com';

-- 3) Activo: María — aprobación real vía trigger (plan de pagos + desembolso)
INSERT INTO creditos (usuario_id, wallet_id, monto_solicitado, tasa_interes_anual, plazo_meses, proposito)
SELECT u.id, w.id, 60000, 18.50, 12, 'Remodelación de vivienda'
FROM usuarios u JOIN wallets w ON w.usuario_id = u.id AND w.divisa = 'MXN'
WHERE u.email = 'maria@example.com';

UPDATE creditos c
SET estado = 'aprobado', monto_aprobado = 60000,
    aprobado_por = (SELECT id FROM usuarios WHERE rol = 'admin' LIMIT 1)
FROM usuarios u
WHERE c.usuario_id = u.id AND u.email = 'maria@example.com' AND c.estado = 'solicitado';

-- María paga sus primeras 2 cuotas (flujo real: debita su wallet por el ledger)
SELECT pagar_cuota(c.id, c.wallet_id)
FROM creditos c JOIN usuarios u ON u.id = c.usuario_id
WHERE u.email = 'maria@example.com' AND c.estado = 'activo';

SELECT pagar_cuota(c.id, c.wallet_id)
FROM creditos c JOIN usuarios u ON u.id = c.usuario_id
WHERE u.email = 'maria@example.com' AND c.estado = 'activo';

-- 4) Activo: Sofía
INSERT INTO creditos (usuario_id, wallet_id, monto_solicitado, tasa_interes_anual, plazo_meses, proposito)
SELECT u.id, w.id, 35000, 16.00, 6, 'Capital de trabajo'
FROM usuarios u JOIN wallets w ON w.usuario_id = u.id AND w.divisa = 'MXN'
WHERE u.email = 'sofia@example.com';

UPDATE creditos c
SET estado = 'aprobado', monto_aprobado = 35000,
    aprobado_por = (SELECT id FROM usuarios WHERE rol = 'admin' LIMIT 1)
FROM usuarios u
WHERE c.usuario_id = u.id AND u.email = 'sofia@example.com' AND c.estado = 'solicitado';

-- 5) En mora: Lucía — se aprueba y luego se retro-datan las cuotas
INSERT INTO creditos (usuario_id, wallet_id, monto_solicitado, tasa_interes_anual, plazo_meses, proposito)
SELECT u.id, w.id, 15000, 28.00, 6, 'Gastos médicos'
FROM usuarios u JOIN wallets w ON w.usuario_id = u.id AND w.divisa = 'MXN'
WHERE u.email = 'lucia@example.com';

UPDATE creditos c
SET estado = 'aprobado', monto_aprobado = 15000,
    aprobado_por = (SELECT id FROM usuarios WHERE rol = 'admin' LIMIT 1)
FROM usuarios u
WHERE c.usuario_id = u.id AND u.email = 'lucia@example.com' AND c.estado = 'solicitado';

UPDATE cuotas q
SET fecha_vencimiento = fecha_vencimiento - interval '4 months'
FROM creditos c JOIN usuarios u ON u.id = c.usuario_id
WHERE q.credito_id = c.id AND u.email = 'lucia@example.com';

-- Lucía alcanzó a pagar la primera cuota antes de caer en mora
SELECT pagar_cuota(c.id, c.wallet_id)
FROM creditos c JOIN usuarios u ON u.id = c.usuario_id
WHERE u.email = 'lucia@example.com' AND c.estado = 'activo';

-- El job de mora detecta las cuotas vencidas restantes
SELECT marcar_moras();
