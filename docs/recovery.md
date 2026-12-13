# Guía de recuperación · Muni Sport

Explica cómo **respaldar** y **recuperar** Muni Sport ante fallas graves: una versión defectuosa, pérdida o daño de datos, la caída de un proveedor o la filtración de secretos. Para incidentes de operación diaria, vea [runbook.md](runbook.md).

- **Versión:** `v1.0.0` (candidata `v1.0.0-rc2`)

---

## 1. Qué se puede recuperar y de dónde

| Activo | Fuente de recuperación | Responsable |
|---|---|---|
| Código | Tags de GitHub (`v1.0.0-rc1`, `v1.0.0-rc2`, `v1.0.0`) | Equipo |
| Dependencias | `package-lock.json` + `npm ci` | Automático |
| Esquema de base de datos | `supabase/migrations/` (001 a 011) | Equipo |
| Datos (actividades, vecinos, inscripciones, pagos) | Respaldo manual (sección 2) | Operador |
| Cuentas de usuario (Auth) | Respaldo del esquema `auth` en el mismo volcado | Operador |
| Configuración (`.env`) | Copia segura **fuera** del repositorio + [deploy.md](deploy.md) sección 4 | Operador |
| Imágenes subidas | `src/public/images/` del servidor (no están en Git si se subieron en uso) | Operador |
| Pagos | Portal de Transbank (fuente oficial de cobros y reembolsos) | Operador |

**Objetivos** (propuestos para la evaluación):
- **RTO** (tiempo máximo para volver a operar): 30 minutos para el código y 2 horas con restauración de datos.
- **RPO** (pérdida de datos máxima aceptable): 24 horas, el tiempo entre respaldos diarios.

---

## 2. Respaldo

### 2.1 Base de datos
El plan gratuito de Supabase no ofrece respaldos descargables desde el panel, así que se usa un volcado manual con la CLI de Supabase.

1. En Supabase, presione **Connect** y copie la **connection string** (URI) de tipo *Session pooler*. Reemplace `[YOUR-PASSWORD]` por la contraseña de la base de datos.
2. Genere el volcado desde la carpeta de respaldos, **fuera del repositorio**. Se necesita Docker (Docker Desktop) instalado y abierto:

   ```powershell
   $db = "postgresql://postgres.<ref>:<password>@<host>:5432/postgres"
   $fecha = Get-Date -Format "yyyyMMdd-HHmm"
   npx supabase db dump --db-url $db -f "esquema-$fecha.sql"
   npx supabase db dump --db-url $db --data-only -f "datos-$fecha.sql"
   ```

3. Guarde los archivos en un lugar seguro y privado. Contienen datos personales y hashes de contraseñas: **nunca** los suba a GitHub.

**Cuándo respaldar:** todos los días durante la evaluación, **siempre** antes de ejecutar una migración nueva y antes de cambiar de versión.

### 2.2 Configuración e imágenes
- Guarde una copia de `.env` en un gestor de contraseñas o carpeta privada.
- Copie `src/public/images/` si se subieron imágenes desde el panel de organizadores.

---

## 3. Escenarios de recuperación

### R-01 · La versión nueva falla (volver a la versión anterior)
**Cuándo:** la prueba de humo falla después de actualizar, o aparece un defecto bloqueante.

1. Detenga la app (`Ctrl + C`).
2. Vuelva al último tag estable:
   ```powershell
   git fetch --tags
   git checkout v1.0.0-rc2
   npm ci
   npm run build:css
   npm run dev
   ```
3. Repita la prueba de humo ([deploy.md](deploy.md) sección 8).
4. **Si la versión fallida ejecutó migraciones nuevas:** el código anterior podría no ser compatible con el esquema nuevo, porque **las migraciones no tienen reversión automática**. Siga R-02 con el respaldo tomado antes de migrar.
5. Registre el defecto como DEF-xx y corríjalo en una rama, con PR y CI en verde, antes de volver a intentarlo.

**Volver a la versión actual:** `git checkout main` (o el tag nuevo) y `npm ci`.

### R-02 · Datos dañados o borrados por error
**Cuándo:** se eliminó una actividad o tabla por error, o una migración dejó datos inconsistentes.

**Si el daño es puntual** (una actividad borrada):
1. Busque la fila en `datos-<fecha>.sql` y vuelva a insertarla desde **SQL Editor**.

**Si el daño es general:**
1. Cree un **proyecto Supabase nuevo** (es más seguro que sobrescribir el dañado).
2. Restaure el esquema y luego los datos con `psql`, que viene con PostgreSQL:
   ```powershell
   psql "<connection-string-del-proyecto-nuevo>" -f esquema-<fecha>.sql
   psql "<connection-string-del-proyecto-nuevo>" -f datos-<fecha>.sql
   ```
   Si no tiene `psql`, puede pegar el contenido en **SQL Editor** (para volcados pequeños).
3. Si no hay respaldo: ejecute las migraciones 001 a 011 en el proyecto nuevo. Se recuperan el esquema y los datos iniciales, pero **no** los datos creados por usuarios.
4. Actualice `SUPABASE_URL` y las claves en `.env`. Configure de nuevo la URL de redirección de Auth ([deploy.md](deploy.md) sección 3).
5. Reinicie la app y ejecute la consulta C-04 del [runbook](runbook.md) para confirmar que los cupos son consistentes.

### R-03 · Caída prolongada de un proveedor externo

| Proveedor | Qué sigue funcionando | Qué hacer |
|---|---|---|
| Supabase | Páginas informativas (Disciplinas, Contacto) | Esperar o seguir R-02 con un proyecto nuevo. Avisar a los usuarios |
| SMTP | Todo excepto los correos. Las inscripciones siguen siendo válidas | Cambiar a otra cuenta SMTP en `.env` y reiniciar |
| Transbank | Actividades gratuitas | Pausar las actividades con cuota desde el panel (estado **Pausada**) hasta que vuelva |
| OpenStreetMap / unpkg | Todo excepto los mapas | Ninguna acción |

Los pagos que quedan a medias durante una caída de Transbank vencen solos a los 10 minutos y liberan su cupo. Revise la consulta C-01 del runbook cuando el servicio vuelva.

### R-04 · Filtración de un secreto
**Cuándo:** `.env` o una clave aparece en GitHub, en una captura, en un chat o en un documento.

1. **Rote el secreto de inmediato.** Borrarlo del repositorio no basta, porque queda en el historial y en copias.

   | Secreto | Dónde rotarlo |
   |---|---|
   | `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Settings → API Keys → generar una nueva y revocar la anterior |
   | Contraseña de base de datos | Supabase → Settings → Database → Reset password |
   | `SMTP_PASS` | Cuenta de Google → Contraseñas de aplicación → revocar y crear una nueva |
   | `SESSION_SECRET` | Generar uno nuevo ([deploy.md](deploy.md) sección 4). Cierra todas las sesiones |
   | `TBK_API_KEY` (producción) | Contactar a Transbank |

2. Actualice `.env` y reinicie.
3. Si el archivo se subió a Git: quítelo con `git rm --cached .env`, haga commit y revise que `.env` siga en `.gitignore`. El CI falla si `.env` queda versionado.
4. Revise en Supabase (**Logs**) si hubo accesos extraños durante la exposición.
5. Registre el incidente y avise al equipo y al docente.

### R-05 · Pérdida del equipo donde corre la app
1. En otro equipo, siga [deploy.md](deploy.md) completo con el mismo tag.
2. Use el `.env` respaldado (sección 2.2). Si lo perdió, obtenga las claves de nuevo y rote las que estaban en el equipo perdido (R-04).
3. Restaure las imágenes subidas desde su respaldo.

### R-06 · Error al aplicar una migración
1. **No ejecute las migraciones siguientes.**
2. Lea el error en SQL Editor. Las migraciones usan `if not exists` y `create or replace`, así que la mayoría se puede volver a ejecutar después de corregir la causa.
3. Si dejó el esquema a medias y no se puede corregir, siga R-02 con el respaldo previo.

---

## 4. Ensayo de recuperación

Haga al menos **un ensayo antes de la entrega**. Use un entorno de pruebas, nunca datos reales.

| Ensayo | Cómo | Evidencia |
|---|---|---|
| E-01 · Volver de versión (R-01) | `git checkout v1.0.0-rc1`, `npm ci`, iniciar, prueba de humo. Luego volver a rc2 | Captura de la consola y tiempo total |
| E-02 · Respaldo y restauración (R-02) | Volcar la base de pruebas, restaurarla en un proyecto nuevo y comparar la cantidad de actividades | Archivos de volcado (sin subirlos), captura de Table Editor |
| E-03 · Rotación de secreto (R-04) | Rotar `SESSION_SECRET` y confirmar que las sesiones se cierran | Captura antes y después |

Registre: fecha, responsable, tiempo real contra el RTO y problemas encontrados. Si algo no funciona como dice esta guía, corrija la guía.
