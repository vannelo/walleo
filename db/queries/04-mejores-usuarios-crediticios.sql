-- ============================================================================
-- Ejercicio 2.4 — Usuarios con mejor comportamiento crediticio
--
-- Score compuesto (0–100):
--   * 50 pts — puntualidad: % de cuotas pagadas a tiempo (pagada_en <= vencimiento)
--   * 30 pts — historial: % de solicitudes aprobadas
--   * 20 pts — créditos liquidados por completo
-- Penalización dura: estar en mora divide el score a la mitad.
-- ============================================================================
WITH pagos AS (
  SELECT
    c.usuario_id,
    count(q.id) FILTER (WHERE q.estado = 'pagada')                                   AS cuotas_pagadas,
    count(q.id) FILTER (WHERE q.estado = 'pagada' AND q.pagada_en::date <= q.fecha_vencimiento) AS cuotas_a_tiempo,
    count(q.id) FILTER (WHERE q.estado = 'vencida')                                  AS cuotas_vencidas
  FROM creditos c
  JOIN cuotas q ON q.credito_id = c.id
  GROUP BY c.usuario_id
),
solicitudes AS (
  SELECT
    usuario_id,
    count(*)                                                             AS total_solicitudes,
    count(*) FILTER (WHERE estado IN ('aprobado','activo','pagado','en_mora')) AS aprobadas,
    count(*) FILTER (WHERE estado = 'pagado')                            AS liquidados,
    count(*) FILTER (WHERE estado = 'en_mora')                           AS en_mora,
    sum(monto_aprobado) FILTER (WHERE estado IN ('activo','pagado','en_mora')) AS monto_historico
  FROM creditos
  GROUP BY usuario_id
)
SELECT
  u.id,
  u.nombre || ' ' || u.apellido                             AS usuario,
  u.score_crediticio                                        AS buro,
  s.total_solicitudes,
  s.aprobadas,
  s.liquidados,
  COALESCE(p.cuotas_pagadas, 0)                             AS cuotas_pagadas,
  COALESCE(p.cuotas_a_tiempo, 0)                            AS cuotas_a_tiempo,
  COALESCE(p.cuotas_vencidas, 0)                            AS cuotas_vencidas,
  s.monto_historico,
  round(
    (
      50.0 * COALESCE(p.cuotas_a_tiempo::numeric / NULLIF(p.cuotas_pagadas + p.cuotas_vencidas, 0), 0)
      + 30.0 * s.aprobadas::numeric / NULLIF(s.total_solicitudes, 0)
      + 20.0 * LEAST(s.liquidados, 1)
    ) * CASE WHEN s.en_mora > 0 THEN 0.5 ELSE 1.0 END,
    1
  )                                                         AS score_comportamiento,
  rank() OVER (
    ORDER BY
      (
        50.0 * COALESCE(p.cuotas_a_tiempo::numeric / NULLIF(p.cuotas_pagadas + p.cuotas_vencidas, 0), 0)
        + 30.0 * s.aprobadas::numeric / NULLIF(s.total_solicitudes, 0)
        + 20.0 * LEAST(s.liquidados, 1)
      ) * CASE WHEN s.en_mora > 0 THEN 0.5 ELSE 1.0 END DESC
  )                                                         AS ranking
FROM usuarios u
JOIN solicitudes s ON s.usuario_id = u.id
LEFT JOIN pagos p ON p.usuario_id = u.id
ORDER BY ranking;
