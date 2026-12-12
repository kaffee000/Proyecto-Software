# Muni Sport

Muni Sport centraliza el descubrimiento de actividades deportivas, recreativas y de salud en Talca. La aplicación usa Express y EJS; el catálogo y el directorio profesional se leen desde Supabase (Postgres).

## Funcionalidades

- Catálogo de actividades en `/` y `/event`, filtrable por Deportes, Salud y Sociales.
- Registro e inicio de sesión vecinal con Supabase Auth, búsqueda, favoritos e inscripción por actividad.
- Recuperación de contraseña por correo y confirmación por correo al reservar un cupo.
- Aviso por correo cuando se libera un cupo en una actividad agotada que el vecino guardó en favoritos.
- Recordatorio por correo 24 horas antes de una actividad reservada. El vecino puede confirmar asistencia o liberar el cupo; si no responde, conserva su inscripción.
- Mapa de muestra con OpenStreetMap para explorar recintos; los organizadores pueden fijar o mover el marcador de cada actividad.
- Estructura de usuario **vecino** (sin permisos para crear ni editar actividades) con registro validado mediante RUT chileno, primer nombre, apellido paterno, apellido materno, teléfono móvil de 9 dígitos (`9XXXXXXXX`), correo electrónico único y confirmación previa mediante un código de verificación de 4 dígitos enviado al correo.
- Acceso separado para organizadores en `/admin/login` y gestión CRUD de la cartelera.
- Vista `/personal` para el directorio profesional.
- Inscripción autenticada con reserva de cupo, confirmación, vista de inscripciones propias (`/inscripciones`), cancelación de reserva, rechazo de duplicados y control concurrente de capacidad.
- Pasarela de pagos opcional con **Transbank Developers (Webpay Plus)**: algunas actividades pueden requerir una cuota en CLP mientras otras siguen siendo gratuitas. Las actividades con cuota reservan el cupo temporalmente por 10 minutos durante el pago, emiten comprobante autenticado (`/pagos/resultado/:buyOrder`), permiten liberar intentos pendientes y procesan reembolso automático (`tx.refund`) al cancelar la inscripción con al menos 48 horas de anticipación.
- Imágenes servidas desde `src/public/images`.

## Preparar Supabase

Después de ejecutar las migraciones 001 a 007 enumeradas abajo, ejecuta también [20261014000800_ubicaciones_actividades.sql](supabase/migrations/20261014000800_ubicaciones_actividades.sql), [20261113000900_avisos_favoritos_recordatorios_asistencia.sql](supabase/migrations/20261113000900_avisos_favoritos_recordatorios_asistencia.sql), [20261113001000_permisos_coordenadas_actividades.sql](supabase/migrations/20261113001000_permisos_coordenadas_actividades.sql) y [20261210001100_pagos_webpay_y_seguridad.sql](supabase/migrations/20261210001100_pagos_webpay_y_seguridad.sql). La migración 008 agrega las coordenadas; la 009 instala la cola de avisos de cupos y la confirmación de asistencia; la 010 habilita permisos de coordenadas para organizadores; y la 011 consolida el soporte opcional de cuotas/pagos con Webpay Plus, el endurecimiento de seguridad de pagos y perfiles vecinales, y la tabla persistente de sesiones `public.app_sessions`. Para los códigos de registro, confirmaciones de inscripción, avisos y recordatorios, configura SMTP_HOST, SMTP_PORT, SMTP_USER y SMTP_PASS; SMTP_FROM permite personalizar el remitente. La recuperación de contraseña usa el correo transaccional de Supabase Auth. En **Authentication → URL Configuration**, agrega APP_URL/password/restablecer a las URL de redirección permitidas y configura SMTP en Supabase para entregar esos correos fuera del entorno de prueba.

1. Crea un proyecto en [Supabase](https://supabase.com/dashboard). Espera a que la base de datos termine de inicializarse.
2. En el proyecto, abre **SQL Editor**, crea una consulta y ejecuta en orden las migraciones 001 a 011: [`20261014000100_inicial.sql`](supabase/migrations/20261014000100_inicial.sql), [`20261014000200_crud_actividades_organizadores.sql`](supabase/migrations/20261014000200_crud_actividades_organizadores.sql), [`20261014000300_favoritos_vecinales.sql`](supabase/migrations/20261014000300_favoritos_vecinales.sql), [`20261014000400_inscripciones_cupos.sql`](supabase/migrations/20261014000400_inscripciones_cupos.sql), [`20261014000500_cancelar_inscripcion.sql`](supabase/migrations/20261014000500_cancelar_inscripcion.sql), [`20261014000600_imagenes_webp.sql`](supabase/migrations/20261014000600_imagenes_webp.sql), [`20261014000700_estructura_vecinos.sql`](supabase/migrations/20261014000700_estructura_vecinos.sql), [`20261014000800_ubicaciones_actividades.sql`](supabase/migrations/20261014000800_ubicaciones_actividades.sql), [`20261113000900_avisos_favoritos_recordatorios_asistencia.sql`](supabase/migrations/20261113000900_avisos_favoritos_recordatorios_asistencia.sql), [`20261113001000_permisos_coordenadas_actividades.sql`](supabase/migrations/20261113001000_permisos_coordenadas_actividades.sql) y [`20261210001100_pagos_webpay_y_seguridad.sql`](supabase/migrations/20261210001100_pagos_webpay_y_seguridad.sql). Las migraciones 004 y 005 agregan reservas y cancelaciones con control de cupos; la 006 actualiza a `.webp` las rutas locales de imágenes; la 007 crea los perfiles vecinales y sus políticas; la 008 agrega coordenadas; la 009 configura los avisos de disponibilidad y confirmación de asistencia; la 010 habilita permisos de coordenadas para organizadores; y la 011 agrega pagos Webpay Plus, endurecimiento de seguridad y sesiones persistentes.
3. En **Connect** o **Settings → API Keys**, copia el **Project URL** y la **Publishable key** (`sb_publishable_...`). Para proyectos antiguos, se puede usar la clave `anon` en su lugar.
4. En la raíz del proyecto, crea `.env` desde la plantilla (`Copy-Item .env.example .env` en PowerShell; `cp .env.example .env` en macOS/Linux) y completa:

   ```env
   PORT=3000
   APP_URL=http://localhost:3000
   SUPABASE_URL=https://<project-ref>.supabase.co
   SUPABASE_PUBLISHABLE_KEY=sb_publishable_<tu-clave>
   SUPABASE_SERVICE_ROLE_KEY=
   TBK_ENV=integration
   TBK_COMMERCE_CODE=
   TBK_API_KEY=
   ```

   Si tu proyecto antiguo solo tiene la clave `anon`, usa `SUPABASE_ANON_KEY` en lugar de `SUPABASE_PUBLISHABLE_KEY`. Copia la clave `service_role` del proyecto a `SUPABASE_SERVICE_ROLE_KEY` solo en el `.env` del servidor para que el trabajador pueda procesar destinatarios, recordatorios y pagos de Webpay. Esta clave omite RLS: nunca la publiques, la subas al repositorio ni la envíes al navegador.

5. Instala dependencias, ejecuta las pruebas y luego inicia la aplicación:

   ```bash
   npm install
   npm test
   npm run dev
   ```

6. Crea y confirma una cuenta de organizador en **Authentication → Users**. Copia su UUID y, desde **SQL Editor**, autorízala:

   ```sql
   insert into public.organizadores (user_id)
   values ('UUID-DE-LA-CUENTA');
   ```

   Luego abre `http://localhost:3000/admin/actividades` e inicia sesión con el correo y contraseña de esa cuenta. Las categorías permitidas son `Deportes`, `Salud` y `Sociales`; los estados son `activo`, `pausado`, `finalizado` y `cancelado`. La imagen puede ser una ruta local bajo `/images/` o una URL HTTPS.

Las cuentas vecinales se crean desde `/register`, verifican la titularidad de su correo con un código de 4 dígitos en `/register/verificar` y se autentican desde `/login`; pueden guardar actividades, buscarlas, ver sus favoritos e inscribirse en actividades con cupos disponibles, pero no pueden crear ni editar eventos. Si una actividad agotada vuelve a tener cupos, el trabajador avisa por correo a los vecinos que la guardaron y aún no están inscritos; el cupo no se reserva automáticamente. Un trabajador en el proceso Node revisa la cola cada minuto. El recordatorio de asistencia se envía 24 horas antes de la actividad y el enlace de respuesta se puede usar hasta la hora de inicio. Confirmar mantiene el cupo; elegir que no asiste lo libera de forma atómica y activa los avisos de disponibilidad (en actividades con cuota, el plazo de reembolso es de 48 horas antes del inicio, por lo que liberar el cupo desde el recordatorio de 24 h no genera reembolso). Si el vecino no responde, la reserva se mantiene. La capacidad se define como un número total en la gestión de actividades y el catálogo descuenta cada reserva confirmada. La base de datos impide reservas duplicadas y serializa las inscripciones concurrentes por actividad. El ícono de perfil es opcional y permite elegir entre los íconos preestablecidos; si no se selecciona ninguno, se muestran las iniciales.

Las sesiones de vecinos y organizadores se almacenan en Supabase (`public.app_sessions`) mediante `src/services/session-store.js`, con respaldo automático en memoria acotada si la tabla aún no está aplicada en desarrollo. En desarrollo se genera un secreto temporal; en producción es obligatorio definir un `SESSION_SECRET` largo.

Las claves de publicación no sustituyen la seguridad de la base de datos. RLS permite leer actividades y profesionales públicamente, pero solo usuarios con fila en `public.organizadores` pueden crear, editar o eliminar actividades. `SUPABASE_SERVICE_ROLE_KEY` se usa únicamente desde el servidor para la cola privada de notificaciones; no la incluyas en código cliente ni en variables con prefijo público.

## Pasarela de pagos (Transbank Webpay Plus)

Cada actividad puede configurarse desde el panel de organizadores (`/admin/actividades`) como **gratuita** o con una **cuota en CLP** (mínimo \$50 CLP) pagable mediante **Webpay Plus**.

- **Ambiente de integración (pruebas)**: con `TBK_ENV=integration` (valor por defecto), si `TBK_COMMERCE_CODE` y `TBK_API_KEY` se dejan vacíos, la aplicación usa automáticamente las credenciales de integración oficiales de Transbank Developers (`transbank-sdk`).
- **Ambiente de producción**: configura `TBK_ENV=production`, `TBK_COMMERCE_CODE`, `TBK_API_KEY` y una `APP_URL` con `https://`.
- **Reserva temporal y conciliación**: al iniciar un pago se reserva el cupo durante 10 minutos. Si el usuario anula en Webpay, cierra la ventana o el banco rechaza el cobro, el cupo se libera (de forma inmediata en el retorno o mediante el trabajador que revisa pagos expirados cada minuto).
- **Cancelación y reembolso (regla de 48 horas)**: si un vecino cancela una inscripción pagada con **al menos 48 horas de anticipación** al inicio de la actividad, el servidor solicita el reembolso automático (`tx.refund`) en Transbank antes de liberar el cupo. Cuando faltan menos de 48 horas para el evento el reembolso ya no está disponible; si el vecino marca que no asistirá en el recordatorio de 24 horas, el cupo se libera para otros vecinos sin emitir reembolso.

### Tarjetas de prueba para Webpay Plus (Integración)

Cuando estés en el ambiente de pruebas (`webpay3gint.transbank.cl`), **no uses tarjetas reales**. Utiliza los datos de prueba oficiales de Transbank Developers:

- **Tarjeta de Crédito aprobada (Visa)**:
  - **Número**: `4051 8856 0044 6623`
  - **Vencimiento**: cualquier fecha futura (ej. `12/28`)
  - **CVV**: `123`
- **Tarjeta de Crédito rechazada (Mastercard)**:
  - **Número**: `5186 0595 5959 0568`
  - **Vencimiento**: cualquier fecha futura (ej. `12/28`)
  - **CVV**: `123`
- **Tarjeta de Débito aprobada**:
  - **Número**: `4051 8856 0044 6623`
- **Simulador del banco (pantalla de autenticación)**:
  - **RUT**: `11.111.111-1`
  - **Clave**: `123`

## Datos existentes en MongoDB

El código anterior consultaba la colección `webMuni.profesionales`, pero este repositorio no tiene una URI de MongoDB configurada ni contiene un respaldo de esos documentos. La migración SQL crea el esquema equivalente (`nombre`, `profesion`, `email`), pero no puede copiar registros a los que no tiene acceso. Si hay datos que conservar, expórtalos desde MongoDB a CSV con esos encabezados e impórtalos en `public.profesionales` desde Supabase **Table Editor**. El catálogo actual provenía de datos escritos en el código; la migración SQL los inserta en `public.actividades`.

## Desarrollo local

Requisitos: Node.js 20.6 o posterior y npm. `npm run dev` inicia Express y Tailwind CSS en modo watch. `npm run build:css` genera el CSS minificado para compilarlo antes de desplegar. Supabase debe estar configurado para cargar el catálogo. Si faltan las variables de entorno o hay un error de conexión, la aplicación muestra un aviso en el catálogo y sigue disponible para navegar las demás páginas.

`npm test` ejecuta las pruebas unitarias con el test runner integrado de Node.js (`node --test`), sin dependencias adicionales. La suite valida rutas de imágenes WebP, estructura/validaciones del usuario vecino, flujos de asistencia, recuperación de contraseña, correos, notificaciones, pasarela Webpay Plus y endurecimiento de seguridad (reembolsos 48 h, concurrencia, sesiones persistentes, rate limiting y CSP).

El archivo `.env` está excluido de Git. Para conectar otro entorno, configura `SUPABASE_URL` y `SUPABASE_PUBLISHABLE_KEY` en las variables de entorno de ese servicio. Nunca uses una clave secreta o `service_role` en código cliente o en un repositorio.

Las evidencias de las pruebas de rendimiento y concurrencia (JMeter) ejecutadas para la validación de atributos de calidad se encuentran en la carpeta `pruebasJmeter/`

## Estructura

```text
src/
├── index.js                  # Express, cabeceras/CSP, sesión persistente, Supabase y trabajador
├── routes/
│   └── index.js              # Catálogo, registro vecinal, Webpay y CRUD de actividades
├── services/
│   ├── webpay.js             # Integración con Transbank Webpay Plus (create, commit, status, refund)
│   ├── session-store.js      # Almacén de sesiones en Supabase (public.app_sessions) con respaldo acotado
│   ├── correos.js            # Envío de correos transaccionales y comprobantes
│   └── notificaciones.js     # Cola de avisos, recordatorios y conciliación de pagos expirados
├── middleware/
│   ├── vecino.js             # Estructura, validaciones y código 4 dígitos del vecino
│   ├── organizador.js        # Sesión, rol y protección CSRF del panel
│   ├── imagenes.js           # Carga y conversión de imágenes a WebP
│   └── rutas-imagen.js       # Normalización de rutas locales de imagen
├── styles.css                # Entrada de Tailwind CSS
├── public/                   # CSS generado, JS cliente (catalogo, formularios, mapas, recuperación) e imágenes
└── views/                    # Vistas EJS (catálogo, inscripción, Webpay y admin)
supabase/
└── migrations/               # Esquema, RLS, datos, vecinos, organizadores, pagos Webpay y seguridad
test/
├── middleware/               # Pruebas unitarias de rutas de imagen y usuario vecino
├── routes/                   # Pruebas de rutas de asistencia, pagos Webpay y recuperación
├── security/                 # Pruebas de endurecimiento Webpay, auth, CSP, sesiones y migración 011
├── services/                 # Pruebas de Webpay, correos y notificaciones
└── views/                    # Pruebas de vistas de asistencia
pruebasJmeter/                # Evidencias de pruebas de carga y concurrencia
```
