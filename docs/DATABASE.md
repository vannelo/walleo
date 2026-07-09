# Diseño de la base de datos

## Diagrama ER

```mermaid
erDiagram
    usuarios ||--o{ wallets : "posee"
    usuarios ||--o{ creditos : "solicita"
    usuarios ||--o{ idempotency_keys : "registra"
    wallets  ||--o{ transacciones : "origen"
    wallets  ||--o{ transacciones : "destino"
    wallets  ||--o{ creditos : "desembolso/cobro"
    creditos ||--o{ cuotas : "plan de pagos"
    transacciones ||--o| cuotas : "pago registrado"

    usuarios {
        bigint id PK
        uuid uuid UK "id público (API)"
        citext email UK
        text password_hash "bcrypt"
        varchar nombre
        varchar apellido
        rol_usuario rol "cliente | admin"
        numeric ingreso_mensual
        smallint score_crediticio "300–850"
    }
    wallets {
        bigint id PK
        uuid uuid UK
        bigint usuario_id FK
        char divisa "UNIQUE(usuario, divisa)"
        numeric balance "CHECK >= 0"
        estado_wallet estado
    }
    transacciones {
        bigint id PK
        uuid uuid UK
        tipo_transaccion tipo
        bigint wallet_origen_id FK "NULL en depósitos"
        bigint wallet_destino_id FK "NULL en retiros"
        numeric monto "CHECK > 0"
        estado_transaccion estado
        timestamptz creado_en
    }
    creditos {
        bigint id PK
        uuid uuid UK
        bigint usuario_id FK
        bigint wallet_id FK
        numeric monto_solicitado
        numeric monto_aprobado
        numeric tasa_interes_anual
        smallint plazo_meses "1–120"
        estado_credito estado
        bigint aprobado_por FK
    }
    cuotas {
        bigint id PK
        bigint credito_id FK
        smallint numero_cuota "UNIQUE(credito, numero)"
        date fecha_vencimiento
        numeric capital
        numeric interes
        numeric monto_total
        estado_cuota estado
        bigint transaccion_id FK
    }
    idempotency_keys {
        bigint id PK
        varchar clave "UNIQUE(usuario, endpoint, clave)"
        bigint usuario_id FK
        varchar endpoint
        char request_hash "SHA-256 del body"
        smallint response_status
        jsonb response_body
    }
```

## Justificación de decisiones

### Integridad referencial y prevención de inconsistencias

- **Ledger append-only.** `transacciones` es la fuente de verdad de todo movimiento de dinero — incluidos desembolsos y pagos de crédito (`tipo` incluye `desembolso_credito` y `pago_credito`), de modo que **todo el dinero de la plataforma es auditable desde una sola tabla**. Nunca se actualizan montos; una reversión sería una transacción nueva.
- **`wallets.balance` es una caché materializada** del ledger: da lecturas O(1) sin agregar millones de filas por consulta de saldo. Su consistencia está protegida por tres capas:
  1. solo se modifica dentro de `procesar_transaccion()` bajo `FOR UPDATE`;
  2. el trigger `verificar_fondos_suficientes` bloquea cualquier `INSERT` directo al ledger sin fondos;
  3. `CHECK (balance >= 0)` como última defensa del motor.
  La reconciliación balance↔ledger es una consulta (ver `db/init/03-seed.sql`), utilizable como job de auditoría.
- **ENUMs para todos los estados** (`estado_credito`, `tipo_transaccion`, …): un estado inválido es imposible a nivel motor, no solo a nivel aplicación.
- **CHECK compuestos que codifican el dominio**: `chk_direccion_por_tipo` obliga a que un depósito tenga solo destino, un retiro solo origen y una transferencia ambos y distintos; `chk_aprobacion_completa` impide un crédito activo sin monto aprobado ni aprobador.
- **`ON DELETE RESTRICT`** en todas las relaciones financieras: los registros con historia monetaria no se borran en cascada jamás.
- **`UNIQUE (credito_id, numero_cuota)`** hace imposible duplicar cuotas de un plan; **`UNIQUE (usuario_id, divisa)`** evita wallets duplicadas.

### Manejo de transacciones y concurrencia

- `procesar_transaccion()` toma locks `SELECT … FOR UPDATE` **en orden ascendente de id**: dos transferencias cruzadas (A→B y B→A) simultáneas adquieren los locks en el mismo orden y no pueden entrar en deadlock.
- La aprobación de un crédito (plan de pagos + desembolso + cambio de estado) ocurre dentro de **un solo commit** vía trigger: no existe estado intermedio observable de "aprobado sin desembolsar".
- `pagar_cuota()` bloquea el crédito y la cuota (`FOR UPDATE`) antes de debitar: dos pagos concurrentes no pueden cobrar la misma cuota dos veces.
- La API usa un guard optimista adicional (`UPDATE … WHERE estado = 'solicitado'`) para la carrera entre dos admins aprobando el mismo crédito.

### Seguridad

- Contraseñas con **bcrypt** (nunca en claro); el login compara contra un hash dummy cuando el email no existe para no filtrar usuarios por timing.
- **ids internos ≠ ids públicos**: la API expone UUIDs; los ids secuenciales (que revelan volumen de negocio y permiten enumeración) no salen del motor. Recursos ajenos devuelven `404` — no `403` — para no confirmar su existencia.
- La clave de idempotencia guarda un **SHA-256 del payload**: reutilizar una clave con un body distinto se rechaza (`422`).
- `helmet` + rate limiting global y agresivo en `/auth` (mitiga fuerza bruta).
- Los emails usan `CITEXT`: unicidad case-insensitive en el motor, no en la aplicación.

### Rendimiento (alto volumen)

- **Índices parciales** alineados al acceso real: historial por wallet (`(wallet_origen_id, creado_en DESC) WHERE wallet_origen_id IS NOT NULL`), reportes mensuales (`(creado_en, tipo) WHERE estado = 'completada'`), cuotas por vencer (`WHERE estado IN ('pendiente','vencida')`). Un índice parcial es más pequeño, cabe mejor en memoria y no paga mantenimiento por filas que nunca se consultan.
- **Paginación keyset** (`WHERE id < cursor ORDER BY id DESC LIMIT n`) en historiales: costo O(log n) constante por página y resultados estables bajo inserciones concurrentes, a diferencia de `OFFSET` que degrada linealmente.
- El trabajo financiero pesado (locks, validaciones, plan de pagos) ocurre **en el motor, en un solo round-trip**, en lugar de N queries desde la aplicación.
- Escalabilidad futura documentada: `transacciones` es candidata natural a **particionamiento por rango de `creado_en`** cuando el volumen lo requiera; las consultas de reporte ya filtran por fecha.

### Supuestos

- Una wallet por divisa por usuario; transferencias solo entre wallets de la misma divisa (sin conversión cambiaria).
- La tasa de interés se asigna por score crediticio al solicitar (regla simple de demostración).
- La mora se detecta con `marcar_moras()`, pensada para ejecutarse con pg_cron o un scheduler externo diario.
