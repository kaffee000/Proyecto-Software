# Arquitectura · Muni Sport

Describe la **arquitectura vigente** de Muni Sport en `v1.0.0` (candidata `v1.0.0-rc2`) y sus **límites conocidos**. Para instalarla, vea [deploy.md](deploy.md). Para operarla, vea [runbook.md](runbook.md).

---

## 1. Resumen

Muni Sport es una **aplicación web monolítica renderizada en el servidor**. Un solo proceso Node.js (Express 5) atiende las páginas HTML generadas con EJS y ejecuta un proceso en segundo plano para correos y pagos. Los datos y la autenticación están en **Supabase** (PostgreSQL + Auth), protegidos con **Row Level Security (RLS)**. Los pagos se hacen con **Transbank Webpay Plus** y los correos se envían por **SMTP**.

```mermaid
flowchart LR
    U[Navegador<br/>vecino / organizador] -- HTTPS/HTTP<br/>HTML + formularios --> APP

    subgraph APP[Proceso Node.js · Express 5]
        R[Rutas<br/>src/routes/index.js]
        M[Middleware<br/>vecino · organizador · imágenes]
        S[Servicios<br/>webpay · correos · session-store]
        W[Proceso en segundo plano<br/>notificaciones.js · cada 60 s]
        V[Vistas EJS]
        R --> M --> S
        R --> V
    end

    S -- clave pública + JWT del usuario<br/>(sujeto a RLS) --> DB[(Supabase<br/>Postgres + Auth)]
    S -- service_role<br/>(solo servidor) --> DB
    W -- service_role --> DB
    S -- SDK transbank --> TBK[Transbank<br/>Webpay Plus]
    U -- redirección de pago --> TBK
    TBK -- retorno token_ws --> R
    S --> SMTP[Servidor SMTP]
    W --> SMTP
    U -- teselas del mapa --> OSM[OpenStreetMap / unpkg]
```

---

## 2. Tecnologías

| Capa | Tecnología | Versión (lockfile) | Uso |
|---|---|---|---|
| Ejecución | Node.js | 20.6 o posterior (CI: 22 y 24) | Módulos ESM (`"type": "module"`) |
| Servidor web | Express | 5.x | Rutas, middleware, archivos estáticos |
| Vistas | EJS | 6.x | HTML renderizado en el servidor |
| Estilos | Tailwind CSS | 4.x | Se compila a `src/public/main.css` |
| Base de datos y autenticación | Supabase (`@supabase/supabase-js`) | 2.x | Postgres, Auth, RLS, funciones SQL |
| Sesiones | `express-session` + almacén propio | 1.x | Sesiones guardadas en `public.app_sessions` |
| Pagos | `transbank-sdk` | 6.1.1 | Webpay Plus: crear, confirmar, consultar estado, reembolsar |
| Correo | `nodemailer` | 10.x | SMTP |
| Imágenes | `multer` + `sharp` | 2.x / 0.35 | Subida y conversión a WebP |
| Mapas | Leaflet 1.9.4 (unpkg) + OpenStreetMap | — | Mapa de recintos y selector en el panel |
| Pruebas | `node --test` | Incluido en Node | 52 casos en 11 archivos |
| CI | GitHub Actions | — | `.github/workflows/ci.yml` |

---

## 3. Módulos del código

| Ruta | Responsabilidad |
|---|---|
| `src/index.js` | Arranque: carga `.env`, cabeceras de seguridad (CSP, etc.), sesión, clientes de Supabase, archivos estáticos, páginas de error 404/500 e inicio del proceso en segundo plano |
| `src/routes/index.js` | Todas las rutas HTTP (cartelera, cuentas, favoritos, inscripciones, asistencia, pagos y administración) y los límites de solicitudes |
| `src/middleware/vecino.js` | Validación del registro vecinal (RUT, teléfono, correo, contraseña), código de 4 dígitos, sesión vecinal (`requireResident`) |
| `src/middleware/organizador.js` | Sesión de organizador (`requireOrganizer`), tokens CSRF (`validarCsrf`) |
| `src/middleware/imagenes.js` / `rutas-imagen.js` | Subida (máximo 10 MB), conversión a WebP, normalización de rutas |
| `src/services/webpay.js` | Configuración por ambiente y operaciones de Webpay; constantes de negocio (reserva de 10 min, reembolso con 48 h de anticipación, monto mínimo de $50) |
| `src/services/correos.js` | Plantillas y envío de correos transaccionales |
| `src/services/notificaciones.js` | Proceso en segundo plano: concilia pagos vencidos, envía avisos de cupo y recordatorios de asistencia |
| `src/services/session-store.js` | Almacén de sesiones en Supabase, con respaldo en memoria acotada |
| `src/views/` | Plantillas EJS (públicas, vecino, pagos, `admin/`, `partials/`) |
| `src/public/` | JS del navegador (filtros sin recarga, mapas, formularios, recuperación de contraseña), CSS e imágenes |
| `supabase/migrations/` | Esquema, RLS, funciones SQL y datos iniciales (001 a 011) |
| `test/` | Pruebas de middleware, rutas, seguridad, servicios y vistas |
| `evidence/pruebasJmeter/` | Planes JMeter de estrés y de registros (`.jmx`), usuarios de prueba y resultados de registros (`.jtl`) |

---

## 4. Datos

### Tablas principales (`public`)

| Tabla | Contenido |
|---|---|
| `actividades` | Cartelera: nombre, categoría, fecha, lugar, coordenadas, `cupos_totales`, `cupos_ocupados`, estado, cuota, imagen |
| `vecinos` | Perfil vecinal (RUT, nombres, teléfono, ícono), asociado a `auth.users` |
| `organizadores` | Cuentas autorizadas para administrar (`user_id`) |
| `actividad_favoritos` | Favoritos de cada vecino |
| `inscripciones` | Un cupo por (actividad, usuario), estado de asistencia y pago asociado |
| `pagos_inscripcion` | Transacciones de Webpay: orden, token, monto, estado, vencimiento, autorización |
| `notificaciones_cupo` | Cola de avisos «hay cupos en tu favorita» |
| `profesionales` | Directorio del equipo municipal |
| `app_sessions` | Sesiones HTTP persistentes |

### Reglas críticas en la base de datos
La lógica que debe ser **atómica** está en **funciones SQL**, no en Node. Así se evitan condiciones de carrera:

- `inscribir_en_actividad`: bloquea la actividad, revisa el cupo y la inscripción duplicada, e inscribe en una sola transacción. La clave primaria (actividad, usuario) impide duplicados.
- `iniciar_pago_inscripcion` / `confirmar_pago_inscripcion` / `liberar_pago_fallido`: reservan el cupo por 10 minutos, lo confirman o lo liberan.
- `reclamar_reembolso_inscripcion` / `registrar_reembolso_pago` / `revertir_reclamo_reembolso`: reembolso con exclusión mutua, para que no haya dos reembolsos sobre el mismo pago.
- `listar_pagos_expirados`, `reclamar_notificaciones_cupo`, `reclamar_recordatorio_asistencia`: el proceso en segundo plano «reclama» cada tarea antes de procesarla, para no repetirla.
- `responder_confirmacion_asistencia`: confirma la asistencia o libera el cupo desde el enlace del recordatorio.

### Acceso a datos
| Cliente | Clave | Restricciones |
|---|---|---|
| Peticiones del usuario | Clave pública + sesión del usuario | Sujeto a **RLS**: lectura pública de la cartelera; escritura solo para organizadores |
| Servidor (pagos, proceso en segundo plano, sesiones) | `service_role` | Se salta RLS; **solo** en el servidor y nunca se envía al navegador |

---

## 5. Flujos principales

### Inscripción con pago (Webpay Plus)
```mermaid
sequenceDiagram
    actor V as Vecino
    participant A as Muni Sport
    participant D as Supabase
    participant T as Webpay
    V->>A: POST /pagos/webpay/iniciar/:id (CSRF)
    A->>D: iniciar_pago_inscripcion (reserva cupo 10 min)
    A->>T: create(buy_order, monto, return_url)
    T-->>A: token + url
    A-->>V: Redirige a Webpay
    V->>T: Paga con tarjeta
    T-->>A: Retorno con token_ws
    A->>T: commit(token_ws)
    A->>D: confirmar_pago_inscripcion (valida monto y orden)
    A-->>V: Comprobante /pagos/resultado/:buyOrder + correo
    Note over A,D: Si el vecino anula, el pago es rechazado o vence:<br/>liberar_pago_fallido devuelve el cupo
```

### Proceso en segundo plano (cada 60 s, dentro del proceso Node)
1. **Pagos vencidos:** consulta el estado real en Transbank y libera el cupo, o confirma el pago si de hecho se cobró.
2. **Avisos de cupo** (si hay `APP_URL` y SMTP): envía correo a quienes tienen la actividad en favoritos.
3. **Recordatorios de asistencia** (24 h antes): envía un enlace con un token de un solo uso.

---

## 6. Seguridad

| Control | Implementación |
|---|---|
| Autenticación | Supabase Auth (correo y contraseña), con verificación del correo mediante un código de 4 dígitos |
| Autorización | `requireResident` / `requireOrganizer` en las rutas + RLS en la base de datos |
| CSRF | Token por sesión validado en cada POST (`validarCsrf`) |
| Sesión | Cookie `munisport.sid`: `httpOnly`, `sameSite=lax`, `secure` en producción, duración de 8 h |
| Cabeceras | CSP restrictiva (scripts solo propios y Leaflet; formularios solo hacia la app y Webpay), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, HSTS en producción |
| Fuerza bruta | Límites por IP o usuario: login 10 cada 15 min, registro 6 cada 15 min, recuperación 5 cada 15 min, pagos 12 cada 5 min. Al superarlos responde 429 con `Retry-After` |
| Entradas | Cuerpo de las solicitudes limitado a 16 kB, validaciones del servidor, imágenes de hasta 10 MB re-codificadas con `sharp` |
| Pagos | Valida monto y orden en la confirmación, maneja todos los escenarios de retorno de Webpay, no confirma pagos con datos inconsistentes |
| Secretos | Solo en `.env` (ignorado por Git). El CI falla si `.env` está versionado |

---

## 7. Despliegue

- **Topología vigente:** una sola instancia de Node en un equipo local o servidor, conectada a un proyecto Supabase en la nube.
- **Configuración:** variables de entorno ([deploy.md](deploy.md) sección 4).
- **Integración continua:** GitHub Actions instala con `npm ci`, ejecuta las pruebas en Node 22 y 24, compila el CSS, revisa que no haya secretos versionados y hace una auditoría informativa de dependencias.
- **Versiones:** tags `vX.Y.Z[-rcN]` y GitHub Releases ([RELEASE_NOTES.md](../RELEASE_NOTES.md)).

---

## 8. Límites de la arquitectura vigente

| ID | Límite | Consecuencia | Evolución propuesta |
|---|---|---|---|
| ARQ-01 | Los límites de solicitudes viven en la memoria del proceso | Se pierden al reiniciar y no se comparten entre instancias | Guardarlos en Postgres o Redis |
| ARQ-02 | El proceso en segundo plano corre dentro del servidor web | Con la app apagada no hay avisos, recordatorios ni conciliación; con varias instancias se duplicaría el trabajo (las funciones «reclamar» lo mitigan) | Separarlo en su propio proceso o usar `pg_cron` |
| ARQ-03 | Solo escala verticalmente (una instancia) | Capacidad limitada por un solo proceso Node | Pasar ARQ-01 y ARQ-02 a almacenamiento compartido antes de escalar |
| ARQ-04 | Monolito con un solo archivo de rutas (~2.500 líneas) | Cuesta mantenerlo y revisarlo | Dividir en routers por dominio (vecino, pagos, admin) |
| ARQ-05 | Las imágenes subidas se guardan en el disco local | Se pierden si se cambia de servidor | Supabase Storage |
| ARQ-06 | No hay endpoint de salud ni métricas (DEF-04) | Diagnóstico manual por consola | `GET /salud` + logs estructurados |
| ARQ-07 | Migraciones solo hacia adelante | Volver de versión no deshace el esquema | Migraciones con script de reversión y respaldo previo obligatorio |
| ARQ-08 | Dependencia de servicios externos (Supabase, SMTP, Transbank, OSM) | Una caída deja sin la función asociada | Ya hay degradación controlada; agregar reintentos y alertas |
| ARQ-09 | Webpay solo en integración; el modo producción exige HTTPS y credenciales reales | No hay cobros reales | Contrato con Transbank + despliegue con HTTPS (FUT-01) |
| ARQ-10 | Dependencias con vulnerabilidades conocidas (DEF-02) | Riesgo de denegación de servicio | `npm audit fix` y hacer que la auditoría bloquee el CI |
| ARQ-11 | `style-src` de la CSP permite `'unsafe-inline'` | Superficie menor frente a inyección de estilos | Pasar los estilos en línea a clases y quitar `'unsafe-inline'` |

---

## 9. Decisiones de arquitectura

| ID | Decisión | Motivo |
|---|---|---|
| ADR-01 | Renderizado en el servidor con EJS, sin SPA | Menos complejidad para el equipo, buen SEO y funciona sin un framework de frontend |
| ADR-02 | Supabase en lugar de MongoDB | Postgres con transacciones y RLS, más Auth incluido. Permite inscripción atómica |
| ADR-03 | Reglas de cupo y pago en funciones SQL | La atomicidad y la concurrencia se resuelven en la base de datos, no en Node |
| ADR-04 | Proceso en segundo plano dentro del mismo proceso | Basta para el alcance académico y una sola instancia (ver ARQ-02) |
| ADR-05 | Webpay Plus de Transbank | Es el medio de pago estándar en Chile y tiene ambiente de integración gratuito |
| ADR-06 | Sesiones en Postgres | Sobreviven a reinicios sin infraestructura adicional |
