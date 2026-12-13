# Runbook de operación · Muni Sport

Guía para **operar** Muni Sport día a día: cómo iniciarla y detenerla, qué revisar, cómo leer los registros y qué hacer ante cada incidente conocido. Para restaurar datos o volver a una versión anterior, vea [recovery.md](recovery.md).

- **Versión:** `v1.0.0` (candidata `v1.0.0-rc2`)
- **Responsable de operación durante la evaluación:** equipo Muni Sport (INF524)

---

## 1. Componentes que se operan

| Componente | Dónde vive | Qué pasa si falla |
|---|---|---|
| Servidor Node/Express | Proceso `node src/index.js` (o `npm run dev`) | El sitio completo deja de responder |
| Proceso en segundo plano | Dentro del mismo proceso Node. Corre cada 60 s | No se envían avisos ni recordatorios, y los pagos vencidos no liberan su cupo |
| Supabase (Postgres + Auth) | Proyecto en supabase.com | Sin cartelera, sin login, sin inscripciones |
| SMTP | Por ejemplo, Gmail | No llegan los códigos, las confirmaciones, los avisos ni los recordatorios |
| Transbank Webpay Plus | Ambiente de integración | No se pueden pagar cuotas; las actividades gratuitas siguen funcionando |
| OpenStreetMap / unpkg | Servicios externos | Los mapas no cargan; el resto funciona |

El detalle de cada componente está en [architecture.md](architecture.md).

---

## 2. Operaciones de rutina

### Iniciar
```powershell
cd Proyecto-Software
npm run dev
```
Para verificar el inicio, revise que la consola muestre `Server on port 3000` y que **no** aparezcan:
- `Supabase no está configurado…`
- `[Muni Sport Sesiones] Usando almacén en memoria acotado…`

### Detener
Presione `Ctrl + C` en la consola. Los pagos que estaban en curso se concilian solos en el próximo inicio: el proceso en segundo plano corre apenas arranca la app.

### Reiniciar
Detenga e inicie de nuevo. Las sesiones de los usuarios se mantienen, porque se guardan en `public.app_sessions`. Los contadores de límite de solicitudes vuelven a cero.

### Revisión diaria (5 minutos)

| N.º | Qué revisar | Cómo | Valor esperado |
|---|---|---|---|
| D-01 | El sitio responde | Abrir `http://localhost:3000` | La cartelera carga |
| D-02 | Errores en la consola | Revisar la salida del proceso | Sin líneas `Error` ni `No se pudo` repetidas |
| D-03 | No hay pagos atascados | Consulta C-01 (sección 4) | 0 filas |
| D-04 | No hay reembolsos manuales pendientes | Consulta C-02 | 0 filas |
| D-05 | La cola de avisos no está atascada | Consulta C-03 | Sin filas `fallido` ni `pendiente` antiguas |
| D-06 | El CI está en verde | Pestaña **Actions** en GitHub | Último run ✔ |

> No hay endpoint `/salud` todavía (DEF-04). Mientras tanto, D-01 y D-02 cumplen esa función.

---

## 3. Registros (logs)

La app escribe en la **consola** del proceso, sin archivos de log. Para guardar la salida en un archivo:

```powershell
npm run dev *>&1 | Tee-Object -FilePath logs-munisport.txt
```

| Mensaje en consola | Significado | Ir a |
|---|---|---|
| `Supabase no está configurado…` | Faltan `SUPABASE_URL` o la clave pública | INC-02 |
| `[Muni Sport Sesiones] Usando almacén en memoria acotado (…)` | No existe `app_sessions` o Supabase no responde | INC-02 |
| `Error consultando actividades en Supabase:` | Supabase caído o con un error de red | INC-02 |
| `Error enviando el código de verificación por correo:` | Falla de SMTP | INC-03 |
| `No se pudo enviar una notificación de cupo:` / `No se pudo enviar un recordatorio de asistencia:` | Falla de SMTP en el proceso en segundo plano | INC-03 |
| `No se pudo iniciar la transacción en Webpay:` | Transbank no responde o está mal configurado | INC-04 |
| `Webpay requiere SUPABASE_SERVICE_ROLE_KEY configurada en .env.` | Falta la clave `service_role` | INC-04 |
| `Error solicitando reembolso en Webpay:` | Falló el reembolso. La inscripción sigue activa | INC-05 |
| `Pago tardío sin cupos requiere reembolso manual:` | Se cobró, pero ya no quedaban cupos | INC-05 |
| `Discrepancia de integridad…` | El monto o la orden informados por Transbank no coinciden | INC-06 |
| `No se pudo procesar la cola en segundo plano:` | Error general del proceso en segundo plano | INC-07 |
| `Error atendiendo la solicitud:` | Error no controlado en una página | INC-01 |

---

## 4. Consultas de diagnóstico (Supabase → SQL Editor)

Son solo de lectura, así que se pueden ejecutar sin riesgo.

**C-01 · Pagos atascados (más de 15 minutos sin terminar)**
```sql
select buy_order, user_id, actividad_id, estado, monto, expira_at
from public.pagos_inscripcion
where estado in ('iniciado', 'pendiente', 'confirmando')
  and expira_at < now() - interval '5 minutes'
order by expira_at;
```

**C-02 · Pagos que requieren reembolso manual**
```sql
select buy_order, user_id, actividad_id, monto, authorization_code, estado
from public.pagos_inscripcion
where estado = 'requiere_reembolso_manual';
```

**C-03 · Avisos de cupo pendientes o fallidos**
```sql
select id, actividad_id, estado, intentos, creada_at, ultimo_error
from public.notificaciones_cupo
where estado in ('pendiente', 'procesando', 'fallido')
order by creada_at;
```

**C-04 · Actividades con sobrecupo (debe devolver 0 filas)**
```sql
select id, nombre, cupos_totales, cupos_ocupados
from public.actividades
where cupos_totales is not null
  and cupos_ocupados > cupos_totales;
```

Estados posibles de un pago (`pagos_inscripcion.estado`): `iniciado`, `pendiente`, `confirmando`, `autorizado`, `rechazado`, `anulado_usuario`, `expirado`, `error_inicio`, `reembolso_en_curso`, `reembolsado` y `requiere_reembolso_manual`.

---

## 5. Incidentes

Cada incidente indica cómo detectarlo, qué hacer y cómo confirmar que se resolvió. Anote cada incidente en la bitácora (sección 7).

### INC-01 · La app no inicia o muestra errores en todas las páginas
**Señales:** el comando termina con un error, o todas las páginas muestran «No se pudo completar la solicitud».
1. Lea el primer error de la consola.
2. Si dice `Cannot find package`, ejecute `npm ci`.
3. Si es `SyntaxError` en `webpay.js`, la versión es anterior a rc2 (DEF-01). Cambie a `v1.0.0-rc2` o posterior.
4. Si es `Define SESSION_SECRET…`, defina el secreto o quite `NODE_ENV=production`.
5. Si es `EADDRINUSE`, el puerto está ocupado: cambie `PORT` o cierre el otro proceso.
6. Ejecute `npm test`. Si falla, vuelva al último tag estable ([recovery.md](recovery.md), R-01).

**Resuelto cuando:** aparece `Server on port 3000` y la cartelera carga.

### INC-02 · Supabase no disponible o mal configurado
**Señales:** la cartelera muestra un aviso, el login falla y aparecen los mensajes de la sección 3.
1. Revise `SUPABASE_URL` y la clave en `.env`.
2. En el dashboard de Supabase, revise si el proyecto está **pausado**. Los proyectos gratuitos se pausan por inactividad: presione **Restore**.
3. Revise https://status.supabase.com.
4. Si aparece el aviso de sesiones en memoria, revise que exista `public.app_sessions` (migración 011) y que esté definida `SUPABASE_SERVICE_ROLE_KEY`.
5. Reinicie la app.

**Resuelto cuando:** la cartelera carga sin aviso y el login funciona. Mientras dure, el resto del sitio informativo sigue disponible.

### INC-03 · No llegan los correos
**Señales:** los vecinos no reciben el código o la confirmación, y la consola muestra errores de correo.
1. Revise `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` y `SMTP_PASS`. En Gmail, `SMTP_PASS` debe ser una **contraseña de aplicación** de 16 caracteres.
2. Si la contraseña de aplicación fue revocada, genere una nueva, actualice `.env` y reinicie.
3. Pida al vecino que revise la carpeta de spam y use **Reenviar código** (máximo 3 veces).

**Resuelto cuando:** un registro de prueba recibe el código. Las inscripciones hechas durante la falla siguen siendo válidas.

### INC-04 · No se puede pagar con Webpay
**Señales:** «No pudimos iniciar el pago en Webpay Plus» y errores de Webpay en la consola.
1. Revise que `TBK_ENV=integration` y que `NODE_ENV` **no** sea `production`, salvo que tenga credenciales reales.
2. Revise que esté definida `SUPABASE_SERVICE_ROLE_KEY`.
3. Revise la conectividad con `webpay3gint.transbank.cl`.
4. Mientras tanto, las actividades gratuitas siguen funcionando. Avise a los inscritos si es necesario.

**Resuelto cuando:** un pago con la tarjeta de prueba muestra el comprobante.

### INC-05 · Reembolso fallido o reembolso manual pendiente
**Señales:** el vecino ve «No pudimos procesar el reembolso en Webpay», o la consulta C-02 devuelve filas.
1. Si el reembolso falló, la inscripción **sigue activa**. Pida al vecino que reintente en unos minutos.
2. Para `requiere_reembolso_manual` (se cobró, pero ya no había cupo): con la `buy_order` y el `authorization_code`, haga el reembolso desde el portal de Transbank. En integración no hay dinero real: basta con registrar el caso.
3. Registre la orden y la acción en la bitácora.

**Resuelto cuando:** C-02 devuelve 0 filas y el pago queda `reembolsado`.

### INC-06 · Discrepancia de integridad en un pago
**Señales:** la consola muestra `Discrepancia de integridad…`.
1. **No confirme el pago a mano.** La app ya intentó revertirlo.
2. Busque la `buy_order` en `pagos_inscripcion` y compare el monto con la actividad.
3. Si el cobro quedó aprobado en Transbank, trátelo como INC-05.
4. Escale al equipo: puede indicar una manipulación o un error en el código.

### INC-07 · Pagos atascados o avisos que no salen
**Señales:** C-01 devuelve filas, o los vecinos no reciben avisos ni recordatorios.
1. Confirme que la app esté encendida: el proceso en segundo plano solo corre mientras el proceso Node está vivo.
2. Busque `No se pudo procesar la cola en segundo plano:` en la consola.
3. Revise que `SUPABASE_SERVICE_ROLE_KEY` esté definida. Sin ella, el proceso en segundo plano no se inicia.
4. Revise `APP_URL` y SMTP. Sin ellos, los avisos y recordatorios no se envían, aunque los pagos vencidos sí se concilian.
5. Reinicie la app. La primera ejecución ocurre al iniciar.

**Resuelto cuando:** C-01 devuelve 0 filas y llega un recordatorio de prueba.

### INC-08 · Muchos usuarios reciben «Realizaste demasiados intentos seguidos»
1. Es el límite de solicitudes. Por ejemplo, el login permite 10 intentos cada 15 minutos por IP.
2. Si es un ataque, no haga nada: el límite está protegiendo la app.
3. Si es una prueba legítima (JMeter, o muchos usuarios detrás de la misma IP), espere a que pase la ventana o reinicie la app, lo que pone los contadores en cero.

---

## 6. Escalamiento

| Nivel | Quién | Cuándo |
|---|---|---|
| 1 | Operador de turno (integrante del equipo) | Cualquier incidente de este runbook |
| 2 | Responsable del módulo: pagos y seguridad, Sergio Arellano; correos, avisos y Supabase, Joaquín Silva | No se resuelve en 30 minutos, o INC-05 / INC-06 |
| 3 | Equipo completo y docente | Pérdida de datos o filtración de secretos ([recovery.md](recovery.md)) |

---

## 7. Bitácora de incidentes

Copie esta tabla en el acta o en un issue de GitHub por cada incidente:

| Fecha y hora | ID | Síntoma | Acción tomada | Resultado | Tiempo de recuperación | Responsable |
|---|---|---|---|---|---|---|
| | | | | | | |
