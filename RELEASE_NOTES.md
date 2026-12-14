# Notas de versión · Muni Sport

## v1.0.0 (candidata vigente: `v1.0.0-rc2`)

| Dato | Valor |
|---|---|
| Producto | Muni Sport, cartelera municipal de deporte, salud y actividades sociales de Talca |
| Versión | `v1.0.0`. Candidata publicada: `v1.0.0-rc2`, commit `41c7191`, del 12-12-2026 |
| Versión anterior | `v1.0.0-rc1`, commit `4f12359`, del 16-11-2026 |
| Repositorio | https://github.com/kaffee000/Proyecto-Software |
| Integración continua | GitHub Actions (`.github/workflows/ci.yml`). Para rc2: 52/52 pruebas en Node 22 y 24 |
| Estado | **Candidata.** `v1.0.0` se etiqueta cuando se cumplan GATE-01 a GATE-06 (ver la sección «Pendiente para v1.0.0») |
| Destinatario | Equipo docente de INF524 y el receptor externo de la prueba de transferencia |

---

## Requisitos

| Requisito | Detalle |
|---|---|
| Node.js | 20.6 o posterior, porque la app usa `process.loadEnvFile`. Probado en Node 22 y 24 |
| npm | El que viene con Node. Instalar con `npm ci` para respetar `package-lock.json` |
| Supabase | Un proyecto, de preferencia de pruebas, con las migraciones 001 a 011 aplicadas en orden |
| Correo SMTP | Una cuenta SMTP, por ejemplo Gmail con contraseña de aplicación. La necesitan los códigos de registro, las confirmaciones, los avisos y los recordatorios |
| Transbank | Ambiente de integración (`TBK_ENV=integration`). No requiere credenciales: usa las de prueba oficiales |
| Navegador | Chrome, Edge, Firefox o Safari actualizados, con JavaScript activo |
| Red | Puerto 3000 libre. Acceso a Supabase, al servidor SMTP, a `webpay3gint.transbank.cl`, a `unpkg.com` (Leaflet) y a OpenStreetMap |

Instalación y configuración: [docs/deploy.md](docs/deploy.md). Uso: [docs/MANUAL_USUARIO.md](docs/MANUAL_USUARIO.md).

---

## Cambios respecto de `v1.0.0-rc1`

### Nuevo
- **Pago de cuotas con Webpay Plus.** Cada actividad puede ser gratuita o tener una cuota en CLP (mínimo $50). Al pagar, el cupo queda reservado por 10 minutos. Después del pago se muestra un comprobante autenticado en `/pagos/resultado/:buyOrder` y se envía por correo.
- **Reembolso automático.** Si el vecino cancela una inscripción pagada con al menos 48 horas de anticipación, la app pide el reembolso a Transbank (`refund`) antes de liberar el cupo.
- **Conciliación de pagos.** Los pagos anulados o rechazados liberan el cupo en el momento. Los pagos abandonados vencen solos: un proceso en segundo plano los revisa cada minuto.
- **Cancelar un intento de pago pendiente** para volver a intentar sin esperar los 10 minutos.
- **Sesiones persistentes** en Supabase (`public.app_sessions`). Si la tabla no existe, la app usa la memoria del proceso.

### Seguridad
- Límite de solicitudes por IP o por usuario en login, registro, recuperación de contraseña, pagos y comprobantes. Al superarlo se responde 429 con `Retry-After`.
- Cabeceras de seguridad: CSP (sin `unsafe-inline` en scripts), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy` y HSTS en producción.
- Cookie de sesión `httpOnly`, `sameSite=lax` y `secure` en producción. En producción es obligatorio definir `SESSION_SECRET`.
- CSRF validado en todos los formularios POST. El cuerpo de las solicitudes está limitado a 16 kB.
- Validaciones del retorno de Webpay: no confirma un pago con el token equivocado, no reembolsa dos veces y revisa que monto y orden coincidan.
- Migración 011: políticas RLS reforzadas para pagos y perfiles vecinales.

### Corregido
- **DEF-01.** La app no iniciaba y 7 de 11 archivos de prueba fallaban por un import de `transbank-sdk`, que es un módulo CommonJS. Ahora se importa por defecto y se desestructura.
- **DEF-03.** El tag `rc1` no incluía Webpay ni el refuerzo de seguridad. `rc2` sí los incluye.

### Infraestructura y documentación
- CI con GitHub Actions: instalación limpia, pruebas en Node 22 y 24, compilación del CSS, revisión de que `.env` no esté versionado y una auditoría de dependencias que todavía no bloquea.
- Se agregaron el manual de usuario, la guía de despliegue, el runbook, la guía de recuperación, la arquitectura, el backlog final y el registro de riesgos.
- Pruebas automatizadas: 52 casos en 11 archivos, entre ellos los de pagos y seguridad.

---

## Funcionalidades incluidas en v1.0.0

- Cartelera con filtros (Deportes, Salud, Sociales), búsqueda y mapa de recintos (OpenStreetMap).
- Registro vecinal con RUT, teléfono y correo, verificado con un código de 4 dígitos. Login, cierre de sesión y recuperación de contraseña.
- Favoritos, con aviso por correo cuando una actividad llena vuelve a tener cupos.
- Inscripción con control de cupos ante solicitudes simultáneas. Impide inscripciones duplicadas.
- Cancelación de inscripciones, con reembolso si corresponde.
- Recordatorio por correo 24 horas antes de la actividad, para confirmar asistencia o liberar el cupo.
- Panel de organizadores en `/admin`: crear, editar y eliminar actividades, con imagen (se convierte a WebP), ubicación en el mapa, capacidad, estado y cuota.
- Páginas informativas: Disciplinas, Equipo y Contacto.

---

## Limitaciones conocidas

| ID | Limitación | Impacto | Qué hacer mientras tanto |
|---|---|---|---|
| DEF-02 | `npm audit --omit=dev` reporta `body-parser` y `multer` (alta, denegación de servicio) y `qs` (moderada) | Riesgo de denegación de servicio si se expone públicamente | Usar solo en entorno de pruebas. Se corrige con `npm audit fix` (SEC-05) |
| DEF-04 | No hay endpoint de salud (`/salud`) | Una falla se detecta abriendo páginas o leyendo la consola | Ver [docs/runbook.md](docs/runbook.md) |
| LIM-01 | Webpay solo en ambiente de integración | No se cobra dinero real | Cobros reales requieren contrato con Transbank (FUT-01) |
| LIM-02 | Con `NODE_ENV=production` se exigen HTTPS, `SESSION_SECRET` y credenciales reales de Transbank | Sin eso, Webpay queda desactivado | Para evaluar, no definir `NODE_ENV` |
| LIM-03 | El límite de solicitudes y el proceso en segundo plano viven en la memoria de un solo proceso Node | Con varias instancias, los límites no se comparten | Ejecutar una sola instancia |
| LIM-04 | Las migraciones de base de datos no tienen reversión automática | Volver a una versión anterior no deshace cambios del esquema | Respaldar Supabase antes de migrar ([docs/recovery.md](docs/recovery.md)) |
| LIM-05 | El formulario de Contacto es de demostración: no envía ni guarda datos | Las consultas no llegan | Usar el teléfono o el correo publicados |
| LIM-06 | El recordatorio y los avisos dependen de que la app esté encendida y de que el SMTP esté configurado | Con la app apagada no se envían correos | Mantener el proceso activo |
| LIM-07 | Las pruebas JMeter de inscripciones y cancelaciones se retiraron el 13-12-2026. Quedan las de estrés y registros (`evidence/pruebasJmeter/`), con resultados guardados solo para registros | La concurrencia del último cupo (AC-05.4) se respalda en la función SQL, sin prueba de carga | Ejecutar la prueba de estrés y guardar sus resultados en la semana 17 |
| LIM-08 | No hay despliegue público con dominio | Solo funciona localmente | Fuera de alcance (FUT-01) |

---

## Pendiente para v1.0.0

- [ ] Cerrar DEF-02: actualizar las dependencias y repetir `npm test` y `npm audit`.
- [ ] Validación por un tercero en un equipo limpio (DEP-01, TRF-01 a TRF-05).
- [ ] Ejecutar y registrar los criterios de aceptación de punta a punta (AC-05, AC-PAG-01) y la prueba JMeter de estrés (RNF-REN-01).
- [ ] Acta de aceptación firmada.
- [ ] Crear el tag `v1.0.0` sobre el commit validado y publicar el release con estas notas.

---

## Historial de versiones

| Versión | Fecha | Contenido |
|---|---|---|
| `v1.0.0-rc2` | 12-12-2026 | Webpay Plus, refuerzo de seguridad, corrección de DEF-01 y CI |
| `v1.0.0-rc1` | 16-11-2026 | Cartelera, cuentas vecinales, favoritos, inscripciones, cancelación, recuperación de contraseña, mapa, avisos y recordatorios, panel de organizadores y planes JMeter |
