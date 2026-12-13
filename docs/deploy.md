# Guía de despliegue · Muni Sport

Explica cómo **construir, configurar y desplegar** Muni Sport desde una versión etiquetada, en un equipo limpio.

- **Versión:** `v1.0.0` (candidata `v1.0.0-rc2`)
- **Entorno objetivo:** ejecución local o en un servidor propio, con un proyecto Supabase de pruebas y Webpay en ambiente de integración.
- **Tiempo estimado:** 30 minutos.

Documentos relacionados: [arquitectura](architecture.md) · [runbook](runbook.md) · [recuperación](recovery.md) · [manual de usuario](MANUAL_USUARIO.md) · [notas de versión](../RELEASE_NOTES.md).

---

## 1. Requisitos previos

| Elemento | Versión o detalle | Cómo verificarlo |
|---|---|---|
| Git | Cualquier versión reciente | `git --version` |
| Node.js | 20.6 o posterior (probado en 22 y 24) | `node -v` |
| npm | El que viene con Node | `npm -v` |
| Cuenta en Supabase | Gratis en https://supabase.com | Acceso al dashboard |
| Cuenta SMTP | Por ejemplo, Gmail con verificación en dos pasos y una **contraseña de aplicación** | Poder generar la contraseña de aplicación |
| Puerto | 3000 libre (o el que se defina en `PORT`) | `netstat -ano \| findstr :3000` |

No se necesitan credenciales de Transbank para el ambiente de integración.

---

## 2. Obtener la versión

```powershell
git clone https://github.com/kaffee000/Proyecto-Software.git
cd Proyecto-Software
git checkout v1.0.0-rc2
```

Cuando exista la versión final, use `v1.0.0`. Para confirmar qué versión tiene:

```powershell
git describe --tags
```

> Despliegue siempre desde un **tag**, no desde `main`. Así se sabe exactamente qué código está corriendo y se puede volver atrás (ver [recovery.md](recovery.md)).

---

## 3. Preparar la base de datos (Supabase)

1. Cree un proyecto en https://supabase.com/dashboard y espere a que termine de inicializarse.
2. Abra **SQL Editor**. Ejecute **en orden** cada archivo de `supabase/migrations/`: cree una consulta nueva para cada uno, pegue el contenido y presione **Run**.

   | N.º | Archivo | Qué hace |
   |---|---|---|
   | 001 | `20261014000100_inicial.sql` | Tablas base, RLS y datos iniciales |
   | 002 | `20261014000200_crud_actividades_organizadores.sql` | Organizadores y permisos de edición |
   | 003 | `20261014000300_favoritos_vecinales.sql` | Favoritos |
   | 004 | `20261014000400_inscripciones_cupos.sql` | Inscripciones con control de cupos |
   | 005 | `20261014000500_cancelar_inscripcion.sql` | Cancelación |
   | 006 | `20261014000600_imagenes_webp.sql` | Rutas de imagen `.webp` |
   | 007 | `20261014000700_estructura_vecinos.sql` | Perfiles vecinales |
   | 008 | `20261014000800_ubicaciones_actividades.sql` | Coordenadas |
   | 009 | `20261113000900_avisos_favoritos_recordatorios_asistencia.sql` | Cola de avisos y recordatorios |
   | 010 | `20261113001000_permisos_coordenadas_actividades.sql` | Permisos de coordenadas |
   | 011 | `20261210001100_pagos_webpay_y_seguridad.sql` | Pagos Webpay, refuerzo de seguridad y `app_sessions` |

   Si una migración falla, **no siga con la siguiente**. Lea el error, corríjalo y vuelva a ejecutarla.

3. Revise en **Table Editor** que existan las tablas `actividades`, `organizadores`, `app_sessions` y el resto.
4. En **Authentication → URL Configuration**, agregue `APP_URL/password/restablecer` a las URL de redirección permitidas. Por ejemplo: `http://localhost:3000/password/restablecer`.
5. En **Settings → API Keys**, copie el **Project URL**, la **Publishable key** y la **service_role key**.

---

## 4. Configurar el entorno (`.env`)

Cree el archivo a partir de la plantilla. **Cópiela, no la renombre**, porque `.env.example` debe seguir en el repositorio:

```powershell
Copy-Item .env.example .env
```

Complete los valores:

| Variable | Obligatoria | Valor | ¿Es secreta? |
|---|---|---|---|
| `PORT` | No (por defecto 3000) | Puerto HTTP | No |
| `APP_URL` | Sí | URL pública base, por ejemplo `http://localhost:3000`. En producción debe ser `https://` | No |
| `SUPABASE_URL` | Sí | Project URL | No |
| `SUPABASE_PUBLISHABLE_KEY` | Sí | `sb_publishable_...`. En proyectos antiguos se usa `SUPABASE_ANON_KEY` | No |
| `SUPABASE_SERVICE_ROLE_KEY` | Sí, para pagos, avisos y sesiones | Clave `service_role` | **Sí**: se salta RLS |
| `SESSION_SECRET` | Sí, en producción | Cadena aleatoria larga | **Sí** |
| `SMTP_HOST` / `SMTP_PORT` | Sí, para correos | `smtp.gmail.com` / `465` | No |
| `SMTP_USER` / `SMTP_PASS` | Sí, para correos | Cuenta y contraseña de aplicación | **Sí** (`SMTP_PASS`) |
| `SMTP_FROM` | No | Remitente visible | No |
| `TBK_ENV` | No (por defecto `integration`) | `integration` o `production` | No |
| `TBK_COMMERCE_CODE` / `TBK_API_KEY` | Solo en producción | Vacías en integración | **Sí** (`TBK_API_KEY`) |

Para generar `SESSION_SECRET`:

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

**Reglas de secretos**
- `.env` está en `.gitignore`: nunca lo suba al repositorio. El CI falla si lo detecta versionado.
- Nunca ponga `SUPABASE_SERVICE_ROLE_KEY` en código del navegador ni en documentos.
- Si un secreto se filtra, rótelo en Supabase, Gmail o Transbank ([recovery.md](recovery.md), escenario R-04).

---

## 5. Construir

```powershell
npm ci
npm test
npm run build:css
```

| Paso | Resultado esperado |
|---|---|
| `npm ci` | Instala las dependencias exactas de `package-lock.json`, sin errores |
| `npm test` | `pass 52` y `fail 0` |
| `npm run build:css` | Genera `src/public/main.css` minificado |

Estos son los mismos pasos que ejecuta el CI (`.github/workflows/ci.yml`) en cada push y en cada PR a `main`.

---

## 6. Ejecutar

**Evaluación o desarrollo** (recomendado para la entrega):

```powershell
npm run dev
```

Inicia el servidor y Tailwind en modo observación. En la consola debe aparecer `Server on port 3000`.

**Servidor sin modo observación:**

```powershell
node src/index.js
```

**Modo producción** (`NODE_ENV=production`). Solo úselo detrás de HTTPS y con credenciales reales de Transbank. En este modo la app:
- no arranca sin `SESSION_SECRET`;
- exige que `APP_URL` sea `https://`;
- envía cookies `secure` (solo viajan por HTTPS) y la cabecera HSTS;
- exige `TBK_ENV=production` con `TBK_COMMERCE_CODE` y `TBK_API_KEY`. Si no los tiene, desactiva Webpay.

```powershell
$env:NODE_ENV = "production"; node src/index.js
```

Ejecute **una sola instancia**. Los límites de solicitudes y el proceso que revisa avisos y pagos viven en memoria (ver [architecture.md](architecture.md)).

---

## 7. Crear la cuenta de organizador

1. En Supabase, vaya a **Authentication → Users → Add user**. Cree un usuario con correo y contraseña y márquelo como confirmado.
2. Copie su **UUID** y ejecute en **SQL Editor**:

   ```sql
   insert into public.organizadores (user_id)
   values ('UUID-DE-LA-CUENTA');
   ```

3. Ingrese en `http://localhost:3000/admin/login`.

---

## 8. Verificar el despliegue (prueba de humo)

| N.º | Prueba | Resultado esperado |
|---|---|---|
| H-01 | Abrir `http://localhost:3000` | La cartelera carga, sin el aviso «Supabase no está configurado» |
| H-02 | Revisar la consola | Aparece `Server on port 3000`. No aparecen errores ni el aviso de sesiones en memoria |
| H-03 | Registrar un vecino de prueba | Llega el código de 4 dígitos y se crea la cuenta |
| H-04 | Inscribirse en una actividad gratuita | El cupo baja en 1 y llega el correo de confirmación |
| H-05 | Pagar una actividad con cuota usando la tarjeta de prueba `4051 8856 0044 6623`, CVV `123`, RUT `11.111.111-1`, clave `123` | Aparece el comprobante con código de autorización |
| H-06 | Cancelar la inscripción pagada (con más de 48 horas de anticipación) | Mensaje de reembolso procesado y cupo liberado |
| H-07 | Ingresar como organizador y editar una actividad | El cambio se ve en la cartelera pública |

Registre el resultado (✔/✘), la fecha, quién lo hizo y el tag como **DEP-01**.

---

## 9. Actualizar a una versión nueva

1. **Respalde la base de datos** ([recovery.md](recovery.md), sección «Respaldo»).
2. Lea las notas de versión: busque migraciones nuevas y variables nuevas.
3. Detenga la app con `Ctrl + C` en la consola donde corre.
4. Cambie a la versión nueva:

   ```powershell
   git fetch --tags
   git checkout vX.Y.Z
   npm ci
   ```

5. Ejecute **solo las migraciones nuevas**, en orden.
6. Ejecute `npm test` y `npm run build:css`, inicie la app y repita la prueba de humo (sección 8).
7. Si algo falla, siga [recovery.md](recovery.md), escenario R-01.

---

## 10. Problemas comunes al desplegar

| Síntoma | Causa probable | Solución |
|---|---|---|
| `SyntaxError: Named export 'Environment' not found` | Código anterior a rc2 (DEF-01) | Use `v1.0.0-rc2` o posterior |
| `Define SESSION_SECRET antes de iniciar…` | `NODE_ENV=production` sin `SESSION_SECRET` | Defina el secreto o no use el modo producción |
| Aviso «Supabase no está configurado» | Falta `SUPABASE_URL` o la clave pública | Revise `.env` |
| `[Muni Sport Sesiones] Usando almacén en memoria…` | No se aplicó la migración 011 o Supabase no responde | Aplique la migración 011. Además, revise `SUPABASE_SERVICE_ROLE_KEY`: sin ella, las sesiones quedan en memoria sin aviso y no hay pagos ni avisos |
| No llegan los correos | `SMTP_*` incorrecto o la contraseña no es de aplicación | Genere una contraseña de aplicación nueva |
| El enlace de recuperación no funciona | Falta la URL de redirección en Supabase Auth | Vea la sección 3, paso 4 |
| Webpay muestra un error al pagar | `TBK_ENV` inválido o modo producción sin credenciales | Use `TBK_ENV=integration` y no defina `NODE_ENV` |
| `EADDRINUSE` | El puerto está ocupado | Cambie `PORT` o cierre el otro proceso |
