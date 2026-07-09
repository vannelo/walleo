-- ============================================================================
-- Ejercicio 2.3 — Dashboard de estado de créditos: montos por estado y
-- porcentaje de morosidad
--
-- Los agregados FILTER evitan múltiples pasadas; la morosidad se calcula
-- sobre cartera colocada (activo + en_mora + pagado) tanto por número de
-- créditos como por saldo insoluto en riesgo.
-- ============================================================================

-- Desglose por estado
SELECT
  c.estado,
  count(*)                                        AS num_creditos,
  sum(c.monto_solicitado)                         AS monto_solicitado,
  sum(c.monto_aprobado)                           AS monto_aprobado,
  round(avg(c.tasa_interes_anual), 2)             AS tasa_promedio,
  round(100.0 * count(*) / sum(count(*)) OVER (), 2) AS pct_del_total
FROM creditos c
GROUP BY c.estado
ORDER BY num_creditos DESC;

-- Indicadores globales de cartera y morosidad
WITH cartera AS (
  SELECT
    c.id,
    c.estado,
    c.monto_aprobado,
    -- saldo insoluto: capital de cuotas aún no pagadas
    COALESCE(sum(q.capital) FILTER (WHERE q.estado <> 'pagada'), 0) AS saldo_insoluto,
    COALESCE(sum(q.monto_total) FILTER (WHERE q.estado = 'vencida'), 0) AS monto_vencido
  FROM creditos c
  LEFT JOIN cuotas q ON q.credito_id = c.id
  WHERE c.estado IN ('activo', 'en_mora', 'pagado')
  GROUP BY c.id
)
SELECT
  count(*)                                                    AS creditos_colocados,
  sum(monto_aprobado)                                         AS monto_colocado,
  sum(saldo_insoluto)                                         AS saldo_insoluto_total,
  count(*) FILTER (WHERE estado = 'en_mora')                  AS creditos_en_mora,
  round(100.0 * count(*) FILTER (WHERE estado = 'en_mora')
    / NULLIF(count(*), 0), 2)                                 AS pct_morosidad_creditos,
  sum(saldo_insoluto) FILTER (WHERE estado = 'en_mora')       AS saldo_en_riesgo,
  round(100.0 * COALESCE(sum(saldo_insoluto) FILTER (WHERE estado = 'en_mora'), 0)
    / NULLIF(sum(saldo_insoluto), 0), 2)                      AS pct_morosidad_saldo,
  sum(monto_vencido)                                          AS monto_vencido_total
FROM cartera;
