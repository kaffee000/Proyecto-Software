# Registro final de riesgos · Muni Sport

- **Versión:** `v1.0.0` (candidata `v1.0.0-rc2`)
- **Fecha de corte:** 13-12-2026 (Semana 16)
- **Revisión:** en cada reunión de la Semana 17 y antes de crear el tag `v1.0.0`.

**Escala:** probabilidad (P) e impacto (I) de 1 (bajo) a 3 (alto). **Nivel = P × I**: 1–2 bajo · 3–4 medio · 6–9 alto.

---

## 1. Riesgos abiertos

| ID | Riesgo | Causa | P | I | Nivel | Mitigación (preventiva) | Contingencia (si ocurre) | Responsable | Estado |
|---|---|---|---|---|---|---|---|---|---|
| RSK-04 | Vulnerabilidades en dependencias permiten una denegación de servicio | DEF-02: `body-parser`, `multer` (alta), `qs` (moderada) | 2 | 3 | **6 Alto** | `npm audit fix` + pruebas (SEC-05); hacer que la auditoría bloquee el CI | Usar solo en entorno de pruebas; no exponer públicamente | Joaquín Silva | Abierto |
| RSK-05 | El tercero no logra instalar el producto en la prueba de transferencia | Documentación incompleta o pasos implícitos | 2 | 3 | **6 Alto** | Seguir [deploy.md](../docs/deploy.md) en un equipo limpio antes de la S17 | Corregir la guía en el momento y repetir; registrar el hallazgo | Martin Aguayo | Abierto |
| RSK-06 | Falta evidencia de aceptación (E2E, JMeter y concurrencia) para la defensa | Pruebas sin resultados guardados; las pruebas JMeter de inscripciones y cancelaciones se retiraron, así que el último cupo disputado (AC-05.4) no tiene prueba de carga | 3 | 2 | **6 Alto** | Ejecutar QA-01 y guardar capturas y reportes en `evidence/` | Mostrar la ejecución en vivo durante la defensa | Felipe Oróstica | Abierto |
| RSK-02 | Un servicio externo no está disponible durante la demo o la evaluación | Dependencia de Supabase, SMTP y Transbank (integración) | 2 | 3 | **6 Alto** | Revisar los servicios antes de la demo; reactivar Supabase si se pausó por inactividad | Runbook INC-02 a INC-04; video o capturas de respaldo del flujo | Equipo | Abierto |
| RSK-07 | Se pierden datos al migrar o al volver de versión | Las migraciones no tienen reversión automática (LIM-04) | 1 | 3 | 3 Medio | Respaldo antes de cada migración ([recovery.md](../docs/recovery.md) §2) | Restaurar el respaldo en un proyecto nuevo (R-02) | Joaquín Silva | Abierto |
| RSK-08 | Se filtra un secreto (`service_role`, SMTP) | Capturas, documentos o commits con `.env` | 1 | 3 | 3 Medio | `.env` en `.gitignore`; el CI revisa que no esté versionado; los documentos solo usan placeholders | Rotar la clave de inmediato (R-04) | Equipo | Abierto |
| RSK-09 | El conocimiento de un módulo está concentrado en una sola persona | Pagos y seguridad los desarrolló principalmente una persona; correos y avisos, otra | 2 | 2 | 4 Medio | Documentación de arquitectura y runbook; revisión cruzada en PR | Escalamiento según el runbook §6 | Equipo | Abierto |
| RSK-10 | Se integran cambios sin revisión y rompen `main` | Antes se subían archivos directamente («Add files via upload») | 2 | 2 | 4 Medio | PR obligatorio con revisor + CI; protección de rama en `main` | Volver al último tag (R-01) | Felipe Oróstica | Abierto |
| RSK-11 | Muchos usuarios detrás de una misma IP quedan bloqueados por el límite de solicitudes | Límites por IP y en memoria (ARQ-01) | 2 | 1 | 2 Bajo | Ajustar los límites antes de una prueba de carga | Esperar la ventana o reiniciar (runbook INC-08) | Sergio Arellano | Abierto |
| RSK-12 | Pago cobrado sin cupo disponible | Un pago tardío confirmado después de que venció la reserva | 1 | 2 | 2 Bajo | Reembolso automático del pago tardío; estado `requiere_reembolso_manual` | Reembolso manual en Transbank (runbook INC-05) | Sergio Arellano | Abierto |
| RSK-13 | Uso de datos personales reales en pruebas | RUT, teléfonos y correos en los CSV de JMeter o en la base de pruebas | 1 | 2 | 2 Bajo | Solo usar datos ficticios; base de pruebas separada | Borrar los datos y avisar | Equipo | Abierto |

---

## 2. Riesgos cerrados o mitigados en el corte

| ID | Riesgo | Cómo se cerró | Evidencia | Estado |
|---|---|---|---|---|
| RSK-01 | Un cambio de versión en una dependencia rompe el arranque (pasó con `transbank-sdk`, DEF-01) | Se corrigió el import; `npm ci` con lockfile; CI en cada push y PR con Node 22 y 24 | rc2 `41c7191`, CI en verde | **Mitigado** |
| RSK-03 | La versión etiquetada no corresponde a la mostrada (DEF-03) | Se publicó rc2 con todo el alcance; el despliegue se hace desde tags | Release `v1.0.0-rc2` | **Mitigado** |
| RSK-14 | La app no se puede operar ni recuperar sin el equipo original | Se crearon runbook, guía de recuperación, guía de despliegue y arquitectura | `docs/` (13-12-2026) | **Mitigado**. Falta validarlo con un tercero |

---

## 3. Riesgos aceptados (fuera del corte)

| ID | Riesgo | Razón para aceptarlo | Plan futuro |
|---|---|---|---|
| FUT-01 | No hay cobros reales ni despliegue público | El alcance académico se cumple en el ambiente de integración | Contrato con Transbank, HTTPS y `NODE_ENV=production` |
| RSK-15 | Una sola instancia: sin alta disponibilidad (ARQ-02, ARQ-03) | La carga esperada en la evaluación es baja | Proceso en segundo plano y límites en almacenamiento compartido (FUT-05) |
| RSK-16 | No hay endpoint de salud (DEF-04) | Se compensa con el procedimiento del runbook | OPS-01 si alcanza el tiempo; si no, en la próxima versión |

---

## 4. Mapa de calor (riesgos abiertos)

| Impacto ↓ / Probabilidad → | 1 Baja | 2 Media | 3 Alta |
|---|---|---|---|
| **3 Alto** | RSK-07, RSK-08 | RSK-04, RSK-05, RSK-02 | — |
| **2 Medio** | RSK-12, RSK-13 | RSK-09, RSK-10 | RSK-06 |
| **1 Bajo** | — | RSK-11 | — |

**Riesgos a vigilar antes de crear `v1.0.0`:** RSK-04, RSK-05, RSK-06 y RSK-02. Están ligados a SEC-05, TRF-01, QA-01 y a la preparación de la demo del [backlog final](../product/backlog-final.md).
