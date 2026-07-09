# Referencia de la API

Base: `http://localhost:3000/api/v1` · Autenticación: `Authorization: Bearer <JWT>`

## Convenciones

- **Errores** — siempre la misma forma:
  ```json
  { "error": { "code": "INSUFFICIENT_FUNDS", "message": "…", "details": [] } }
  ```
- **Idempotencia** — todo endpoint que mueve dinero (marcado 🔑) exige el header `Idempotency-Key`. El reintento con la misma clave devuelve la respuesta original con `Idempotency-Replay: true`; la misma clave con payload distinto devuelve `422 IDEMPOTENCY_KEY_REUSED`.
- **Montos** — string decimal (`"150.00"`) o número, máx. 2 decimales; internamente siempre `NUMERIC`.
- **Códigos** — `201` creación, `400` validación, `401` sin/mal token, `403` rol insuficiente, `404` no existe (o no es tuyo), `409` conflicto de estado, `422` regla de negocio, `429` rate limit.

## Auth

| Método | Ruta | Descripción |
|---|---|---|
| POST | `/auth/register` | Registro. Devuelve usuario + JWT. Password: min 8, mayúscula y número. |
| POST | `/auth/login` | Login. Rate limit estricto (10 intentos fallidos / 15 min). |

## Wallets (requieren auth)

| Método | Ruta | Descripción |
|---|---|---|
| POST | `/wallets` | Crea wallet propia. Body: `{ "divisa": "MXN" }`. Una por divisa (409 si ya existe). |
| GET | `/wallets` | Lista mis wallets. |
| GET | `/wallets/:uuid` | Saldo y estado. Solo propias (admin: todas). |
| GET | `/wallets/:uuid/transactions?limit=&cursor=` | Historial con paginación keyset; devuelve `next_cursor`. |

## Transacciones (requieren auth)

| Método | Ruta | Descripción |
|---|---|---|
| POST 🔑 | `/transactions/deposit` | `{ wallet_uuid, monto, descripcion? }` |
| POST 🔑 | `/transactions/withdraw` | Igual que deposit. `422 INSUFFICIENT_FUNDS` si no alcanza. |
| POST 🔑 | `/transactions/transfer` | `{ wallet_origen_uuid, wallet_destino_uuid, monto, descripcion? }`. El origen debe ser propio. |
| GET | `/transactions/:uuid` | Consulta una transacción (solo partes involucradas o admin). |

## Créditos (requieren auth)

| Método | Ruta | Descripción |
|---|---|---|
| POST 🔑 | `/credits` | Solicita: `{ wallet_uuid, monto, plazo_meses, proposito? }`. La tasa se asigna por score. |
| GET | `/credits?estado=` | Mis créditos (admin: todos, filtrables por estado). |
| GET | `/credits/:uuid` | Detalle + plan de pagos completo. |
| POST 🔑 | `/credits/:uuid/approve` | **Admin.** Body opcional `{ monto_aprobado }`. Genera plan de pagos y desembolsa en un solo commit; devuelve crédito `activo` + cuotas. |
| POST 🔑 | `/credits/:uuid/reject` | **Admin.** `{ motivo }`. |
| POST 🔑 | `/credits/:uuid/payments` | Paga la siguiente cuota pendiente desde `{ wallet_uuid }`. Liquida el crédito con la última cuota. |

## Otros

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/health` | Estado de la API y conexión a BD (sin auth). |

## Ejemplo de flujo completo

```bash
# 1. Registro
TOKEN=$(curl -s localhost:3000/api/v1/auth/register -H 'Content-Type: application/json' \
  -d '{"email":"demo@x.com","password":"Password123!","nombre":"Demo","apellido":"User"}' | jq -r .token)

# 2. Wallet + depósito idempotente
W=$(curl -s localhost:3000/api/v1/wallets -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"divisa":"MXN"}' | jq -r .wallet.uuid)
curl -s localhost:3000/api/v1/transactions/deposit -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $(uuidgen)" \
  -d "{\"wallet_uuid\":\"$W\",\"monto\":\"5000.00\"}"

# 3. Solicitar crédito → (admin aprueba) → pagar cuota
curl -s localhost:3000/api/v1/credits -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $(uuidgen)" \
  -d "{\"wallet_uuid\":\"$W\",\"monto\":10000,\"plazo_meses\":6}"
```
