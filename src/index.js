import express from "express";
import { createClient } from "@supabase/supabase-js";
import session from "express-session";
import { randomBytes } from "crypto";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

import indexRoutes from "./routes/index.js";
import { csrfTokenPara } from "./middleware/organizador.js";
import { iniciarTrabajadorNotificaciones } from "./services/notificaciones.js";
import { crearAlmacenSesiones } from "./services/session-store.js";
import { describirTipoPago, formatearMontoCLP } from "./services/webpay.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Carga el archivo .env local cuando se ejecuta con Node.js 20.6 o superior.
if (typeof process.loadEnvFile === "function") {
    try {
        process.loadEnvFile(join(__dirname, "../.env"));
    } catch (error) {
        if (error.code !== "ENOENT") {
            console.error("Error al cargar el archivo .env:", error.message);
        }
    }
}

const app = express();
app.disable("x-powered-by");
if (process.env.NODE_ENV === "production") {
    app.set("trust proxy", 1);
}

app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader(
        "Content-Security-Policy",
        [
            "default-src 'self'",
            "script-src 'self' https://unpkg.com/leaflet@1.9.4/dist/leaflet.js",
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com/leaflet@1.9.4/dist/leaflet.css",
            "font-src 'self' https://fonts.gstatic.com data:",
            "img-src 'self' https: data: blob:",
            "connect-src 'self' https://*.tile.openstreetmap.org",
            "form-action 'self' https://webpay3g.transbank.cl https://webpay3gint.transbank.cl",
            "frame-ancestors 'none'",
            "base-uri 'self'",
            "object-src 'none'"
        ].join("; ")
    );
    if (process.env.NODE_ENV === "production") {
        res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
});
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const appUrlConfigurada = typeof process.env.APP_URL === "string" ? process.env.APP_URL.trim() : "";
let publicUrl = null;
if (appUrlConfigurada) {
    try {
        const url = new URL(appUrlConfigurada);
        const protocoloValido = process.env.NODE_ENV === "production"
            ? url.protocol === "https:"
            : ["http:", "https:"].includes(url.protocol);
        if (protocoloValido && !url.username && !url.password) {
            publicUrl = url.origin;
        }
    } catch {
        // Una URL pública inválida deja desactivado el flujo de recuperación.
    }
} else if (process.env.NODE_ENV !== "production") {
    publicUrl = "http://localhost:" + (process.env.PORT || 3000);
}
const sessionSecret = process.env.SESSION_SECRET || (
    process.env.NODE_ENV === "production" ? null : randomBytes(32).toString("hex")
);

if (!sessionSecret) {
    throw new Error("Define SESSION_SECRET antes de iniciar Muni Sport en producción.");
}

const supabaseService = supabaseUrl && supabaseServiceRoleKey
    ? createClient(supabaseUrl, supabaseServiceRoleKey, {
        auth: {
            autoRefreshToken: false,
            persistSession: false,
            detectSessionInUrl: false
        }
    })
    : null;

app.use(express.urlencoded({ extended: false, limit: "16kb" }));
app.use(session({
    name: "munisport.sid",
    secret: sessionSecret,
    store: crearAlmacenSesiones({ supabase: supabaseService }),
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        maxAge: 8 * 60 * 60 * 1000
    }
}));

if (supabaseUrl && supabaseKey) {
    app.locals.supabase = createClient(supabaseUrl, supabaseKey, {
        auth: {
            autoRefreshToken: false,
            persistSession: false
        }
    });
} else {
    app.locals.supabase = null;
    console.warn("Supabase no está configurado. Completa SUPABASE_URL y SUPABASE_PUBLISHABLE_KEY en .env.");
}

app.locals.supabaseConfig = supabaseUrl && supabaseKey
    ? { url: supabaseUrl, key: supabaseKey }
    : null;
app.locals.publicUrl = publicUrl;
app.locals.formatearMontoCLP = formatearMontoCLP;
app.locals.describirTipoPago = describirTipoPago;

app.set("view engine", "ejs");
app.set("views", join(__dirname, "views"));
app.use("/images", (req, res, next) => {
    if (/\.(?:jpg|jpeg|png)$/i.test(req.path)) {
        req.url = req.url.replace(/\.(?:jpg|jpeg|png)(?=$|\?)/i, ".webp");
    }
    next();
});
app.use(express.static(join(__dirname, "public")));
app.use(async (req, res, next) => {
    req.supabaseService = supabaseService;
    if (req.session?.residentSession?.userId && !req.session?.supabaseSession && req.session.organizerChecked !== true) {
        req.session.organizerChecked = true;
        try {
            const config = req.app.locals.supabaseConfig;
            if (config && req.session.residentSession.access_token) {
                const cliente = createClient(config.url, config.key, {
                    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
                });
                await cliente.auth.setSession({
                    access_token: req.session.residentSession.access_token,
                    refresh_token: req.session.residentSession.refresh_token
                });
                const { data: org } = await cliente
                    .from("organizadores")
                    .select("user_id")
                    .eq("user_id", req.session.residentSession.userId)
                    .maybeSingle();

                if (org) {
                    req.session.supabaseSession = { ...req.session.residentSession };
                }
            }
        } catch {
            // Silencioso ante errores temporales de conexión
        }
    }

    res.locals.isOrganizer = Boolean(req.session?.supabaseSession?.userId);
    res.locals.isResident = Boolean(req.session?.residentSession?.userId);
    res.locals.residentProfile = req.session?.residentSession?.profile || null;
    res.locals.organizerProfile = req.session?.supabaseSession?.profile || null;
    res.locals.organizerEmail = req.session?.supabaseSession?.email || "";
    res.locals.csrfToken = (res.locals.isOrganizer || res.locals.isResident)
        ? csrfTokenPara(req)
        : (req.session?.csrfToken || null);
    next();
});
app.use(indexRoutes);
app.use((req, res) => {
    res.status(404).render("error.ejs", {
        title: "Página no encontrada - Muni Sport",
        status: 404,
        message: "La dirección puede haber cambiado. Vuelve a la cartelera para encontrar las actividades municipales."
    });
});
app.use((error, req, res, next) => {
    console.error("Error atendiendo la solicitud:", error.message || error);
    if (res.headersSent) return next(error);
    res.locals.isOrganizer ??= false;
    res.locals.isResident ??= false;
    res.locals.residentProfile ??= null;
    res.locals.organizerProfile ??= null;
    res.locals.organizerEmail ??= "";
    res.locals.csrfToken ??= null;
    const esPayloadGrande = error?.status === 413 || error?.type === "entity.too.large";
    const status = esPayloadGrande ? 413 : 500;
    res.status(status).render("error.ejs", {
        title: esPayloadGrande
            ? "Solicitud demasiado grande - Muni Sport"
            : "No se pudo completar la solicitud - Muni Sport",
        status,
        message: esPayloadGrande
            ? "Los datos enviados superan el tamaño permitido. Revisa el formulario e inténtalo nuevamente."
            : "Ocurrió un problema al cargar esta página. Inténtalo nuevamente en unos minutos."
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server on port ${PORT}`);
    iniciarTrabajadorNotificaciones({ supabase: supabaseService, appUrl: publicUrl });
});
