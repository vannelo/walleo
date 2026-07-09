-- ============================================================================
-- Ejercicio 2.2 — Transacciones mensuales por tipo: volumen y crecimiento
-- respecto al mes anterior
--
-- LAG() OVER (PARTITION BY tipo ORDER BY mes) compara cada mes contra el
-- anterior del mismo tipo sin self-join. El índice parcial
-- idx_tx_fecha_tipo (creado_en, tipo) WHERE estado = 'completada'
-- cubre exactamente este acceso.
-- ============================================================================
WITH mensual AS (
  SELECT
    date_trunc('month', creado_en)::date AS mes,
    tipo,
    count(*)                             AS num_transacciones,
    sum(monto)                           AS volumen
  FROM transacciones
  WHERE estado = 'completada'
  GROUP BY 1, 2
)
SELECT
  to_char(mes, 'YYYY-MM')                                   AS mes,
  tipo,
  num_transacciones,
  volumen,
  lag(volumen) OVER w                                       AS volumen_mes_anterior,
  volumen - lag(volumen) OVER w                             AS crecimiento_absoluto,
  round(
    (volumen - lag(volumen) OVER w) * 100.0
      / NULLIF(lag(volumen) OVER w, 0),
    2
  )                                                         AS crecimiento_pct
FROM mensual
WINDOW w AS (PARTITION BY tipo ORDER BY mes)
ORDER BY mes, tipo;
