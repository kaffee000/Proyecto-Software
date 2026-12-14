# Backlog final y corte de versión · Muni Sport

- **Versión:** `v1.0.0` (candidata `v1.0.0-rc2`, commit `41c7191`)
- **Fecha de corte:** 13-12-2026 (Semana 16)
- **Regla de corte:** entra en `v1.0.0` solo lo que ya está implementado y probado, más las tareas de cierre que **reducen riesgo** de la liberación: corrección de defectos, documentación y validación. No se agregan funcionalidades nuevas después de rc2.

Estados: **Hecho** (implementado, con prueba o evidencia) · **Hecho, falta evidencia** (implementado, falta registrar la prueba) · **En curso** · **Pendiente** · **Fuera de alcance**.

---

## 1. Funcionalidades incluidas en v1.0.0

| ID | Ítem | Criterios de aceptación | Evidencia | Estado |
|---|---|---|---|---|
| PBI-01 | Catálogo dinámico desde Supabase (`/`, `/event`) | AC-01.1 muestra actividades reales; AC-01.2 avisa si la base de datos no está disponible | Revisión manual (TC-01) | Hecho, falta evidencia |
| PBI-02 | Filtrado y búsqueda dinámica | AC-02.1 a AC-02.3: filtros sin recargar la página y búsqueda por nombre o lugar | Revisión manual (TC-02) | Hecho, falta evidencia |
| PBI-03 | Autenticación y cuentas vecinales con código de 4 dígitos | AC-03.1 registro e inicio de sesión; validación de RUT, teléfono y correo | `vecino.test.js`, `auth-and-hardening.test.js`, TC-07 | Hecho |
| PBI-04 | Gestión de favoritos | AC-04.1 el corazón guarda o quita; AC-04.2 la vista `/favoritos` | Revisión manual | Hecho, falta evidencia |
| PBI-05 | Inscripción atómica con reserva de cupos | AC-05.1 a AC-05.4: cupo, sin duplicados, último cupo disputado | Función SQL con bloqueo de fila y clave primaria (actividad, usuario), `webpay-security.test.js`, prueba manual TC-05/TC-06 | Hecho, falta evidencia E2E. La prueba JMeter de inscripciones se retiró el 13-12-2026: AC-05.4 no tiene prueba de carga |
| PBI-06 | Panel de organizadores (CRUD) | AC-06.1 a AC-06.4: solo organizadores; crear, editar y eliminar; validaciones | `auth-and-hardening.test.js`, TC-08 | Hecho |
| PBI-07 \* | «Mis inscripciones» y cancelación con liberación de cupo | AC-CAN: el cupo vuelve a estar disponible | `webpay-security.test.js` | Hecho |
| PBI-08 \* | Recuperación de contraseña y correo de confirmación de inscripción | El enlace funciona; hay límite de solicitudes | `password-recovery.test.js`, `correos.test.js` | Hecho |
| PBI-09 \* | Mapa de recintos (OpenStreetMap) y ubicación en el panel | El marcador se puede mover; las coordenadas se guardan | Revisión manual | Hecho, falta evidencia |
| PBI-10 \* | Avisos de cupo a favoritos y recordatorio de asistencia de 24 h | AC-ASI-01: responder «no asistiré» libera el cupo y avisa | `asistencia.test.js`, `notificaciones.test.js` | Hecho |
| PBI-11 \* | Pago de cuotas con Webpay Plus y reembolso con 48 h de anticipación | AC-PAG-01, AC-REE-01 | `pagos.test.js`, `webpay.test.js`, `webpay-security.test.js` | Hecho, falta E2E en integración |
| PBI-12 \* | Refuerzo de seguridad (CSP, límites de solicitudes, sesiones persistentes, CSRF) | RNF-SEG-01: 429 con `Retry-After` | `auth-and-hardening.test.js` | Hecho |

\* IDs asignados al hacer el corte, para funcionalidades que se agregaron después del backlog original (PBI-01 a PBI-06). Si el equipo usa otra numeración, ajústenlos.

---

## 2. Tareas de cierre (Semanas 16–17)

Ordenadas por prioridad. Son las únicas tareas que se aceptan antes de crear el tag `v1.0.0`.

| Prioridad | ID | Tarea | Por qué entra | Responsable | Estado |
|---|---|---|---|---|---|
| 1 | DEF-01 | Corregir el import de `transbank-sdk` (la app no iniciaba) | Bloqueante | Sergio Arellano | **Hecho** (rc2) |
| 2 | REL-01 | CI en GitHub Actions + release candidata | Reproducibilidad y trazabilidad | Sergio Arellano / Felipe Oróstica | **Hecho** (rc2, CI en verde) |
| 3 | SEC-05 | Actualizar dependencias vulnerables (`body-parser`, `multer`, `qs`) y hacer que la auditoría bloquee el CI | Cierra DEF-02 (alta) | Joaquín Silva | Pendiente |
| 4 | DOC-01 | Manual de usuario, notas de versión, despliegue, runbook, recuperación, arquitectura, backlog y riesgos | Transferencia | Equipo | **Hecho en borrador** (13-12-2026). Falta que lo valide un tercero |
| 5 | QA-01 | Ejecutar y registrar E2E (TC-01, TC-02, TC-05, TC-06, AC-PAG-01) y JMeter de estrés (RNF-REN-01) | Evidencia de aceptación (GATE-02) | Felipe Oróstica / Martin Aguayo | Pendiente |
| 6 | TRF-01 | Instalación y recorrido por un tercero en un equipo limpio (DEP-01, TRF-01 a TRF-05) | GATE-05 y GATE-06 | Martin Aguayo | Pendiente (S17) |
| 7 | OPS-01 | Endpoint `GET /salud` con su prueba (DEF-04) | Operación y diagnóstico | Joaquín Silva | Pendiente. Opcional: si no alcanza, queda documentado en el runbook |
| 8 | REL-02 | Tag `v1.0.0`, release con `RELEASE_NOTES.md` y acta de aceptación | Cierre | Felipe Oróstica | Pendiente |

---

## 3. Fuera de alcance de v1.0.0 (backlog futuro)

| ID | Ítem | Motivo para no incluirlo |
|---|---|---|
| FUT-01 | Webpay en producción (cobros reales) y despliegue público con dominio y HTTPS | Requiere contrato comercial con Transbank y un entorno productivo |
| FUT-02 | Integración con la identidad municipal real (ClaveÚnica u otra) | Depende de convenios externos |
| FUT-03 | Formulario de contacto funcional | Hoy es de demostración. No es crítico para el flujo principal |
| FUT-04 | Migración de datos históricos desde MongoDB | No hay acceso a los datos originales |
| FUT-05 | Límites de solicitudes y proceso en segundo plano compartidos (Redis, `pg_cron`) para varias instancias | Solo hace falta si se escala (ARQ-01 a ARQ-03) |
| FUT-06 | Imágenes en Supabase Storage | Mejora la portabilidad (ARQ-05) |
| FUT-07 | Dividir `src/routes/index.js` por dominio | Mantenibilidad (ARQ-04). Es un cambio grande y arriesgado para hacerlo en el cierre |
| FUT-08 | Quitar `'unsafe-inline'` de `style-src` | Refuerzo menor (ARQ-11) |
| FUT-09 | Reportes y estadísticas para organizadores (asistencia, recaudación) | Funcionalidad nueva: fuera del corte |

---

## 4. Criterio de liberación de v1.0.0

`v1.0.0` se etiqueta cuando se cumplen todos estos puntos:

- [x] Sin defectos bloqueantes abiertos (DEF-01 cerrado).
- [x] `npm test` 100 % en verde en CI (52/52, Node 22 y 24).
- [ ] Sin vulnerabilidades altas en `npm audit --omit=dev` (SEC-05).
- [ ] Recorridos de aceptación registrados (QA-01).
- [ ] Instalación y recorrido de un tercero aprobados (TRF-01).
- [ ] Acta de aceptación firmada (REL-02).

Riesgos asociados: [risk/registro-final.md](../risk/registro-final.md).
