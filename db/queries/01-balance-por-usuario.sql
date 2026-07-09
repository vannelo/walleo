-- ============================================================================
-- Ejercicio 2.1 — Reporte de balance por usuario mostrando todas sus wallets
--
-- GROUPING SETS produce en una sola pasada el detalle por wallet y el
-- subtotal por usuario (fila con wallet_id NULL), evitando una segunda
-- query o un UNION.
-- ============================================================================
SELECT
  u.id                                          AS usuario_id,
  u.nombre || ' ' || u.apellido                 AS usuario,
  u.email,
  w.id                                          AS wallet_id,
  w.divisa,
  w.estado,
  sum(w.balance)                                AS balance,
  count(*) FILTER (WHERE w.id IS NOT NULL)      AS num_wallets
FROM usuarios u
LEFT JOIN wallets w ON w.usuario_id = u.id
WHERE u.rol = 'cliente'
GROUP BY GROUPING SETS (
  (u.id, u.nombre, u.apellido, u.email, w.id, w.divisa, w.estado), -- detalle
  (u.id, u.nombre, u.apellido, u.email)                            -- subtotal usuario
)
ORDER BY u.id, w.id NULLS LAST;

-- Variante API-friendly: una fila por usuario con sus wallets agregadas en JSON
SELECT
  u.id,
  u.nombre || ' ' || u.apellido AS usuario,
  u.email,
  COALESCE(sum(w.balance), 0)   AS balance_total,
  count(w.id)                   AS num_wallets,
  COALESCE(
    json_agg(
      json_build_object('wallet_id', w.id, 'divisa', w.divisa, 'balance', w.balance, 'estado', w.estado)
      ORDER BY w.id
    ) FILTER (WHERE w.id IS NOT NULL),
    '[]'
  ) AS wallets
FROM usuarios u
LEFT JOIN wallets w ON w.usuario_id = u.id
WHERE u.rol = 'cliente'
GROUP BY u.id, u.nombre, u.apellido, u.email
ORDER BY balance_total DESC;
