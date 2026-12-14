# Declaración de uso de IA — Muni Sport

Este documento declara en qué partes del proyecto Muni Sport el equipo se apoyó en herramientas de inteligencia artificial y cómo verificó ese apoyo antes de aceptarlo. La IA se usó como asistente: para resolver problemas de redacción, ordenar información que el equipo ya tenía, diagnosticar errores puntuales y proponer borradores que luego se revisaron y corrigieron. La responsabilidad sobre el código, la documentación y las decisiones de liberación es del equipo.

**Versión cubierta:** v1.0.0-rc2 (41c7191) y los cambios integrados en `main` hasta el 13-12-2026.

**Equipo:** Felipe Oróstica (kaffee000), Joaquín Silva (jqsilva), Sergio Arellano (kuroki-sl), Martin Aguayo (maguayot) y Juan Ortiz.

---

## 1. Herramientas utilizadas

| Herramienta | Tipo | Periodo | Quién la usó |
|---|---|---|---|
| Claude Code (modelo Claude Opus 5.5, Anthropic) | Asistente de programación y redacción | Semanas 16–17 (diciembre 2026) | Felipe Oróstica |
| Impeccable (flujo de diseño asistido por IA; carpeta `.impeccable/`) | Dirección visual y revisión de interfaz | Rediseño de octubre 2026 (commit c8dbaf6) | Joaquín Silva |

> Si otro integrante usó IA en su aporte, debe agregar una fila en esta tabla y una entrada en la sección 2.

## 2. En qué ayudó la IA

| ID | Tema | Apoyo de la IA | Archivos relacionados |
|---|---|---|---|
| IA-01 | Redacción y estilo | Corrigió problemas de redacción, ortografía y claridad; ayudó a ordenar textos que el equipo ya tenía y a unificar términos entre documentos. | Documentación del repositorio y guía de la Semana 16 |
| IA-02 | Error de arranque DEF-01 | Ayudó a diagnosticar el error del import de `transbank-sdk` (paquete CommonJS) y sugirió usar el import por defecto. | `src/services/webpay.js` |
| IA-03 | Integración continua | Ayudó a armar el workflow de GitHub Actions (instalación limpia, pruebas en Node 22 y 24, build de estilos y auditoría de dependencias). | `.github/workflows/ci.yml` |
| IA-04 | Dependencias vulnerables | Ayudó a interpretar el resultado de `npm audit` y a identificar qué paquetes actualizar. | `package.json`, `package-lock.json` |
| IA-05 | Documentación de liberación | Propuso borradores y estructura a partir del código y del README, que el equipo revisó y corrigió. | `RELEASE_NOTES.md`, `docs/deploy.md`, `docs/runbook.md`, `docs/recovery.md`, `docs/architecture.md` |
| IA-06 | Manual de usuario | Ayudó a redactar las instrucciones a partir de las pantallas y mensajes de la aplicación. | `docs/MANUAL_USUARIO.md` |
| IA-07 | Backlog y riesgos | Ayudó a ordenar y dar formato al backlog y al registro de riesgos. | `product/backlog-final.md`, `risk/registro-final.md` |
| IA-08 | Variables de entorno | Explicó cómo obtener cada valor de `.env` usando solo marcadores, sin claves reales. | Guía `.env` del equipo |
| IA-09 | Guía de la Semana 16 | Ayudó con la redacción de algunas secciones y a relacionarlas con la evidencia del repositorio. | Documento de la Semana 16 |
| IA-10 | Pruebas JMeter retiradas | Ayudó a actualizar las referencias en la documentación después de que el equipo decidió retirarlas. | Commit 706d8ed |
| IA-11 | Rediseño visual | Propuso ideas de dirección visual (colores, tipografía, cartelera como registro cronológico) y apoyó la revisión de pantallas. | `.impeccable/`, `DESIGN.md`, `PRODUCT.md` |

## 3. Qué no se delegó a la IA

- **Decisiones de alcance y liberación:** qué entra en v1.0.0, el retiro de las pruebas JMeter y la decisión Go/No-Go las tomó el equipo.
- **Credenciales:** la IA no recibió ni escribió claves de Supabase, SMTP ni Transbank. Toda la documentación usa marcadores y `.env` no está versionado.
- **Evidencia:** las capturas de aceptación, la prueba de terceros y las ejecuciones de JMeter las hizo el equipo o el receptor externo, no la IA.
- **Integración a `main`:** los cambios entraron mediante PR revisado y fusionado por el equipo (PR #1), no mediante commits directos de la IA.

## 4. Verificación humana

| Trabajo | Cómo se verificó | Resultado |
|---|---|---|
| IA-02 DEF-01 | `npm ci`, `npm test` y `npm run dev` en Node 24. | La app inicia; 52/52 pruebas en verde. |
| IA-03 CI | Ejecución en GitHub Actions sobre v1.0.0-rc2 y sobre `main`. | Pruebas en Node 22 y 24 y auditoría en verde en `main` (a789a1b). |
| IA-04 Dependencias | `npm audit --omit=dev` local y en CI. | 0 vulnerabilidades. |
| IA-05 Documentación | Revisión contra el código y la base de datos. | Se corrigieron columnas inexistentes en las consultas SQL del runbook (`cupos_totales`/`cupos_ocupados`, `notificaciones_cupo.creada_at`) y una afirmación incorrecta en la guía de despliegue. |
| IA-06 Manual | Recorrido de las pantallas descritas en la aplicación local. | Coincide con las rutas y mensajes actuales. |
| IA-07 Backlog | Revisión del equipo. | Los IDs PBI-07 a PBI-12 que la IA propuso sin fuente se marcaron para confirmar. |
| IA-08 / IA-09 | Instalación desde cero por un receptor externo siguiendo la documentación. | TRF-01 a TRF-05 cumplidos (`evidence/Terceros/`, `evidence/Aceptacion/`). |
| IA-11 Rediseño | Revisión visual en escritorio y móvil (`.impeccable/review/`). | Integrado en c8dbaf6. |

## 5. Limitaciones conocidas del uso de IA

- La IA redactó a partir del código disponible; los datos que no estaban en el repositorio (por ejemplo, la retroalimentación de la tercera defensa) no los inventó y quedaron para completar por el equipo.
- Algunos borradores tenían errores que solo se detectaron al compararlos con el esquema real (ver IA-05). Por eso todo texto técnico generado se revisa contra el código antes de aceptarlo.
- Las explicaciones de la defensa individual (sección 25) deben poder darlas los integrantes sin apoyo de la IA.
