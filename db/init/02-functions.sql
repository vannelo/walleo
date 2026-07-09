-- ============================================================================
-- Ejercicio 3: Funciones y triggers en PostgreSQL para seguridad financiera
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 3.1 procesar_transaccion: único punto de entrada para mover dinero.
--
-- Garantías:
--  * Atomicidad: corre dentro de la transacción del caller; cualquier RAISE
--    revierte ledger y balances juntos.
--  * Concurrencia: bloquea las wallets con SELECT ... FOR UPDATE en orden
--    ascendente de id — dos transferencias cruzadas (A→B y B→A) simultáneas
--    adquieren los locks en el mismo orden y no pueden generar deadlock.
--  * Consistencia: valida estado de wallets, divisa y fondos antes de tocar
--    los balances; el CHECK (balance >= 0) de la tabla es la última defensa.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION procesar_transaccion(
  wallet_origen  BIGINT,
  wallet_destino BIGINT,
  monto          NUMERIC,
  tipo           VARCHAR,
  descripcion    TEXT DEFAULT NULL
)
RETURNS BIGINT AS $$  -- devuelve el id de la transacción creada (más útil que BOOLEAN: la API necesita referenciarla)
DECLARE
  v_tipo    tipo_transaccion;
  v_origen  wallets%ROWTYPE;
  v_destino wallets%ROWTYPE;
  v_tx_id   BIGINT;
BEGIN
  -- Validación de entrada
  IF monto IS NULL OR monto <= 0 THEN
    RAISE EXCEPTION 'El monto debe ser mayor a cero' USING ERRCODE = 'check_violation';
  END IF;
  IF round(monto, 2) <> monto THEN
    RAISE EXCEPTION 'El monto no puede tener más de 2 decimales' USING ERRCODE = 'check_violation';
  END IF;

  BEGIN
    v_tipo := tipo::tipo_transaccion;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Tipo de transacción inválido: %', tipo USING ERRCODE = 'invalid_parameter_value';
  END;

  -- Coherencia de wallets según tipo (el CHECK de la tabla también lo valida,
  -- pero aquí damos errores legibles antes de tomar locks).
  IF v_tipo IN ('deposito', 'desembolso_credito') THEN
    IF wallet_destino IS NULL OR wallet_origen IS NOT NULL THEN
      RAISE EXCEPTION 'Un % requiere solo wallet destino', v_tipo;
    END IF;
  ELSIF v_tipo IN ('retiro', 'pago_credito') THEN
    IF wallet_origen IS NULL OR wallet_destino IS NOT NULL THEN
      RAISE EXCEPTION 'Un % requiere solo wallet origen', v_tipo;
    END IF;
  ELSE -- transferencia
    IF wallet_origen IS NULL OR wallet_destino IS NULL THEN
      RAISE EXCEPTION 'Una transferencia requiere wallet origen y destino';
    END IF;
    IF wallet_origen = wallet_destino THEN
      RAISE EXCEPTION 'No se puede transferir a la misma wallet';
    END IF;
  END IF;

  -- Lock de wallets en orden ascendente de id (prevención de deadlocks).
  PERFORM 1 FROM wallets
  WHERE id IN (wallet_origen, wallet_destino)
  ORDER BY id
  FOR UPDATE;

  -- Leer cada wallet ya bloqueada.
  IF wallet_origen IS NOT NULL THEN
    SELECT * INTO v_origen FROM wallets WHERE id = wallet_origen;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Wallet origen % no existe', wallet_origen USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF v_origen.estado <> 'activa' THEN
      RAISE EXCEPTION 'Wallet origen % no está activa (estado: %)', wallet_origen, v_origen.estado;
    END IF;
    IF v_origen.balance < monto THEN
      RAISE EXCEPTION 'Fondos insuficientes: balance %, se requiere %',
        v_origen.balance, monto USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF wallet_destino IS NOT NULL THEN
    SELECT * INTO v_destino FROM wallets WHERE id = wallet_destino;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Wallet destino % no existe', wallet_destino USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF v_destino.estado <> 'activa' THEN
      RAISE EXCEPTION 'Wallet destino % no está activa (estado: %)', wallet_destino, v_destino.estado;
    END IF;
    IF wallet_origen IS NOT NULL AND v_origen.divisa <> v_destino.divisa THEN
      RAISE EXCEPTION 'Las wallets tienen divisas distintas (% vs %)', v_origen.divisa, v_destino.divisa;
    END IF;
  END IF;

  -- Registrar en el ledger (dispara verificar_fondos_suficientes como defensa extra)
  INSERT INTO transacciones (tipo, wallet_origen_id, wallet_destino_id, monto, estado, descripcion)
  VALUES (v_tipo, wallet_origen, wallet_destino, monto, 'completada', descripcion)
  RETURNING id INTO v_tx_id;

  -- Actualizar balances (las filas ya están bloqueadas por esta transacción)
  IF wallet_origen IS NOT NULL THEN
    UPDATE wallets SET balance = balance - monto WHERE id = wallet_origen;
  END IF;
  IF wallet_destino IS NOT NULL THEN
    UPDATE wallets SET balance = balance + monto WHERE id = wallet_destino;
  END IF;

  RETURN v_tx_id;
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- 3.2 verificar_fondos_suficientes: trigger BEFORE INSERT sobre el ledger.
--
-- Defensa en profundidad: aunque procesar_transaccion ya valida fondos,
-- este trigger protege contra cualquier INSERT directo a transacciones
-- (una migración, un script ad-hoc, un bug futuro) que salte la función.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION verificar_fondos_suficientes()
RETURNS TRIGGER AS $$
DECLARE
  v_balance NUMERIC(15,2);
BEGIN
  IF NEW.tipo IN ('retiro', 'transferencia', 'pago_credito')
     AND NEW.estado = 'completada' THEN
    -- FOR UPDATE: si nadie ha bloqueado la wallet aún, la bloqueamos aquí;
    -- si procesar_transaccion ya la bloqueó, el lock ya es nuestro.
    SELECT balance INTO v_balance
    FROM wallets WHERE id = NEW.wallet_origen_id
    FOR UPDATE;

    IF v_balance IS NULL THEN
      RAISE EXCEPTION 'Wallet origen % no existe', NEW.wallet_origen_id;
    END IF;
    IF v_balance < NEW.monto THEN
      RAISE EXCEPTION 'Fondos insuficientes en wallet %: balance %, se requiere %',
        NEW.wallet_origen_id, v_balance, NEW.monto
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_verificar_fondos
  BEFORE INSERT ON transacciones
  FOR EACH ROW EXECUTE FUNCTION verificar_fondos_suficientes();

-- ----------------------------------------------------------------------------
-- 3.3 generar_plan_pagos: amortización francesa (cuota fija).
--
--   cuota = P * i / (1 - (1 + i)^-n)   con i = tasa mensual
--
-- Cada cuota se descompone en interés (balance insoluto * i) y capital.
-- Los redondeos a 2 decimales se acumulan y la última cuota se ajusta para
-- que la suma del capital sea exactamente el monto aprobado (sin centavos
-- perdidos: prevención de inconsistencias).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION generar_plan_pagos(p_credito_id BIGINT)
RETURNS VOID AS $$
DECLARE
  v_credito       creditos%ROWTYPE;
  v_tasa_mensual  NUMERIC;
  v_cuota_fija    NUMERIC(15,2);
  v_saldo         NUMERIC(15,2);
  v_interes       NUMERIC(15,2);
  v_capital       NUMERIC(15,2);
  v_num           SMALLINT;
BEGIN
  SELECT * INTO v_credito FROM creditos WHERE id = p_credito_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Crédito % no existe', p_credito_id;
  END IF;
  IF v_credito.monto_aprobado IS NULL THEN
    RAISE EXCEPTION 'El crédito % no tiene monto aprobado', p_credito_id;
  END IF;
  IF EXISTS (SELECT 1 FROM cuotas WHERE credito_id = p_credito_id) THEN
    RAISE EXCEPTION 'El crédito % ya tiene plan de pagos generado', p_credito_id;
  END IF;

  v_tasa_mensual := v_credito.tasa_interes_anual / 100.0 / 12.0;
  v_saldo := v_credito.monto_aprobado;

  IF v_tasa_mensual = 0 THEN
    v_cuota_fija := round(v_saldo / v_credito.plazo_meses, 2);
  ELSE
    v_cuota_fija := round(
      v_saldo * v_tasa_mensual / (1 - power(1 + v_tasa_mensual, -v_credito.plazo_meses)),
      2
    );
  END IF;

  FOR v_num IN 1..v_credito.plazo_meses LOOP
    v_interes := round(v_saldo * v_tasa_mensual, 2);

    IF v_num = v_credito.plazo_meses THEN
      -- Última cuota: liquida exactamente el saldo restante
      v_capital := v_saldo;
    ELSE
      v_capital := v_cuota_fija - v_interes;
    END IF;

    INSERT INTO cuotas (credito_id, numero_cuota, fecha_vencimiento, capital, interes, monto_total)
    VALUES (
      p_credito_id,
      v_num,
      (COALESCE(v_credito.resuelto_en, now())::date + (v_num || ' months')::interval)::date,
      v_capital,
      v_interes,
      v_capital + v_interes
    );

    v_saldo := v_saldo - v_capital;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- Trigger: al aprobar un crédito se genera el plan de pagos y se desembolsa
-- a la wallet automáticamente — todo en la misma transacción. Si cualquier
-- paso falla (p.ej. wallet congelada), la aprobación entera se revierte.
-- ----------------------------------------------------------------------------
-- AFTER (no BEFORE): generar_plan_pagos relee la fila de creditos, y en un
-- trigger BEFORE los valores nuevos (monto_aprobado) aún no son visibles.
CREATE OR REPLACE FUNCTION al_aprobar_credito()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.estado = 'aprobado' AND OLD.estado = 'solicitado' THEN
    UPDATE creditos SET resuelto_en = now() WHERE id = NEW.id AND resuelto_en IS NULL;

    PERFORM generar_plan_pagos(NEW.id);
    PERFORM procesar_transaccion(
      NULL, NEW.wallet_id, NEW.monto_aprobado, 'desembolso_credito',
      'Desembolso crédito #' || NEW.id
    );

    -- Desembolsado ⇒ pasa directo a activo. Este UPDATE re-dispara el
    -- trigger, pero OLD.estado ya no es 'solicitado': no hay recursión.
    UPDATE creditos SET estado = 'activo' WHERE id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credito_aprobado
  AFTER UPDATE OF estado ON creditos
  FOR EACH ROW EXECUTE FUNCTION al_aprobar_credito();

-- ----------------------------------------------------------------------------
-- pagar_cuota: paga la siguiente cuota pendiente de un crédito desde una
-- wallet. Debita por el ledger, marca la cuota y cierra el crédito si fue
-- la última. Devuelve la cuota pagada.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pagar_cuota(p_credito_id BIGINT, p_wallet_id BIGINT)
RETURNS cuotas AS $$
DECLARE
  v_credito creditos%ROWTYPE;
  v_cuota   cuotas%ROWTYPE;
  v_tx_id   BIGINT;
BEGIN
  SELECT * INTO v_credito FROM creditos WHERE id = p_credito_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Crédito % no existe', p_credito_id;
  END IF;
  IF v_credito.estado NOT IN ('activo', 'en_mora') THEN
    RAISE EXCEPTION 'El crédito % no admite pagos (estado: %)', p_credito_id, v_credito.estado;
  END IF;

  -- Siguiente cuota no pagada, con lock para evitar doble pago concurrente
  SELECT * INTO v_cuota
  FROM cuotas
  WHERE credito_id = p_credito_id AND estado <> 'pagada'
  ORDER BY numero_cuota
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El crédito % no tiene cuotas pendientes', p_credito_id;
  END IF;

  v_tx_id := procesar_transaccion(
    p_wallet_id, NULL, v_cuota.monto_total, 'pago_credito',
    'Pago cuota ' || v_cuota.numero_cuota || '/' || v_credito.plazo_meses || ' crédito #' || p_credito_id
  );

  UPDATE cuotas
  SET estado = 'pagada', pagada_en = now(), transaccion_id = v_tx_id
  WHERE id = v_cuota.id
  RETURNING * INTO v_cuota;

  -- ¿Era la última? Cerrar el crédito.
  IF NOT EXISTS (SELECT 1 FROM cuotas WHERE credito_id = p_credito_id AND estado <> 'pagada') THEN
    UPDATE creditos SET estado = 'pagado' WHERE id = p_credito_id;
  ELSIF v_credito.estado = 'en_mora'
        AND NOT EXISTS (
          SELECT 1 FROM cuotas
          WHERE credito_id = p_credito_id
            AND estado <> 'pagada' AND fecha_vencimiento < CURRENT_DATE
        ) THEN
    UPDATE creditos SET estado = 'activo' WHERE id = p_credito_id; -- se puso al corriente
  END IF;

  RETURN v_cuota;
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- marcar_moras: job de mantenimiento (idempotente) que marca cuotas vencidas
-- y pone los créditos afectados en mora. Pensado para pg_cron / cron externo.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION marcar_moras()
RETURNS INTEGER AS $$
DECLARE
  v_afectadas INTEGER;
BEGIN
  UPDATE cuotas
  SET estado = 'vencida'
  WHERE estado = 'pendiente' AND fecha_vencimiento < CURRENT_DATE;
  GET DIAGNOSTICS v_afectadas = ROW_COUNT;

  UPDATE creditos c
  SET estado = 'en_mora'
  WHERE c.estado = 'activo'
    AND EXISTS (
      SELECT 1 FROM cuotas q
      WHERE q.credito_id = c.id AND q.estado = 'vencida'
    );

  RETURN v_afectadas;
END;
$$ LANGUAGE plpgsql;
