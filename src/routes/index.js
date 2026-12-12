import { Router } from "express";
import { createClient } from "@supabase/supabase-js";
import { createHash } from "crypto";
import {
    csrfTokenPara,
    iniciarSesionOrganizador,
    requireOrganizer,
    validarCsrf
} from "../middleware/organizador.js";
import {
    AVATARES_VECINO_PREESTABLECIDOS,
    clienteVecinalDeSesion,
    crearDesafioVerificacionCorreo,
    enviarCodigoVerificacionCorreo,
    iniciarSesionVecinal,
    reenviarDesafioVerificacionCorreo,
    registrarVecino,
    requireResident,
    validarDatosRegistroVecino,
    validarCorreoReal,
    verificarCodigoCorreo,
    verificarDisponibilidadVecino
} from "../middleware/vecino.js";
import {
    convertirYGuardarImagenWebp,
    normalizarRutaImagenWebp,
    procesarSubidaImagen
} from "../middleware/imagenes.js";
import { enviarConfirmacionInscripcion } from "../services/correos.js";
import {
    HORAS_LIMITE_REEMBOLSO,
    MINUTOS_RESERVA_PAGO,
    MONTO_MAXIMO_WEBPAY,
    MONTO_MINIMO_WEBPAY,
    confirmarTransaccionWebpay,
    consultarEstadoWebpay,
    crearTransaccionWebpay,
    describirTipoPago,
    esBuyOrderValida,
    esTokenWebpayValido,
    evaluarRespuestaAutorizada,
    formatearMontoCLP,
    generarBuyOrder,
    generarSessionId,
    obtenerConfiguracionWebpay,
    puedeSolicitarReembolso,
    reembolsarTransaccionWebpay
} from "../services/webpay.js";

const router = Router();

function servicioWebpay(req) {
    return req.app?.locals?.webpayService || {
        obtenerConfiguracionWebpay,
        crearTransaccionWebpay,
        confirmarTransaccionWebpay,
        consultarEstadoWebpay,
        reembolsarTransaccionWebpay
    };
}

function crearLimitadorSolicitudes({ max, ventanaMs, porUsuario = true }) {
    const cubetas = new Map();
    return function limitarSolicitudes(req, res, next) {
        const ahora = Date.now();
        if (cubetas.size > 5000) {
            for (const [k, v] of cubetas.entries()) {
                if (v.resetAt <= ahora) cubetas.delete(k);
            }
            if (cubetas.size >= 10000) {
                cubetas.delete(cubetas.keys().next().value);
            }
        }
        const clave = porUsuario && req.session?.residentSession?.userId
            ? `u:${req.session.residentSession.userId}`
            : `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`;
        const registro = cubetas.get(clave);
        if (!registro || registro.resetAt <= ahora) {
            cubetas.set(clave, { cuenta: 1, resetAt: ahora + ventanaMs });
            return next();
        }
        registro.cuenta += 1;
        if (registro.cuenta > max) {
            res.set("Retry-After", String(Math.ceil((registro.resetAt - ahora) / 1000)));
            return res.status(429).render("error.ejs", {
                title: "Demasiadas solicitudes - Muni Sport",
                status: 429,
                message: "Realizaste demasiados intentos seguidos. Espera unos minutos antes de volver a intentarlo."
            });
        }
        return next();
    };
}

const limitadorPagosUsuario = crearLimitadorSolicitudes({ max: 12, ventanaMs: 5 * 60 * 1000, porUsuario: true });
const limitadorRetornoWebpay = crearLimitadorSolicitudes({ max: 40, ventanaMs: 5 * 60 * 1000, porUsuario: false });
const limitadorComprobante = crearLimitadorSolicitudes({ max: 30, ventanaMs: 5 * 60 * 1000, porUsuario: true });
const limitadorLogin = crearLimitadorSolicitudes({ max: 10, ventanaMs: 15 * 60 * 1000, porUsuario: false });
const limitadorAdminLogin = crearLimitadorSolicitudes({ max: 10, ventanaMs: 15 * 60 * 1000, porUsuario: false });
const limitadorRecuperacion = crearLimitadorSolicitudes({ max: 5, ventanaMs: 15 * 60 * 1000, porUsuario: false });
const limitadorRestablecer = crearLimitadorSolicitudes({ max: 10, ventanaMs: 15 * 60 * 1000, porUsuario: false });
const limitadorRegistro = crearLimitadorSolicitudes({ max: 6, ventanaMs: 15 * 60 * 1000, porUsuario: false });
const limitadorVerificacionCorreo = crearLimitadorSolicitudes({ max: 10, ventanaMs: 15 * 60 * 1000, porUsuario: false });
const limitadorReenvioCodigo = crearLimitadorSolicitudes({ max: 5, ventanaMs: 15 * 60 * 1000, porUsuario: false });

const categorias = new Map([
    ["deportes", "Deportes"],
    ["salud", "Salud"],
    ["sociales", "Sociales"]
]);
const categoriasPermitidas = new Set(["Deportes", "Salud", "Sociales"]);
const estadosPermitidos = new Set(["activo", "pausado", "finalizado", "cancelado"]);
const idValido = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tokenAsistenciaValido = /^[A-Za-z0-9_-]{43}$/;

async function obtenerActividades(supabase, categoria) {
    if (!supabase) {
        throw new Error("Supabase no está configurado.");
    }

    let consulta = supabase
        .from("actividades")
        .select("id,nombre,descripcion,categoria,fecha,lugar,latitud,longitud,cupos_totales,cupos_ocupados,estado,imagen,requiere_pago,monto_cuota")
        .order("fecha", { ascending: true });

    const categoriaNormalizada = categorias.get(categoria.toLowerCase());
    if (categoria.toLowerCase() !== "todas") {
        consulta = consulta.eq("categoria", categoriaNormalizada || categoria);
    }

    const { data, error } = await consulta;
    if (error) {
        throw error;
    }

    return (data || []).map((item) => ({
        ...item,
        imagen: normalizarRutaImagenWebp(item.imagen)
    }));
}

function normalizarTextoBusqueda(value) {
    return value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLocaleLowerCase("es-CL");
}

function destinoVecinalSeguro(value, fallback = "/") {
    if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) {
        return fallback;
    }

    try {
        const destino = new URL(value, "http://munisport.local");
        if (destino.origin !== "http://munisport.local") return fallback;
        const rutaInscripcion = /^\/inscripciones\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(destino.pathname);
        const rutaComprobante = /^\/pagos\/resultado\/[A-Za-z0-9_-]{1,26}$/.test(destino.pathname);
        if (!["/", "/event", "/favoritos", "/inscripciones"].includes(destino.pathname) && !rutaInscripcion && !rutaComprobante) return fallback;
        return `${destino.pathname}${destino.search}${destino.hash}`;
    } catch {
        return fallback;
    }
}

function guardarSesionVecinal(req, res, next, session, destination, organizerSession = null) {
    const sesionOrganizador = organizerSession || req.session?.supabaseSession;
    req.session.regenerate((sessionError) => {
        if (sessionError) return next(sessionError);

        if (sesionOrganizador) {
            req.session.supabaseSession = sesionOrganizador;
        }
        req.session.residentSession = session;
        req.session.organizerChecked = true;
        req.session.csrfToken = csrfTokenPara(req);
        req.session.save((saveError) => {
            if (saveError) return next(saveError);
            res.redirect(303, destination);
        });
    });
}

async function obtenerEstadoVecinal(req) {
    if (!req.session?.residentSession) return { favoriteIds: [], enrolledIds: [] };

    try {
        const cliente = await clienteVecinalDeSesion(req);
        if (!cliente) return { favoriteIds: [], enrolledIds: [] };

        const [favoritosResult, inscripcionesResult] = await Promise.all([
            cliente.from("actividad_favoritos").select("actividad_id"),
            cliente.from("inscripciones").select("actividad_id")
        ]);

        const favoriteIds = !favoritosResult.error && favoritosResult.data
            ? favoritosResult.data.map((favorito) => favorito.actividad_id)
            : [];
        const enrolledIds = !inscripcionesResult.error && inscripcionesResult.data
            ? inscripcionesResult.data.map((inscripcion) => inscripcion.actividad_id)
            : [];

        if (favoritosResult.error) {
            console.error("No se pudieron consultar los favoritos vecinales:", favoritosResult.error.message || favoritosResult.error);
        }
        if (inscripcionesResult.error) {
            console.error("No se pudieron consultar las inscripciones vecinales:", inscripcionesResult.error.message || inscripcionesResult.error);
        }

        return { favoriteIds, enrolledIds };
    } catch (error) {
        console.error("No se pudo consultar el estado vecinal:", error.message || error);
        return { favoriteIds: [], enrolledIds: [] };
    }
}

async function renderizarCatalogo(req, res, vista, title) {
    const categoria = typeof req.query.categoria === "string"
        ? req.query.categoria
        : "todas";
    const buscar = typeof req.query.buscar === "string"
        ? req.query.buscar.trim().slice(0, 100)
        : "";
    const csrfToken = (req.session?.residentSession || req.session?.supabaseSession)
        ? csrfTokenPara(req)
        : null;

    try {
        let actividades = await obtenerActividades(req.app.locals.supabase, categoria);
        if (buscar) {
            const terminos = normalizarTextoBusqueda(buscar);
            actividades = actividades.filter((actividad) => normalizarTextoBusqueda([
                actividad.nombre,
                actividad.descripcion,
                actividad.categoria,
                actividad.lugar
            ].filter(Boolean).join(" ")).includes(terminos));
        }
        const { favoriteIds, enrolledIds } = await obtenerEstadoVecinal(req);
        res.render(vista, {
            title,
            actividades,
            categoria,
            buscar,
            favoriteIds,
            enrolledIds,
            csrfToken,
            currentPath: req.originalUrl,
            favoritoError: req.query.error === "guardar",
            reintentarUrl: req.originalUrl,
            mapaLeaflet: true,
            catalogoError: false
        });
    } catch (error) {
        console.error("Error consultando actividades en Supabase:", error.message || error);
        res.status(503).render(vista, {
            title,
            actividades: [],
            categoria,
            buscar,
            favoriteIds: [],
            enrolledIds: [],
            csrfToken,
            currentPath: req.originalUrl,
            favoritoError: req.query.error === "guardar",
            reintentarUrl: req.originalUrl,
            mapaLeaflet: true,
            catalogoError: true
        });
    }
}

function formatDateTimeLocal(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";

    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Santiago",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
    }).formatToParts(date);
    const part = (type) => parts.find((item) => item.type === type)?.value || "";

    return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

function fechaLocalTalcaAISO(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;

    const targetAsUtc = Date.parse(`${value}:00Z`);
    if (!Number.isFinite(targetAsUtc)) return null;

    let timestamp = targetAsUtc;
    for (let attempt = 0; attempt < 4; attempt += 1) {
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "America/Santiago",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23"
        }).formatToParts(new Date(timestamp));
        const part = (type) => Number(parts.find((item) => item.type === type)?.value);
        const equivalentLocalAsUtc = Date.UTC(
            part("year"), part("month") - 1, part("day"),
            part("hour"), part("minute"), part("second")
        );
        timestamp = targetAsUtc - (equivalentLocalAsUtc - timestamp);
    }

    const result = new Date(timestamp);
    return formatDateTimeLocal(result.toISOString()) === value ? result.toISOString() : null;
}

function actividadDesdeFormulario(body) {
    const nombre = typeof body.nombre === "string" ? body.nombre.trim() : "";
    const descripcion = typeof body.descripcion === "string" ? body.descripcion.trim() : "";
    const categoria = typeof body.categoria === "string" ? body.categoria : "";
    const fecha = fechaLocalTalcaAISO(body.fechaLocal);
    const lugar = typeof body.lugar === "string" ? body.lugar.trim() : "";
    const cuposTotalesTexto = typeof body.cuposTotales === "string" ? body.cuposTotales.trim() : "";
    const cuposTotales = /^\d+$/.test(cuposTotalesTexto) ? Number(cuposTotalesTexto) : NaN;
    const estado = typeof body.estado === "string" ? body.estado : "";
    const imagen = typeof body.imagen === "string" ? body.imagen.trim() : "";
    const latitudTexto = typeof body.latitud === "string" ? body.latitud.trim() : "";
    const longitudTexto = typeof body.longitud === "string" ? body.longitud.trim() : "";
    const latitud = latitudTexto === "" ? NaN : Number(latitudTexto);
    const longitud = longitudTexto === "" ? NaN : Number(longitudTexto);
    const requierePago = body.requierePago === "on" || body.requierePago === "true" || body.requierePago === true;
    const montoCuotaTexto = typeof body.montoCuota === "string" ? body.montoCuota.trim() : "";
    const montoCuota = requierePago
        ? (/^\d+$/.test(montoCuotaTexto) ? Number(montoCuotaTexto) : NaN)
        : 0;
    const errores = [];

    if (!nombre || nombre.length > 120) errores.push("El nombre es obligatorio y debe tener hasta 120 caracteres.");
    if (!descripcion || descripcion.length > 2000) errores.push("La descripción es obligatoria y debe tener hasta 2.000 caracteres.");
    if (!categoriasPermitidas.has(categoria)) errores.push("Elige una categoría válida.");
    if (!fecha) errores.push("Indica una fecha y hora válidas para Talca.");
    if (!lugar || lugar.length > 180) errores.push("El lugar es obligatorio y debe tener hasta 180 caracteres.");
    if (!Number.isFinite(latitud) || latitud < -90 || latitud > 90) {
        errores.push("Selecciona un punto válido en el mapa para la latitud.");
    }
    if (!Number.isFinite(longitud) || longitud < -180 || longitud > 180) {
        errores.push("Selecciona un punto válido en el mapa para la longitud.");
    }
    if (!Number.isSafeInteger(cuposTotales) || cuposTotales < 0 || cuposTotales > 1000000) {
        errores.push("Indica una capacidad total entre 0 y 1.000.000 cupos.");
    }
    if (!estadosPermitidos.has(estado)) errores.push("Elige un estado válido.");
    if (requierePago && (!Number.isSafeInteger(montoCuota) || montoCuota < MONTO_MINIMO_WEBPAY || montoCuota > MONTO_MAXIMO_WEBPAY)) {
        errores.push(`Indica un monto de cuota entero entre ${formatearMontoCLP(MONTO_MINIMO_WEBPAY)} y ${formatearMontoCLP(MONTO_MAXIMO_WEBPAY)} CLP.`);
    }

    let imagenSegura = null;
    if (imagen) {
        if (imagen.startsWith("/images/") && !imagen.includes("..")) {
            imagenSegura = normalizarRutaImagenWebp(imagen);
        } else {
            try {
                const url = new URL(imagen);
                if (url.protocol === "https:" && !url.username && !url.password) {
                    imagenSegura = url.toString();
                }
            } catch {
                // El error se explica junto al campo para que el organizador pueda corregirlo.
            }
        }
        if (!imagenSegura) errores.push("La imagen debe ser una ruta local de /images o una dirección HTTPS.");
    }

    return {
        errores,
        actividad: {
            nombre,
            descripcion,
            categoria,
            fecha,
            lugar,
            latitud,
            longitud,
            cupos_totales: cuposTotales,
            estado,
            imagen: imagenSegura,
            requiere_pago: requierePago,
            monto_cuota: requierePago && Number.isSafeInteger(montoCuota) ? montoCuota : 0
        }
    };
}

function valoresDeFormulario(body = {}) {
    const requierePago = body.requierePago === "on" || body.requierePago === "true" || body.requierePago === true;
    return {
        ...body,
        fechaLocal: typeof body.fechaLocal === "string" ? body.fechaLocal : "",
        cuposTotales: typeof body.cuposTotales === "string" ? body.cuposTotales : "",
        cupos_totales: typeof body.cuposTotales === "string" ? body.cuposTotales : "",
        latitud: typeof body.latitud === "string" ? body.latitud : "",
        longitud: typeof body.longitud === "string" ? body.longitud : "",
        imagen: typeof body.imagen === "string" ? body.imagen : "",
        requiere_pago: requierePago,
        monto_cuota: typeof body.montoCuota === "string" ? body.montoCuota : ""
    };
}

async function renderFormularioActividad(req, res, { activity = {}, editing = false, errors = [], status = 200 }) {
    return res.status(status).render("admin/actividad-form.ejs", {
        title: editing ? "Editar actividad - Muni Sport" : "Nueva actividad - Muni Sport",
        activity: {
            ...activity,
            fechaLocal: activity.fechaLocal || formatDateTimeLocal(activity.fecha),
            imagen: normalizarRutaImagenWebp(activity.imagen)
        },
        editing,
        errors,
        csrfToken: csrfTokenPara(req),
        mapaLeaflet: true
    });
}

function renderFormularioRecuperacion(req, res, { email = "", notice = null, error = null, status = 200 } = {}) {
    res.set("Cache-Control", "no-store");
    return res.status(status).render("password-recover.ejs", {
        title: "Recuperar contraseña - Muni Sport",
        email,
        notice,
        error,
        csrfToken: csrfTokenPara(req)
    });
}

function renderFormularioNuevaPassword(req, res, {
    error = null,
    resetReady = false,
    resetTokens = {},
    status = 200
} = {}) {
    res.set("Cache-Control", "no-store");
    return res.status(status).render("password-reset.ejs", {
        title: "Crear nueva contraseña - Muni Sport",
        error,
        resetReady,
        resetTokens,
        csrfToken: csrfTokenPara(req)
    });
}

function renderPaginaAsistencia(req, res, { actividad = null, estado = "invalida", status = 200 } = {}) {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    return res.status(status).render("asistencia.ejs", {
        title: "Confirmar asistencia - Muni Sport",
        actividad,
        estado,
        token: req.params.token || "",
        csrfToken: csrfTokenPara(req)
    });
}

function adminNext(value) {
    return typeof value === "string" && value.startsWith("/admin/actividades") && !value.startsWith("//")
        ? value
        : "/admin/actividades";
}

// Página principal con catálogo de actividades cargado desde Supabase.
router.get("/", (req, res) => renderizarCatalogo(
    req,
    res,
    "index.ejs",
    "Muni Sport - Portal Comunitario de Actividades en Talca"
));

// Catálogo de eventos y actividades.
router.get("/event", (req, res) => renderizarCatalogo(
    req,
    res,
    "event.ejs",
    "Catálogo de Actividades - Muni Sport"
));

router.get("/contact", (req, res) => res.render("contact.ejs", {
    title: "Contacto y Atención Ciudadana - Muni Sport"
}));

router.get("/personal", async (req, res) => {
    const supabase = req.app.locals.supabase;
    if (!supabase) {
        return res.render("personal.ejs", {
            title: "Equipo Profesional - Muni Sport",
            profesionales: [],
            dbConnected: false
        });
    }

    try {
        const { data, error } = await supabase
            .from("profesionales")
            .select("nombre,profesion,email")
            .order("nombre", { ascending: true });

        if (error) {
            throw error;
        }

        res.render("personal.ejs", {
            title: "Equipo Profesional - Muni Sport",
            profesionales: data || [],
            dbConnected: true
        });
    } catch (error) {
        console.error("Error obteniendo profesionales desde Supabase:", error.message || error);
        res.render("personal.ejs", {
            title: "Equipo Profesional - Muni Sport",
            profesionales: [],
            dbConnected: false
        });
    }
});

router.get("/sport", (req, res) => res.render("sport.ejs", {
    title: "Disciplinas Deportivas - Muni Sport"
}));

router.get("/login", (req, res) => {
    if (req.session?.residentSession) return res.redirect("/");
    res.set("Cache-Control", "no-store");
    res.render("login.ejs", {
        title: "Acceso Vecinal - Muni Sport",
        csrfToken: csrfTokenPara(req),
        next: destinoVecinalSeguro(req.query.next),
        error: null,
        notice: req.query.password === "actualizada"
            ? "Tu contraseña se actualizó. Ya puedes iniciar sesión."
            : req.query.registro === "pendiente"
            ? "Te enviamos un correo para confirmar tu cuenta. Después podrás iniciar sesión."
            : req.query.expired === "1"
                ? "Tu sesión venció. Inicia sesión nuevamente para continuar."
                : null
    });
});

router.post("/login", limitadorLogin, validarCsrf, async (req, res, next) => {
    const email = typeof req.body.email === "string" ? req.body.email.trim() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const destination = destinoVecinalSeguro(req.body.next);

    if (!email || !password) {
        return res.status(400).render("login.ejs", {
            title: "Acceso Vecinal - Muni Sport",
            csrfToken: csrfTokenPara(req),
            next: destination,
            error: "Escribe tu correo y contraseña para continuar.",
            notice: null
        });
    }

    try {
        const result = await iniciarSesionVecinal(req, email, password);
        if (!result.session) {
            return res.status(result.configuracion === false ? 503 : 401).render("login.ejs", {
                title: "Acceso Vecinal - Muni Sport",
                csrfToken: csrfTokenPara(req),
                next: destination,
                error: result.configuracion === false
                    ? "Supabase no está configurado en este proyecto."
                    : "No pudimos iniciar sesión. Revisa tus datos y confirma tu cuenta si acabas de registrarte.",
                notice: null
            });
        }

        guardarSesionVecinal(req, res, next, result.session, destination, result.organizerSession);
    } catch (error) {
        next(error);
    }
});

router.get("/password/recuperar", (req, res) => {
    renderFormularioRecuperacion(req, res);
});

router.post("/password/recuperar", limitadorRecuperacion, validarCsrf, async (req, res) => {
    const emailIngresado = typeof req.body.email === "string" ? req.body.email : "";
    const validacion = validarCorreoReal(emailIngresado);
    if (!validacion.valido) {
        return renderFormularioRecuperacion(req, res, {
            email: emailIngresado.trim(),
            error: validacion.error,
            status: 422
        });
    }

    const supabase = req.app.locals.supabase;
    const appUrl = req.app.locals.publicUrl;
    if (!supabase || !appUrl) {
        return renderFormularioRecuperacion(req, res, {
            email: validacion.correoNormalizado,
            error: "No está disponible la recuperación de contraseña. Revisa la configuración de Supabase y APP_URL.",
            status: 503
        });
    }

    try {
        const { error } = await supabase.auth.resetPasswordForEmail(validacion.correoNormalizado, {
            redirectTo: appUrl + "/password/restablecer"
        });
        if (error) {
            return renderFormularioRecuperacion(req, res, {
                email: validacion.correoNormalizado,
                error: "No pudimos solicitar el correo ahora. Espera un momento y vuelve a intentarlo.",
                status: 503
            });
        }

        return renderFormularioRecuperacion(req, res, {
            email: validacion.correoNormalizado,
            notice: "Si el correo corresponde a una cuenta vecinal, recibirás un enlace para crear una contraseña nueva."
        });
    } catch {
        return renderFormularioRecuperacion(req, res, {
            email: validacion.correoNormalizado,
            error: "No pudimos solicitar el correo ahora. Espera un momento y vuelve a intentarlo.",
            status: 503
        });
    }
});

router.get("/password/restablecer", (req, res) => {
    renderFormularioNuevaPassword(req, res, {
        error: req.query.error === "access_denied"
            ? "El enlace venció o ya fue utilizado. Solicita uno nuevo."
            : null
    });
});

router.post("/password/restablecer", limitadorRestablecer, validarCsrf, async (req, res) => {
    const accessToken = typeof req.body.accessToken === "string" ? req.body.accessToken : "";
    const refreshToken = typeof req.body.refreshToken === "string" ? req.body.refreshToken : "";
    const recoveryType = typeof req.body.recoveryType === "string" ? req.body.recoveryType : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const confirmation = typeof req.body.passwordConfirmation === "string" ? req.body.passwordConfirmation : "";

    if (password.length < 8 || password.length > 72) {
        return renderFormularioNuevaPassword(req, res, {
            error: "La contraseña debe tener entre 8 y 72 caracteres.",
            resetReady: true,
            resetTokens: { accessToken, refreshToken },
            status: 422
        });
    }
    if (password !== confirmation) {
        return renderFormularioNuevaPassword(req, res, {
            error: "Las contraseñas no coinciden.",
            resetReady: true,
            resetTokens: { accessToken, refreshToken },
            status: 422
        });
    }
    if (
        recoveryType !== "recovery"
        || accessToken.length < 20
        || accessToken.length > 8192
        || refreshToken.length < 20
        || refreshToken.length > 8192
    ) {
        return renderFormularioNuevaPassword(req, res, {
            error: "El enlace de recuperación no es válido o venció. Solicita uno nuevo.",
            status: 400
        });
    }

    const config = req.app.locals.supabaseConfig;
    if (!config) {
        return renderFormularioNuevaPassword(req, res, {
            error: "No está disponible la recuperación de contraseña. Revisa la configuración de Supabase.",
            status: 503
        });
    }

    try {
        const cliente = createClient(config.url, config.key, {
            auth: {
                autoRefreshToken: false,
                persistSession: false,
                detectSessionInUrl: false
            }
        });
        const { data: sessionData, error: sessionError } = await cliente.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken
        });
        if (sessionError || !sessionData.session) {
            return renderFormularioNuevaPassword(req, res, {
                error: "El enlace de recuperación no es válido o venció. Solicita uno nuevo.",
                status: 400
            });
        }

        const { error } = await cliente.auth.updateUser({ password });
        if (error) {
            return renderFormularioNuevaPassword(req, res, {
                error: "No pudimos guardar esa contraseña. Prueba con otra de al menos 8 caracteres.",
                resetReady: true,
                resetTokens: {
                    accessToken: sessionData.session.access_token,
                    refreshToken: sessionData.session.refresh_token
                },
                status: 422
            });
        }

        return res.redirect(303, "/login?password=actualizada");
    } catch {
        return renderFormularioNuevaPassword(req, res, {
            error: "No pudimos actualizar la contraseña. Solicita un enlace nuevo e inténtalo otra vez.",
            status: 503
        });
    }
});

router.get("/register", (req, res) => {
    if (req.session?.residentSession) return res.redirect("/");
    res.set("Cache-Control", "no-store");
    const pendiente = req.query.editar === "1" ? req.session?.pendingResidentRegistration?.datos : null;
    res.render("register.ejs", {
        title: "Crear cuenta vecinal - Muni Sport",
        csrfToken: csrfTokenPara(req),
        next: destinoVecinalSeguro(req.query.next),
        errors: [],
        avataresDisponibles: AVATARES_VECINO_PREESTABLECIDOS,
        values: {
            rut: pendiente?.rut || "",
            primerNombre: pendiente?.primerNombre || "",
            apellidoPaterno: pendiente?.apellidoPaterno || "",
            apellidoMaterno: pendiente?.apellidoMaterno || "",
            telefono: pendiente?.telefono || "",
            email: pendiente?.email || "",
            avatarUrl: pendiente?.avatarUrl || ""
        }
    });
});

router.post("/register", limitadorRegistro, validarCsrf, async (req, res, next) => {
    const rut = typeof req.body.rut === "string" ? req.body.rut.trim() : "";
    const primerNombre = typeof req.body.primerNombre === "string" ? req.body.primerNombre.trim() : "";
    const apellidoPaterno = typeof req.body.apellidoPaterno === "string" ? req.body.apellidoPaterno.trim() : "";
    const apellidoMaterno = typeof req.body.apellidoMaterno === "string" ? req.body.apellidoMaterno.trim() : "";
    const telefono = typeof req.body.telefono === "string" ? req.body.telefono.trim() : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const passwordConfirmation = typeof req.body.passwordConfirmation === "string" ? req.body.passwordConfirmation : "";
    const avatarUrl = typeof req.body.avatarUrl === "string" ? req.body.avatarUrl.trim() : "";
    const destination = destinoVecinalSeguro(req.body.next);

    const values = {
        rut,
        primerNombre,
        apellidoPaterno,
        apellidoMaterno,
        telefono,
        email,
        avatarUrl
    };

    const validacion = validarDatosRegistroVecino(
        {
            rut,
            primerNombre,
            apellidoPaterno,
            apellidoMaterno,
            telefono,
            email,
            password,
            passwordConfirmation,
            avatarUrl
        },
        { exigirPassword: true }
    );

    const errors = [...validacion.errores];

    if (!errors.length) {
        try {
            const disponibilidad = await verificarDisponibilidadVecino(req, {
                email: validacion.datos.email,
                rut: validacion.datos.rut
            });
            if (!disponibilidad.disponible) {
                errors.push(...disponibilidad.errores);
            }
        } catch (error) {
            console.error("Error verificando disponibilidad de cuenta vecinal:", error.message || error);
        }
    }

    if (errors.length) {
        return res.status(422).render("register.ejs", {
            title: "Crear cuenta vecinal - Muni Sport",
            csrfToken: csrfTokenPara(req),
            next: destination,
            errors,
            avataresDisponibles: AVATARES_VECINO_PREESTABLECIDOS,
            values
        });
    }

    try {
        const desafioPrevio = req.session?.pendingResidentRegistration;
        const mismoCorreoActivo = desafioPrevio
            && desafioPrevio.expiresAt > Date.now()
            && desafioPrevio.email === validacion.datos.email;

        if (mismoCorreoActivo) {
            if ((desafioPrevio.intentos || 0) >= (desafioPrevio.maxIntentos || 5)) {
                return res.status(429).render("register.ejs", {
                    title: "Crear cuenta vecinal - Muni Sport",
                    csrfToken: csrfTokenPara(req),
                    next: destination,
                    errors: ["Superaste el número máximo de intentos de verificación. Espera unos minutos antes de volver a intentarlo."],
                    avataresDisponibles: AVATARES_VECINO_PREESTABLECIDOS,
                    values
                });
            }
            if ((desafioPrevio.reenvios || 0) >= (desafioPrevio.maxReenvios || 3)) {
                return res.status(429).render("register.ejs", {
                    title: "Crear cuenta vecinal - Muni Sport",
                    csrfToken: csrfTokenPara(req),
                    next: destination,
                    errors: ["Alcanzaste el máximo de reenvíos permitidos para este registro. Espera unos minutos antes de volver a intentarlo."],
                    avataresDisponibles: AVATARES_VECINO_PREESTABLECIDOS,
                    values
                });
            }
        }

        const desafio = crearDesafioVerificacionCorreo(
            {
                ...validacion.datos,
                password
            },
            mismoCorreoActivo
                ? {
                    intentos: desafioPrevio.intentos || 0,
                    maxIntentos: desafioPrevio.maxIntentos || 5,
                    reenvios: (desafioPrevio.reenvios || 0) + 1,
                    maxReenvios: desafioPrevio.maxReenvios || 3
                }
                : {}
        );

        await enviarCodigoVerificacionCorreo({
            email: validacion.datos.email,
            primerNombre: validacion.datos.primerNombre,
            codigo: desafio.codigo
        });

        req.session.pendingResidentRegistration = desafio;
        const query = new URLSearchParams();
        if (destination !== "/") query.set("next", destination);
        const sufijo = query.size ? `?${query.toString()}` : "";
        return res.redirect(303, `/register/verificar${sufijo}`);
    } catch (error) {
        console.error("Error enviando el código de verificación por correo:", error.message || error);
        return res.status(503).render("register.ejs", {
            title: "Crear cuenta vecinal - Muni Sport",
            csrfToken: csrfTokenPara(req),
            next: destination,
            errors: ["No pudimos enviar el código de verificación a tu correo. Verifica la configuración SMTP_USER y SMTP_PASS en el archivo .env."],
            avataresDisponibles: AVATARES_VECINO_PREESTABLECIDOS,
            values
        });
    }
});

router.get("/register/verificar", (req, res) => {
    if (req.session?.residentSession) return res.redirect("/");
    const desafio = req.session?.pendingResidentRegistration;
    const destination = destinoVecinalSeguro(req.query.next);

    if (!desafio?.datos?.email) {
        return res.redirect("/register");
    }

    res.set("Cache-Control", "no-store");
    return res.render("register-verify.ejs", {
        title: "Verificar correo electrónico - Muni Sport",
        csrfToken: csrfTokenPara(req),
        next: destination,
        email: desafio.datos.email,
        notice: req.query.reenviado === "1"
            ? "Te enviamos un nuevo código de verificación de 4 dígitos a tu correo."
            : null,
        errors: []
    });
});

router.post("/register/reenviar-codigo", limitadorReenvioCodigo, validarCsrf, async (req, res, next) => {
    const desafioActual = req.session?.pendingResidentRegistration;
    const destination = destinoVecinalSeguro(req.body.next);

    if (!desafioActual?.datos?.email) {
        return res.redirect(303, "/register");
    }

    const resultadoReenvio = reenviarDesafioVerificacionCorreo(desafioActual);
    if (!resultadoReenvio.ok) {
        return res.status(429).render("register-verify.ejs", {
            title: "Verificar correo electrónico - Muni Sport",
            csrfToken: csrfTokenPara(req),
            next: destination,
            email: desafioActual.datos.email,
            notice: null,
            errors: [resultadoReenvio.error]
        });
    }

    try {
        const nuevoDesafio = resultadoReenvio.desafio;
        await enviarCodigoVerificacionCorreo({
            email: nuevoDesafio.datos.email,
            primerNombre: nuevoDesafio.datos.primerNombre,
            codigo: nuevoDesafio.codigo
        });

        req.session.pendingResidentRegistration = nuevoDesafio;
        const query = new URLSearchParams({ reenviado: "1" });
        if (destination !== "/") query.set("next", destination);
        return res.redirect(303, `/register/verificar?${query.toString()}`);
    } catch (error) {
        next(error);
    }
});

router.post("/register/verificar", limitadorVerificacionCorreo, validarCsrf, async (req, res, next) => {
    const desafio = req.session?.pendingResidentRegistration;
    const destination = destinoVecinalSeguro(req.body.next);

    if (!desafio?.datos?.email) {
        return res.redirect(303, "/register");
    }

    const verificacion = verificarCodigoCorreo(desafio, req.body.codigo);
    if (!verificacion.valido) {
        return res.status(422).render("register-verify.ejs", {
            title: "Verificar correo electrónico - Muni Sport",
            csrfToken: csrfTokenPara(req),
            next: destination,
            email: desafio.datos.email,
            notice: null,
            errors: [verificacion.error]
        });
    }

    try {
        const result = await registrarVecino(req, {
            ...desafio.datos,
            emailVerified: true
        });

        if (result.configuracion === false) {
            return res.status(503).render("register-verify.ejs", {
                title: "Verificar correo electrónico - Muni Sport",
                csrfToken: csrfTokenPara(req),
                next: destination,
                email: desafio.datos.email,
                notice: null,
                errors: ["Supabase no está configurado en este proyecto."]
            });
        }

        if (result.duplicado) {
            delete req.session.pendingResidentRegistration;
            return res.status(409).render("register.ejs", {
                title: "Crear cuenta vecinal - Muni Sport",
                csrfToken: csrfTokenPara(req),
                next: destination,
                errors: [result.error?.message || "El correo electrónico ya se encuentra registrado por otro usuario."],
                avataresDisponibles: AVATARES_VECINO_PREESTABLECIDOS,
                values: desafio.datos
            });
        }

        if (result.error || !result.user) {
            console.error("No se pudo registrar la cuenta vecinal:", result.error?.message || "Respuesta sin usuario");
            return res.status(400).render("register-verify.ejs", {
                title: "Verificar correo electrónico - Muni Sport",
                csrfToken: csrfTokenPara(req),
                next: destination,
                email: desafio.datos.email,
                notice: null,
                errors: ["No pudimos crear la cuenta. Revisa los datos e inténtalo nuevamente o inicia sesión si ya tienes una cuenta."]
            });
        }

        delete req.session.pendingResidentRegistration;

        if (!result.session) {
            const query = new URLSearchParams({ registro: "pendiente" });
            if (destination !== "/") query.set("next", destination);
            return res.redirect(303, `/login?${query.toString()}`);
        }
        guardarSesionVecinal(req, res, next, result.session, destination);
    } catch (error) {
        next(error);
    }
});

router.post("/logout", requireResident, validarCsrf, async (req, res, next) => {
    try {
        await req.supabaseResident.auth.signOut({ scope: "local" });
    } catch (error) {
        console.error("No se pudo cerrar la sesión vecinal de Supabase:", error.message || error);
    }

    delete req.session.residentSession;
    delete req.session.supabaseSession;
    return req.session.destroy((error) => {
        if (error) return next(error);
        res.clearCookie("munisport.sid", {
            httpOnly: true,
            sameSite: "lax",
            secure: process.env.NODE_ENV === "production"
        });
        res.redirect(303, "/");
    });
});

router.get("/favoritos", requireResident, async (req, res, next) => {
    try {
        const [{ data: favoritos, error: favoritosError }, { data: inscripciones }] = await Promise.all([
            req.supabaseResident.from("actividad_favoritos").select("actividad_id"),
            req.supabaseResident.from("inscripciones").select("actividad_id")
        ]);
        if (favoritosError) throw favoritosError;

        const favoriteIds = (favoritos || []).map((favorito) => favorito.actividad_id);
        const enrolledIds = (inscripciones || []).map((inscripcion) => inscripcion.actividad_id);
        let actividades = [];
        if (favoriteIds.length) {
            const { data, error } = await req.supabaseResident
                .from("actividades")
                .select("id,nombre,descripcion,categoria,fecha,lugar,cupos_totales,cupos_ocupados,estado,imagen,requiere_pago,monto_cuota")
                .in("id", favoriteIds)
                .order("fecha", { ascending: true });
            if (error) throw error;
            actividades = (data || []).map((item) => ({
                ...item,
                imagen: normalizarRutaImagenWebp(item.imagen)
            }));
        }

        res.render("favoritos.ejs", {
            title: "Mis favoritos - Muni Sport",
            actividades,
            categoria: "todas",
            buscar: "",
            favoriteIds,
            enrolledIds,
            csrfToken: csrfTokenPara(req),
            currentPath: req.originalUrl,
            reintentarUrl: "/favoritos",
            catalogoError: false,
            favoritoError: req.query.error === "guardar"
        });
    } catch (error) {
        console.error("No se pudieron cargar los favoritos:", error.message || error);
        res.status(503).render("favoritos.ejs", {
            title: "Mis favoritos - Muni Sport",
            actividades: [],
            categoria: "todas",
            buscar: "",
            favoriteIds: [],
            enrolledIds: [],
            csrfToken: csrfTokenPara(req),
            currentPath: req.originalUrl,
            reintentarUrl: "/favoritos",
            catalogoError: true,
            favoritoError: false
        });
    }
});

router.post("/favoritos/:id", requireResident, validarCsrf, async (req, res, next) => {
    const destination = destinoVecinalSeguro(req.body.returnTo, "/favoritos");
    const esAjax = req.xhr || req.headers["x-requested-with"] === "XMLHttpRequest" || req.headers.accept?.includes("application/json");

    if (!idValido.test(req.params.id)) {
        if (esAjax) {
            return res.status(404).json({ ok: false, error: "Actividad no válida o no encontrada." });
        }
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    try {
        let error;
        if (req.body.action === "remove") {
            ({ error } = await req.supabaseResident
                .from("actividad_favoritos")
                .delete()
                .eq("actividad_id", req.params.id));
        } else {
            ({ error } = await req.supabaseResident
                .from("actividad_favoritos")
                .upsert(
                    { actividad_id: req.params.id },
                    { onConflict: "user_id,actividad_id", ignoreDuplicates: true }
                ));
        }
        if (error) throw error;

        if (esAjax) {
            return res.json({
                ok: true,
                action: req.body.action === "remove" ? "removed" : "added",
                actividadId: req.params.id
            });
        }

        res.redirect(303, destination);
    } catch (error) {
        console.error("No se pudo actualizar un favorito:", error.message || error);
        if (esAjax) {
            return res.status(500).json({ ok: false, error: "No se pudo actualizar el favorito." });
        }
        const separator = destination.includes("?") ? "&" : "?";
        res.redirect(303, `${destination}${separator}error=guardar`);
    }
});

router.get("/inscripciones", requireResident, async (req, res) => {
    try {
        const [{ data: inscripciones, error: inscripcionesError }, { data: favoritos }] = await Promise.all([
            req.supabaseResident.from("inscripciones").select("actividad_id"),
            req.supabaseResident.from("actividad_favoritos").select("actividad_id")
        ]);
        if (inscripcionesError) throw inscripcionesError;

        const enrolledIds = (inscripciones || []).map((inscripcion) => inscripcion.actividad_id);
        const favoriteIds = (favoritos || []).map((favorito) => favorito.actividad_id);
        let actividades = [];
        if (enrolledIds.length) {
            const { data, error } = await req.supabaseResident
                .from("actividades")
                .select("id,nombre,descripcion,categoria,fecha,lugar,cupos_totales,cupos_ocupados,estado,imagen,requiere_pago,monto_cuota")
                .in("id", enrolledIds)
                .order("fecha", { ascending: true });
            if (error) throw error;
            actividades = (data || []).map((item) => ({
                ...item,
                imagen: normalizarRutaImagenWebp(item.imagen)
            }));
        }

        res.render("inscripciones.ejs", {
            title: "Mis inscripciones - Muni Sport",
            actividades,
            categoria: "todas",
            buscar: "",
            favoriteIds,
            enrolledIds,
            csrfToken: csrfTokenPara(req),
            currentPath: req.originalUrl,
            reintentarUrl: "/inscripciones",
            catalogoError: false,
            favoritoError: req.query.error === "guardar"
        });
    } catch (error) {
        console.error("No se pudieron cargar las inscripciones:", error.message || error);
        res.status(503).render("inscripciones.ejs", {
            title: "Mis inscripciones - Muni Sport",
            actividades: [],
            categoria: "todas",
            buscar: "",
            favoriteIds: [],
            enrolledIds: [],
            csrfToken: csrfTokenPara(req),
            currentPath: req.originalUrl,
            reintentarUrl: "/inscripciones",
            catalogoError: true,
            favoritoError: false
        });
    }
});

router.get("/inscripciones/:id", requireResident, async (req, res, next) => {
    if (!idValido.test(req.params.id)) {
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    try {
        const { data: actividad, error: actividadError } = await req.supabaseResident
            .from("actividades")
            .select("id,nombre,descripcion,categoria,fecha,lugar,latitud,longitud,cupos_totales,cupos_ocupados,estado,imagen,requiere_pago,monto_cuota")
            .eq("id", req.params.id)
            .maybeSingle();
        if (actividadError) throw actividadError;
        if (!actividad) {
            return res.status(404).render("error.ejs", {
                title: "Actividad no encontrada - Muni Sport",
                status: 404,
                message: "La actividad que buscas no existe o ya no está disponible."
            });
        }

        const { data: inscripcion, error: inscripcionError } = await req.supabaseResident
            .from("inscripciones")
            .select("created_at,pago_id")
            .eq("actividad_id", actividad.id)
            .maybeSingle();
        if (inscripcionError) throw inscripcionError;

        let pagoConfirmado = null;
        if (inscripcion?.pago_id) {
            const { data: pagoData } = await req.supabaseResident
                .from("pagos_inscripcion")
                .select("buy_order,monto,authorization_code,payment_type_code,installments_number,card_last4,transaction_date,estado")
                .eq("id", inscripcion.pago_id)
                .maybeSingle();
            pagoConfirmado = pagoData || null;
        }

        let pagoPendiente = null;
        if (!inscripcion && actividad.requiere_pago) {
            const { data: pendienteData } = await req.supabaseResident
                .from("pagos_inscripcion")
                .select("id,buy_order,monto,expira_at,estado")
                .eq("actividad_id", actividad.id)
                .eq("cupo_reservado", true)
                .in("estado", ["iniciado", "pendiente"])
                .gt("expira_at", new Date().toISOString())
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle();
            pagoPendiente = pendienteData || null;
        }

        const estados = {
            confirmada: { tipo: "success", mensaje: "Tu inscripción quedó confirmada. Tu cupo está reservado." },
            cancelada: { tipo: "info", mensaje: "Cancelaste tu inscripción y el cupo quedó liberado." },
            cancelada_reembolsada: { tipo: "info", mensaje: "Cancelaste tu inscripción, el cupo quedó liberado y se procesó el reembolso en Webpay." },
            duplicada: { tipo: "info", mensaje: "Ya estás inscrito en esta actividad." },
            no_inscrito: { tipo: "info", mensaje: "No tienes una inscripción activa en esta actividad." },
            requiere_pago: { tipo: "info", mensaje: "Esta actividad requiere el pago de una cuota mediante Webpay Plus para confirmar el cupo." },
            pago_en_curso: { tipo: "info", mensaje: "Ya tienes un intento de pago activo para esta actividad. Puedes cancelarlo abajo para iniciar uno nuevo o esperar 10 minutos." },
            intento_cancelado: { tipo: "info", mensaje: "Se liberó tu intento de pago anterior. Ya puedes iniciar un nuevo pago." },
            sin_cupos: { tipo: "error", mensaje: "La actividad ya no tiene cupos disponibles." },
            inscripcion_cerrada: { tipo: "error", mensaje: "Las inscripciones para esta actividad están cerradas." },
            error: { tipo: "error", mensaje: "No pudimos confirmar la inscripción. Inténtalo nuevamente." },
            error_webpay: { tipo: "error", mensaje: "No pudimos iniciar el pago en Webpay Plus. No se realizó ningún cobro; inténtalo nuevamente." },
            error_reembolso: { tipo: "error", mensaje: "No pudimos procesar el reembolso en Webpay. Tu inscripción sigue activa; inténtalo nuevamente o contacta a coordinación." },
            reembolso_fuera_de_plazo: { tipo: "error", mensaje: `Los reembolsos solo se pueden solicitar hasta ${HORAS_LIMITE_REEMBOLSO} horas antes del inicio de la actividad.` },
            reembolso_en_curso: { tipo: "info", mensaje: "Ya existe una solicitud de reembolso en curso para esta inscripción. Espera unos segundos y recarga la página." },
            error_cancelar: { tipo: "error", mensaje: "No pudimos cancelar la inscripción. Verifica que la migración de cancelación esté aplicada en Supabase e inténtalo nuevamente." }
        };

        res.render("inscripcion.ejs", {
            title: `Inscripción - ${actividad.nombre} - Muni Sport`,
            actividad,
            inscripcion,
            pagoConfirmado,
            pagoPendiente,
            puedeReembolsar: pagoConfirmado ? puedeSolicitarReembolso(actividad.fecha) : false,
            horasLimiteReembolso: HORAS_LIMITE_REEMBOLSO,
            cuposDisponibles: Math.max(0, actividad.cupos_totales - actividad.cupos_ocupados),
            estadoInscripcion: estados[req.query.estado] || null,
            correoInscripcion: ({
                enviado: "enviado",
                sin_configurar: "sin_configurar",
                error: "error"
            })[req.query.correo] || null,
            csrfToken: csrfTokenPara(req),
            mapaLeaflet: true
        });
    } catch (error) {
        next(error);
    }
});

router.post("/inscripciones/:id", requireResident, validarCsrf, async (req, res, next) => {
    if (!idValido.test(req.params.id)) {
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    try {
        const { data, error } = await req.supabaseResident.rpc("inscribir_en_actividad", {
            p_actividad_id: req.params.id
        });
        if (error) throw error;

        const estado = data?.status === "confirmada"
            ? "confirmada"
            : data?.status === "duplicada"
                ? "duplicada"
                : data?.status === "requiere_pago"
                    ? "requiere_pago"
                    : data?.status === "sin_cupos"
                        ? "sin_cupos"
                        : data?.status === "inscripcion_cerrada"
                            ? "inscripcion_cerrada"
                            : data?.status === "actividad_no_encontrada"
                                ? null
                                : "error";

        if (data?.status === "actividad_no_encontrada") {
            return res.status(404).render("error.ejs", {
                title: "Actividad no encontrada - Muni Sport",
                status: 404,
                message: "La actividad que buscas no existe o ya no está disponible."
            });
        }

        let correoEstado = "";
        if (estado === "confirmada") {
            try {
                const { data: actividad, error: actividadError } = await req.supabaseResident
                    .from("actividades")
                    .select("id,nombre,fecha,lugar")
                    .eq("id", req.params.id)
                    .maybeSingle();
                if (actividadError || !actividad) throw actividadError || new Error("Actividad no disponible.");

                const sesionVecinal = req.session?.residentSession;
                const resultadoCorreo = await enviarConfirmacionInscripcion({
                    email: sesionVecinal?.email,
                    primerNombre: sesionVecinal?.profile?.primerNombre,
                    actividad
                });
                correoEstado = resultadoCorreo.enviado ? "enviado" : "sin_configurar";
            } catch {
                console.error("No se pudo enviar el correo de confirmación de inscripción.");
                correoEstado = "error";
            }
        }

        const parametros = new URLSearchParams();
        if (estado) parametros.set("estado", estado);
        if (correoEstado) parametros.set("correo", correoEstado);
        const query = parametros.toString();
        const destino = "/inscripciones/" + req.params.id + (query ? "?" + query : "");
        res.redirect(303, destino);
    } catch (error) {
        console.error("No se pudo procesar la inscripción:", error.message || error);
        res.redirect(303, `/inscripciones/${req.params.id}?estado=error`);
    }
});

router.post("/inscripciones/:id/cancelar", requireResident, limitadorPagosUsuario, validarCsrf, async (req, res) => {
    if (!idValido.test(req.params.id)) {
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    try {
        const { data: inscripcionActual, error: errorConsulta } = await req.supabaseResident
            .from("inscripciones")
            .select("pago_id")
            .eq("actividad_id", req.params.id)
            .maybeSingle();
        if (errorConsulta) throw errorConsulta;

        if (inscripcionActual?.pago_id) {
            const supabaseService = req.supabaseService;
            const userId = req.session?.residentSession?.userId;
            if (!supabaseService || !userId) {
                return res.redirect(303, `/inscripciones/${req.params.id}?estado=error_reembolso`);
            }

            const { data: reclamo, error: errorReclamo } = await supabaseService.rpc("reclamar_reembolso_inscripcion", {
                p_actividad_id: req.params.id,
                p_user_id: userId
            });
            if (errorReclamo) throw errorReclamo;

            if (reclamo?.status === "fuera_de_plazo_reembolso") {
                return res.redirect(303, `/inscripciones/${req.params.id}?estado=reembolso_fuera_de_plazo`);
            }
            if (reclamo?.status === "reembolso_en_curso") {
                return res.redirect(303, `/inscripciones/${req.params.id}?estado=reembolso_en_curso`);
            }
            if (reclamo?.status === "no_inscrito") {
                return res.redirect(303, `/inscripciones/${req.params.id}?estado=no_inscrito`);
            }
            if (reclamo?.status !== "reclamado" || !reclamo.token_ws || !reclamo.pago_id) {
                return res.redirect(303, `/inscripciones/${req.params.id}?estado=error_reembolso`);
            }

            let reembolso;
            try {
                reembolso = await servicioWebpay(req).reembolsarTransaccionWebpay(reclamo.token_ws, reclamo.monto);
            } catch (errorWebpay) {
                console.error("Error solicitando reembolso en Webpay:", errorWebpay.message || errorWebpay);
                try {
                    await supabaseService.rpc("revertir_reclamo_reembolso", {
                        p_pago_id: reclamo.pago_id,
                        p_user_id: userId
                    });
                } catch {
                    // Se mantiene el bloqueo si no pudo revertirse.
                }
                return res.redirect(303, `/inscripciones/${req.params.id}?estado=error_reembolso`);
            }

            if (!reembolso?.reembolsado) {
                try {
                    await supabaseService.rpc("revertir_reclamo_reembolso", {
                        p_pago_id: reclamo.pago_id,
                        p_user_id: userId
                    });
                } catch {
                    // Se mantiene el bloqueo si no pudo revertirse.
                }
                return res.redirect(303, `/inscripciones/${req.params.id}?estado=error_reembolso`);
            }

            const { data: dataReembolso, error: errorCancelacion } = await supabaseService.rpc("cancelar_inscripcion_con_reembolso", {
                p_actividad_id: req.params.id,
                p_user_id: userId,
                p_pago_id: reclamo.pago_id,
                p_reembolso_tipo: reembolso.tipo || null,
                p_reembolso_codigo: reembolso.codigo || null
            });
            if (errorCancelacion) throw errorCancelacion;

            const estadoFinal = dataReembolso?.status === "cancelada_reembolsada"
                ? "cancelada_reembolsada"
                : "error_cancelar";
            return res.redirect(303, `/inscripciones/${req.params.id}?estado=${estadoFinal}`);
        }

        const { data, error } = await req.supabaseResident.rpc("cancelar_inscripcion_actividad", {
            p_actividad_id: req.params.id
        });
        if (error) throw error;

        if (data?.status === "actividad_no_encontrada") {
            return res.status(404).render("error.ejs", {
                title: "Actividad no encontrada - Muni Sport",
                status: 404,
                message: "La actividad que buscas no existe o ya no está disponible."
            });
        }

        const estado = data?.status === "cancelada"
            ? "cancelada"
            : data?.status === "no_inscrito"
                ? "no_inscrito"
                : data?.status === "requiere_reembolso"
                    ? "error_reembolso"
                    : "error_cancelar";

        res.redirect(303, `/inscripciones/${req.params.id}?estado=${estado}`);
    } catch (error) {
        console.error("No se pudo cancelar la inscripción:", error.message || error);
        res.redirect(303, `/inscripciones/${req.params.id}?estado=error_cancelar`);
    }
});

router.get("/asistencia/:token", async (req, res) => {
    const token = typeof req.params.token === "string" ? req.params.token : "";
    if (!tokenAsistenciaValido.test(token)) {
        return renderPaginaAsistencia(req, res, { estado: "invalida", status: 400 });
    }

    const estadosDeResultado = {
        confirmada: "confirmada",
        liberado: "liberada",
        vencido: "vencida",
        ya_confirmada: "ya_confirmada"
    };
    const estadoDeResultado = estadosDeResultado[req.query.resultado];
    if (estadoDeResultado) return renderPaginaAsistencia(req, res, { estado: estadoDeResultado });

    const supabase = req.supabaseService;
    if (!supabase) {
        return renderPaginaAsistencia(req, res, { estado: "no_disponible", status: 503 });
    }

    try {
        const tokenHash = createHash("sha256").update(token).digest("hex");
        const { data, error } = await supabase
            .from("inscripciones")
            .select("asistencia_estado,asistencia_token_expira_at,pago_id,actividades!inner(nombre,fecha,lugar,requiere_pago)")
            .eq("asistencia_token_hash", tokenHash)
            .maybeSingle();
        if (error) throw error;
        if (!data) return renderPaginaAsistencia(req, res, { estado: "invalida", status: 404 });

        const actividad = data.actividades;
        if (data.asistencia_estado === "confirmada") {
            return renderPaginaAsistencia(req, res, { actividad, estado: "confirmada" });
        }

        if (!data.asistencia_token_expira_at || new Date(data.asistencia_token_expira_at) <= new Date()) {
            return renderPaginaAsistencia(req, res, { actividad, estado: "vencida" });
        }

        return renderPaginaAsistencia(req, res, { actividad, estado: "pendiente" });
    } catch (error) {
        console.error("No se pudo abrir el enlace de asistencia:", error.message || error);
        return renderPaginaAsistencia(req, res, { estado: "no_disponible", status: 503 });
    }
});

router.post("/asistencia/:token", validarCsrf, async (req, res) => {
    const token = typeof req.params.token === "string" ? req.params.token : "";
    const respuesta = typeof req.body.respuesta === "string" ? req.body.respuesta : "";
    if (!tokenAsistenciaValido.test(token) || !["si", "no"].includes(respuesta)) {
        return renderPaginaAsistencia(req, res, { estado: "invalida", status: 400 });
    }

    const supabase = req.supabaseService;
    if (!supabase) {
        return renderPaginaAsistencia(req, res, { estado: "no_disponible", status: 503 });
    }

    try {
        const tokenHash = createHash("sha256").update(token).digest("hex");

        if (respuesta === "no" && typeof supabase.from === "function") {
            const { data: inscripcionAsistencia } = await supabase
                .from("inscripciones")
                .select("actividad_id,user_id,pago_id,asistencia_estado,asistencia_token_expira_at")
                .eq("asistencia_token_hash", tokenHash)
                .maybeSingle();

            if (
                inscripcionAsistencia?.pago_id
                && inscripcionAsistencia.asistencia_estado !== "confirmada"
                && inscripcionAsistencia.asistencia_token_expira_at
                && new Date(inscripcionAsistencia.asistencia_token_expira_at) > new Date()
            ) {
                const { data: reclamo, error: errorReclamo } = await supabase.rpc("reclamar_reembolso_inscripcion", {
                    p_actividad_id: inscripcionAsistencia.actividad_id,
                    p_user_id: inscripcionAsistencia.user_id
                });
                if (errorReclamo) throw errorReclamo;

                if (reclamo?.status === "reclamado" && reclamo.token_ws && reclamo.pago_id) {
                    let reembolso;
                    try {
                        reembolso = await servicioWebpay(req).reembolsarTransaccionWebpay(reclamo.token_ws, reclamo.monto);
                    } catch (errorWebpay) {
                        console.error("Error reembolsando desde enlace de asistencia:", errorWebpay.message || errorWebpay);
                        await supabase.rpc("revertir_reclamo_reembolso", {
                            p_pago_id: reclamo.pago_id,
                            p_user_id: inscripcionAsistencia.user_id
                        });
                        return renderPaginaAsistencia(req, res, { estado: "no_disponible", status: 503 });
                    }
                    if (!reembolso?.reembolsado) {
                        await supabase.rpc("revertir_reclamo_reembolso", {
                            p_pago_id: reclamo.pago_id,
                            p_user_id: inscripcionAsistencia.user_id
                        });
                        return renderPaginaAsistencia(req, res, { estado: "no_disponible", status: 503 });
                    }
                    const { data: dataCancelacion, error: errorCancelacion } = await supabase.rpc("cancelar_inscripcion_con_reembolso", {
                        p_actividad_id: inscripcionAsistencia.actividad_id,
                        p_user_id: inscripcionAsistencia.user_id,
                        p_pago_id: reclamo.pago_id,
                        p_reembolso_tipo: reembolso.tipo || null,
                        p_reembolso_codigo: reembolso.codigo || null
                    });
                    if (errorCancelacion || dataCancelacion?.status !== "cancelada_reembolsada") {
                        return renderPaginaAsistencia(req, res, { estado: "no_disponible", status: 503 });
                    }
                    return res.redirect(303, "/asistencia/" + encodeURIComponent(token) + "?resultado=liberado");
                }

                // Si faltan menos de 48h, se respeta la política: no se emite reembolso, pero puede liberar el cupo.
                if (reclamo?.status !== "fuera_de_plazo_reembolso") {
                    return renderPaginaAsistencia(req, res, { estado: "no_disponible", status: 503 });
                }
            }
        }

        const { data, error } = await supabase.rpc("responder_confirmacion_asistencia", {
            p_token_hash: tokenHash,
            p_respuesta: respuesta
        });
        if (error) throw error;

        const resultados = {
            asistencia_confirmada: "confirmada",
            cupo_liberado: "liberado",
            enlace_vencido: "vencido",
            ya_confirmada: "ya_confirmada"
        };
        const resultado = resultados[data?.status];
        if (!resultado) return renderPaginaAsistencia(req, res, { estado: "invalida", status: 400 });
        return res.redirect(303, "/asistencia/" + encodeURIComponent(token) + "?resultado=" + resultado);
    } catch (error) {
        console.error("No se pudo guardar la respuesta de asistencia:", error.message || error);
        return renderPaginaAsistencia(req, res, { estado: "no_disponible", status: 503 });
    }
});

router.get("/pagos", (req, res) => res.render("pagos.ejs", {
    title: "Inscripciones y pagos - Muni Sport"
}));

router.post("/pagos/webpay/iniciar/:id", requireResident, limitadorPagosUsuario, validarCsrf, async (req, res) => {
    if (!idValido.test(req.params.id)) {
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    const supabaseService = req.supabaseService;
    const publicUrl = req.app.locals.publicUrl;
    const userId = req.session?.residentSession?.userId;
    const webpay = servicioWebpay(req);

    if (!supabaseService || !publicUrl || !userId || !webpay.obtenerConfiguracionWebpay().configurado) {
        if (!supabaseService) {
            console.error("Webpay requiere SUPABASE_SERVICE_ROLE_KEY configurada en .env.");
        }
        return res.redirect(303, `/inscripciones/${req.params.id}?estado=error_webpay`);
    }

    const buyOrder = generarBuyOrder();
    const sessionId = generarSessionId(userId);
    let pagoId = null;

    try {
        const { data, error } = await supabaseService.rpc("iniciar_pago_inscripcion", {
            p_actividad_id: req.params.id,
            p_user_id: userId,
            p_buy_order: buyOrder,
            p_session_id: sessionId,
            p_minutos_reserva: MINUTOS_RESERVA_PAGO
        });
        if (error) throw error;

        if (data?.status === "actividad_no_encontrada") {
            return res.status(404).render("error.ejs", {
                title: "Actividad no encontrada - Muni Sport",
                status: 404,
                message: "La actividad que buscas no existe o ya no está disponible."
            });
        }

        if (data?.status !== "iniciado") {
            const mapaEstados = {
                duplicada: "duplicada",
                sin_cupos: "sin_cupos",
                inscripcion_cerrada: "inscripcion_cerrada",
                pago_en_curso: "pago_en_curso",
                actividad_gratuita: "error"
            };
            return res.redirect(303, `/inscripciones/${req.params.id}?estado=${mapaEstados[data?.status] || "error"}`);
        }

        pagoId = data.pago_id;
        const returnUrl = `${publicUrl.replace(/\/$/, "")}/pagos/webpay/retorno`;
        const transaccion = await webpay.crearTransaccionWebpay({
            buyOrder,
            sessionId,
            amount: data.monto,
            returnUrl
        });

        const { error: errorToken } = await supabaseService.rpc("registrar_token_webpay", {
            p_pago_id: pagoId,
            p_token_ws: transaccion.token
        });
        if (errorToken) throw errorToken;

        res.set("Cache-Control", "no-store");
        res.set("Referrer-Policy", "no-referrer");
        return res.render("pagos-redirigir.ejs", {
            title: "Redirigiendo a Webpay Plus - Muni Sport",
            webpayUrl: transaccion.url,
            tokenWs: transaccion.token,
            actividadNombre: data.actividad,
            monto: data.monto,
            buyOrder
        });
    } catch (error) {
        console.error("No se pudo iniciar la transacción en Webpay:", error.message || error);
        if (pagoId) {
            try {
                await supabaseService.rpc("liberar_pago_fallido", {
                    p_identificador: pagoId,
                    p_estado: "error_inicio",
                    p_datos: null
                });
            } catch {
                // La limpieza de expirados liberará el cupo si esta llamada falla.
            }
        }
        return res.redirect(303, `/inscripciones/${req.params.id}?estado=error_webpay`);
    }
});

router.post("/pagos/webpay/cancelar-intento/:id", requireResident, limitadorPagosUsuario, validarCsrf, async (req, res) => {
    if (!idValido.test(req.params.id)) {
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    const supabaseService = req.supabaseService;
    const userId = req.session?.residentSession?.userId;
    if (!supabaseService || !userId) {
        return res.redirect(303, `/inscripciones/${req.params.id}?estado=error_webpay`);
    }

    try {
        const { data: pendiente, error } = await supabaseService
            .from("pagos_inscripcion")
            .select("id,token_ws,buy_order,session_id,monto")
            .eq("actividad_id", req.params.id)
            .eq("user_id", userId)
            .eq("cupo_reservado", true)
            .in("estado", ["iniciado", "pendiente"])
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) throw error;
        if (!pendiente) {
            return res.redirect(303, `/inscripciones/${req.params.id}`);
        }

        // Si ya existe un token_ws, verificamos en Transbank antes de liberar para no cancelar un pago ya autorizado.
        if (pendiente.token_ws && typeof servicioWebpay(req).consultarEstadoWebpay === "function") {
            try {
                const estadoWebpay = await servicioWebpay(req).consultarEstadoWebpay(pendiente.token_ws);
                const evaluacion = evaluarRespuestaAutorizada(estadoWebpay, {
                    montoEsperado: pendiente.monto,
                    buyOrderEsperado: pendiente.buy_order,
                    sessionIdEsperado: pendiente.session_id || null
                });
                if (evaluacion.autorizado) {
                    const { data: resultadoConfirmar } = await supabaseService.rpc("confirmar_pago_inscripcion", {
                        p_token_ws: pendiente.token_ws,
                        p_datos: evaluacion.datosBd
                    });
                    if (resultadoConfirmar?.status === "confirmada" || resultadoConfirmar?.status === "ya_confirmada") {
                        return res.redirect(303, `/inscripciones/${req.params.id}?estado=confirmada`);
                    }
                }
            } catch {
                // Si Transbank no reconoce o expiró el token, continuamos con la liberación.
            }
        }

        await supabaseService.rpc("liberar_pago_fallido", {
            p_identificador: pendiente.id,
            p_estado: "anulado_usuario",
            p_datos: null
        });
        return res.redirect(303, `/inscripciones/${req.params.id}?estado=intento_cancelado`);
    } catch (error) {
        console.error("No se pudo liberar el intento de pago pendiente:", error.message || error);
        return res.redirect(303, `/inscripciones/${req.params.id}?estado=error_webpay`);
    }
});

router.all("/pagos/webpay/retorno", limitadorRetornoWebpay, async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");

    const supabaseService = req.supabaseService;
    if (!supabaseService) {
        return res.status(503).render("pagos-resultado.ejs", {
            title: "Resultado del pago - Muni Sport",
            estadoResultado: "error",
            pago: null,
            actividad: null,
            correoEstado: null
        });
    }

    const leerParametro = (clave) => {
        const deBody = typeof req.body?.[clave] === "string" ? req.body[clave].trim() : "";
        if (deBody) return deBody;
        return typeof req.query?.[clave] === "string" ? req.query[clave].trim() : "";
    };

    const tokenWs = leerParametro("token_ws");
    const tbkToken = leerParametro("TBK_TOKEN");
    const tbkOrdenCompra = leerParametro("TBK_ORDEN_COMPRA");
    const tbkIdSesion = leerParametro("TBK_ID_SESION");
    const webpay = servicioWebpay(req);

    const renderInvalido = (status = 400) => res.status(status).render("pagos-resultado.ejs", {
        title: "Pago no válido - Muni Sport",
        estadoResultado: "invalido",
        pago: null,
        actividad: null,
        correoEstado: null
    });

    try {
        // Caso 0 (Escenario 4 Webpay): llegan token_ws y TBK_TOKEN juntos -> error en formulario, NUNCA llamar a commit.
        if (tokenWs && tbkToken) {
            const tokenCandidato = esTokenWebpayValido(tbkToken)
                ? tbkToken
                : (esTokenWebpayValido(tokenWs) ? tokenWs : "");
            if (!tokenCandidato) return renderInvalido(400);

            const { data: pagoErrorForm, error: errorConsulta } = await supabaseService
                .from("pagos_inscripcion")
                .select("id,buy_order,session_id,estado")
                .eq("token_ws", tokenCandidato)
                .maybeSingle();
            if (errorConsulta) throw errorConsulta;
            if (!pagoErrorForm) return renderInvalido(404);

            if (["iniciado", "pendiente"].includes(pagoErrorForm.estado)) {
                let yaAutorizadoEnTbk = false;
                if (typeof webpay.consultarEstadoWebpay === "function") {
                    try {
                        const estadoTbk = await webpay.consultarEstadoWebpay(tokenCandidato);
                        yaAutorizadoEnTbk = estadoTbk?.status === "AUTHORIZED" && estadoTbk?.response_code === 0;
                    } catch {
                        // Si Transbank falla al consultar status en un aborto, procedemos a liberar.
                    }
                }
                if (!yaAutorizadoEnTbk) {
                    await supabaseService.rpc("liberar_pago_fallido", {
                        p_identificador: pagoErrorForm.id,
                        p_estado: "anulado_usuario",
                        p_datos: null
                    });
                }
            }

            return res.redirect(303, `/pagos/resultado/${encodeURIComponent(pagoErrorForm.buy_order)}`);
        }

        // Caso 1: Pago anulado por el usuario en Webpay (TBK_TOKEN sin token_ws; no llamar a commit).
        if (tbkToken && !tokenWs) {
            if (!esTokenWebpayValido(tbkToken)) return renderInvalido(400);

            const { data: pagoAnulado, error: errorConsulta } = await supabaseService
                .from("pagos_inscripcion")
                .select("id,buy_order,session_id,estado")
                .eq("token_ws", tbkToken)
                .maybeSingle();
            if (errorConsulta) throw errorConsulta;
            if (!pagoAnulado) return renderInvalido(404);

            if (tbkOrdenCompra && tbkOrdenCompra !== pagoAnulado.buy_order) return renderInvalido(400);
            if (tbkIdSesion && pagoAnulado.session_id && tbkIdSesion !== pagoAnulado.session_id) return renderInvalido(400);

            if (["iniciado", "pendiente"].includes(pagoAnulado.estado)) {
                let yaAutorizadoEnTbk = false;
                if (typeof webpay.consultarEstadoWebpay === "function") {
                    try {
                        const estadoTbk = await webpay.consultarEstadoWebpay(tbkToken);
                        yaAutorizadoEnTbk = estadoTbk?.status === "AUTHORIZED" && estadoTbk?.response_code === 0;
                    } catch {
                        // Transbank puede responder error/abortado si la sesión se anuló.
                    }
                }
                if (!yaAutorizadoEnTbk) {
                    await supabaseService.rpc("liberar_pago_fallido", {
                        p_identificador: pagoAnulado.id,
                        p_estado: "anulado_usuario",
                        p_datos: null
                    });
                }
            }

            return res.redirect(303, `/pagos/resultado/${encodeURIComponent(pagoAnulado.buy_order)}`);
        }

        // Caso 2: Timeout en el formulario de Webpay (sin token_ws ni TBK_TOKEN).
        // Exige coincidencia de TBK_ORDEN_COMPRA + TBK_ID_SESION y verificación de expiración/estado real en Transbank.
        if (!tokenWs && tbkOrdenCompra) {
            if (!esBuyOrderValida(tbkOrdenCompra) || !tbkIdSesion || tbkIdSesion.length > 61) {
                return renderInvalido(400);
            }

            const { data: pagoTimeout, error: errorConsulta } = await supabaseService
                .from("pagos_inscripcion")
                .select("id,token_ws,buy_order,session_id,estado,expira_at")
                .eq("buy_order", tbkOrdenCompra)
                .eq("session_id", tbkIdSesion)
                .maybeSingle();
            if (errorConsulta) throw errorConsulta;
            if (!pagoTimeout) return renderInvalido(404);

            if (["iniciado", "pendiente"].includes(pagoTimeout.estado)) {
                const vencidoEnServidor = pagoTimeout.expira_at
                    && new Date(pagoTimeout.expira_at).getTime() <= Date.now();
                let confirmadoExpiradoEnTbk = false;
                if (!vencidoEnServidor && pagoTimeout.token_ws && typeof webpay.consultarEstadoWebpay === "function") {
                    try {
                        const estadoTbk = await webpay.consultarEstadoWebpay(pagoTimeout.token_ws);
                        confirmadoExpiradoEnTbk = Boolean(
                            estadoTbk?.status && !["INITIALIZED", "AUTHORIZED"].includes(estadoTbk.status)
                        );
                    } catch {
                        confirmadoExpiradoEnTbk = false;
                    }
                }

                if (vencidoEnServidor || confirmadoExpiradoEnTbk) {
                    await supabaseService.rpc("liberar_pago_fallido", {
                        p_identificador: pagoTimeout.id,
                        p_estado: "expirado",
                        p_datos: null
                    });
                }
            }

            return res.redirect(303, `/pagos/resultado/${encodeURIComponent(pagoTimeout.buy_order)}`);
        }

        // Caso 3: Flujo normal con token_ws -> reclamo atómico y confirmación mediante commit.
        if (!esTokenWebpayValido(tokenWs)) {
            return renderInvalido(400);
        }

        const { data: reclamo, error: errorReclamo } = await supabaseService.rpc("reclamar_confirmacion_pago", {
            p_token_ws: tokenWs
        });
        if (errorReclamo) throw errorReclamo;

        if (!reclamo || reclamo.status === "pago_no_encontrado") {
            return renderInvalido(404);
        }
        if (reclamo.status === "ya_confirmada" || reclamo.status === "estado_final" || reclamo.status === "en_proceso") {
            return res.redirect(303, `/pagos/resultado/${encodeURIComponent(reclamo.buy_order)}`);
        }

        const confirmacion = await webpay.confirmarTransaccionWebpay(tokenWs, {
            montoEsperado: reclamo.monto,
            buyOrderEsperado: reclamo.buy_order,
            sessionIdEsperado: reclamo.session_id || null
        });

        if (confirmacion.autorizado) {
            const { data: resultadoConfirmar, error: errorConfirmar } = await supabaseService.rpc("confirmar_pago_inscripcion", {
                p_token_ws: tokenWs,
                p_datos: confirmacion.datosBd
            });
            if (errorConfirmar) throw errorConfirmar;

            if (resultadoConfirmar?.status === "sin_cupos_tardio") {
                try {
                    const reembolsoAuto = await webpay.reembolsarTransaccionWebpay(tokenWs, reclamo.monto);
                    if (reembolsoAuto?.reembolsado) {
                        await supabaseService.rpc("registrar_reembolso_pago", {
                            p_pago_id: resultadoConfirmar.pago_id || reclamo.pago_id,
                            p_reembolso_tipo: reembolsoAuto.tipo || null,
                            p_reembolso_codigo: reembolsoAuto.codigo || null
                        });
                    }
                } catch (errorReembolsoAuto) {
                    console.error("No se pudo reembolsar automáticamente cobro tardío sin cupos:", errorReembolsoAuto.message || errorReembolsoAuto);
                }
                return res.redirect(303, `/pagos/resultado/${encodeURIComponent(reclamo.buy_order)}`);
            }

            let correoEstado = "";
            try {
                const [{ data: actividad }, { data: vecino }] = await Promise.all([
                    supabaseService
                        .from("actividades")
                        .select("id,nombre,fecha,lugar")
                        .eq("id", reclamo.actividad_id)
                        .maybeSingle(),
                    supabaseService
                        .from("vecinos")
                        .select("correo,primer_nombre")
                        .eq("user_id", reclamo.user_id)
                        .maybeSingle()
                ]);
                const sesionEsDueno = req.session?.residentSession?.userId === reclamo.user_id;
                const emailDestino = vecino?.correo || (sesionEsDueno ? req.session?.residentSession?.email : null);
                const nombreDestino = vecino?.primer_nombre || (sesionEsDueno ? req.session?.residentSession?.profile?.primerNombre : null);
                if (actividad && emailDestino) {
                    const envio = await enviarConfirmacionInscripcion({
                        email: emailDestino,
                        primerNombre: nombreDestino,
                        actividad,
                        pago: {
                            buyOrder: reclamo.buy_order,
                            monto: reclamo.monto,
                            authorizationCode: confirmacion.datosBd.authorization_code,
                            cardLast4: confirmacion.datosBd.card_last4
                        }
                    });
                    correoEstado = envio.enviado ? "enviado" : "sin_configurar";
                }
            } catch {
                correoEstado = "error";
            }

            const query = new URLSearchParams();
            if (correoEstado) query.set("correo", correoEstado);
            const sufijo = query.size ? `?${query.toString()}` : "";
            return res.redirect(303, `/pagos/resultado/${encodeURIComponent(reclamo.buy_order)}${sufijo}`);
        }

        // Si Transbank aprobó el cobro pero falló la validación de integridad (monto/orden/sesión),
        // intentamos revertir inmediatamente en vez de descartar el cobro silenciosamente.
        if (confirmacion.aprobadoPorTransbank) {
            console.error("Discrepancia de integridad en commit Webpay para orden:", reclamo.buy_order);
            try {
                const montoCobrado = Number(confirmacion.respuesta?.amount);
                if (Number.isSafeInteger(montoCobrado) && montoCobrado > 0) {
                    const reembolsoIntegridad = await webpay.reembolsarTransaccionWebpay(tokenWs, montoCobrado);
                    if (reembolsoIntegridad?.reembolsado) {
                        await supabaseService.rpc("registrar_reembolso_pago", {
                            p_pago_id: reclamo.pago_id,
                            p_reembolso_tipo: reembolsoIntegridad.tipo || null,
                            p_reembolso_codigo: reembolsoIntegridad.codigo || null
                        });
                        return res.redirect(303, `/pagos/resultado/${encodeURIComponent(reclamo.buy_order)}`);
                    }
                }
            } catch (errorReembolsoIntegridad) {
                console.error("No se pudo revertir cobro con discrepancia de integridad:", errorReembolsoIntegridad.message || errorReembolsoIntegridad);
            }
        }

        await supabaseService.rpc("liberar_pago_fallido", {
            p_identificador: reclamo.pago_id || tokenWs,
            p_estado: "rechazado",
            p_datos: confirmacion.datosBd
        });
        return res.redirect(303, `/pagos/resultado/${encodeURIComponent(reclamo.buy_order)}`);
    } catch (error) {
        console.error("Error procesando retorno de Webpay:", error.message || error);
        return res.status(500).render("pagos-resultado.ejs", {
            title: "Error en el pago - Muni Sport",
            estadoResultado: "error",
            pago: null,
            actividad: null,
            correoEstado: null
        });
    }
});

router.get("/pagos/resultado/:buyOrder", requireResident, limitadorComprobante, async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");

    const buyOrder = typeof req.params.buyOrder === "string" ? req.params.buyOrder.trim() : "";
    if (!esBuyOrderValida(buyOrder)) {
        return res.status(400).render("pagos-resultado.ejs", {
            title: "Comprobante no válido - Muni Sport",
            estadoResultado: "invalido",
            pago: null,
            actividad: null,
            correoEstado: null
        });
    }

    const supabaseService = req.supabaseService;
    const userId = req.session?.residentSession?.userId;
    if (!supabaseService || !userId) {
        return res.status(503).render("pagos-resultado.ejs", {
            title: "Comprobante no disponible - Muni Sport",
            estadoResultado: "error",
            pago: null,
            actividad: null,
            correoEstado: null
        });
    }

    try {
        const { data: pago, error } = await supabaseService
            .from("pagos_inscripcion")
            .select("buy_order,monto,estado,authorization_code,payment_type_code,installments_number,card_last4,transaction_date,actividad_id,actividades(id,nombre,fecha,lugar,categoria)")
            .eq("buy_order", buyOrder)
            .eq("user_id", userId)
            .maybeSingle();
        if (error) throw error;
        if (!pago) {
            return res.status(404).render("pagos-resultado.ejs", {
                title: "Comprobante no encontrado - Muni Sport",
                estadoResultado: "invalido",
                pago: null,
                actividad: null,
                correoEstado: null
            });
        }

        const mapaEstado = {
            autorizado: "aprobado",
            rechazado: "rechazado",
            anulado_usuario: "anulado",
            expirado: "expirado",
            reembolsado: "reembolsado",
            requiere_reembolso_manual: "sin_cupos_tardio",
            iniciado: "en_proceso",
            pendiente: "en_proceso",
            confirmando: "en_proceso",
            reembolso_en_curso: "en_proceso"
        };
        const estadoResultado = mapaEstado[pago.estado] || "error";

        return res.render("pagos-resultado.ejs", {
            title: estadoResultado === "aprobado"
                ? "Pago aprobado - Muni Sport"
                : "Resultado del pago - Muni Sport",
            estadoResultado,
            pago,
            actividad: pago.actividades || null,
            correoEstado: ({
                enviado: "enviado",
                sin_configurar: "sin_configurar",
                error: "error"
            })[req.query.correo] || null,
            formatearMontoCLP,
            describirTipoPago
        });
    } catch (error) {
        console.error("Error cargando comprobante de pago:", error.message || error);
        return res.status(500).render("pagos-resultado.ejs", {
            title: "Error cargando comprobante - Muni Sport",
            estadoResultado: "error",
            pago: null,
            actividad: null,
            correoEstado: null
        });
    }
});

router.use("/admin", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
});

// Inicio de sesión exclusivo para cuentas autorizadas como organizadores.
router.get("/admin/login", (req, res) => res.render("admin/login.ejs", {
    title: "Acceso de organizadores - Muni Sport",
    csrfToken: csrfTokenPara(req),
    next: adminNext(req.query.next),
    expired: req.query.expired === "1",
    error: null
}));

router.post("/admin/login", limitadorAdminLogin, validarCsrf, async (req, res, next) => {
    const email = typeof req.body.email === "string" ? req.body.email.trim() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const destination = adminNext(req.body.next);

    if (!email || !password) {
        return res.status(400).render("admin/login.ejs", {
            title: "Acceso de organizadores - Muni Sport",
            csrfToken: csrfTokenPara(req),
            next: destination,
            expired: false,
            error: "Escribe tu correo y contraseña para continuar."
        });
    }

    try {
        const result = await iniciarSesionOrganizador(req, email, password);
        if (!result.session) {
            const status = result.configuracion === false ? 503 : (result.sinPermiso ? 403 : 401);
            const message = result.configuracion === false
                ? "Supabase no está configurado en este proyecto."
                : (result.setup
                    ? "No pudimos verificar tu permiso. Confirma que ejecutaste la migración de organizadores en Supabase."
                : (result.sinPermiso
                    ? result.error.message
                    : "No pudimos iniciar sesión. Revisa tus datos y que tu cuenta de organizador esté habilitada."));

            return res.status(status).render("admin/login.ejs", {
                title: "Acceso de organizadores - Muni Sport",
                csrfToken: csrfTokenPara(req),
                next: destination,
                expired: false,
                error: message
            });
        }

        const sesionVecinal = req.session?.residentSession || result.session;
        req.session.regenerate((sessionError) => {
            if (sessionError) return next(sessionError);

            if (sesionVecinal) {
                req.session.residentSession = sesionVecinal;
            }
            req.session.supabaseSession = result.session;
            req.session.organizerChecked = true;
            req.session.csrfToken = csrfTokenPara(req);
            req.session.save((saveError) => {
                if (saveError) return next(saveError);
                res.redirect(303, destination);
            });
        });
    } catch (error) {
        next(error);
    }
});

router.get("/admin/actividades", requireOrganizer, async (req, res, next) => {
    try {
        const { data, error } = await req.supabaseOrganizer
            .from("actividades")
            .select("id,nombre,descripcion,categoria,fecha,lugar,cupos_totales,cupos_ocupados,estado,imagen,requiere_pago,monto_cuota")
            .order("fecha", { ascending: true });

        if (error) throw error;

        res.render("admin/actividades.ejs", {
            title: "Gestión de actividades - Muni Sport",
            actividades: (data || []).map((item) => ({ ...item, imagen: normalizarRutaImagenWebp(item.imagen) })),
            dbError: null,
            csrfToken: csrfTokenPara(req),
            organizerEmail: res.locals.organizerEmail,
            notice: req.query.aviso === "guardada"
                ? "La actividad quedó guardada."
                : req.query.aviso === "eliminada"
                    ? "La actividad se eliminó de la cartelera."
                    : null
        });
    } catch (error) {
        console.error("Error cargando el panel de actividades:", error.message || error);
        res.status(503).render("admin/actividades.ejs", {
            title: "Gestión de actividades - Muni Sport",
            actividades: [],
            dbError: "No pudimos cargar las actividades. Revisa Supabase y vuelve a intentarlo.",
            csrfToken: csrfTokenPara(req),
            organizerEmail: res.locals.organizerEmail,
            notice: null
        });
    }
});

router.get("/admin/actividades/nueva", requireOrganizer, (req, res) => renderFormularioActividad(req, res, {}));

router.post("/admin/actividades", requireOrganizer, procesarSubidaImagen, validarCsrf, async (req, res, next) => {
    const { actividad, errores } = actividadDesdeFormulario(req.body);
    if (req.errorArchivoImagen) {
        errores.push(req.errorArchivoImagen);
    }
    if (!errores.length && req.file?.buffer) {
        try {
            actividad.imagen = await convertirYGuardarImagenWebp(req.file.buffer);
        } catch {
            errores.push("No pudimos procesar la imagen subida. Asegúrate de subir un archivo de imagen válido.");
        }
    }
    if (errores.length) {
        return renderFormularioActividad(req, res, {
            activity: valoresDeFormulario(req.body),
            errors: errores,
            status: 422
        });
    }

    try {
        const { error } = await req.supabaseOrganizer.from("actividades").insert(actividad);
        if (error) throw error;
        res.redirect(303, "/admin/actividades?aviso=guardada");
    } catch (error) {
        console.error("Error creando actividad:", error.message || error);
        return renderFormularioActividad(req, res, {
            activity: valoresDeFormulario(req.body),
            errors: ["No se pudo guardar la actividad. Revisa Supabase y vuelve a intentarlo."],
            status: 503
        });
    }
});

router.get("/admin/actividades/:id/editar", requireOrganizer, async (req, res, next) => {
    if (!idValido.test(req.params.id)) {
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    try {
        const { data, error } = await req.supabaseOrganizer
            .from("actividades")
            .select("id,nombre,descripcion,categoria,fecha,lugar,latitud,longitud,cupos_totales,cupos_ocupados,estado,imagen,requiere_pago,monto_cuota")
            .eq("id", req.params.id)
            .maybeSingle();
        if (error) throw error;
        if (!data) {
            return res.status(404).render("error.ejs", {
                title: "Actividad no encontrada - Muni Sport",
                status: 404,
                message: "La actividad que buscas no existe o ya no está disponible."
            });
        }
        return renderFormularioActividad(req, res, { activity: data, editing: true });
    } catch (error) {
        next(error);
    }
});

router.post("/admin/actividades/:id/editar", requireOrganizer, procesarSubidaImagen, validarCsrf, async (req, res, next) => {
    if (!idValido.test(req.params.id)) {
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    const { actividad, errores } = actividadDesdeFormulario(req.body);
    if (req.errorArchivoImagen) {
        errores.push(req.errorArchivoImagen);
    }
    if (!errores.length && req.file?.buffer) {
        try {
            actividad.imagen = await convertirYGuardarImagenWebp(req.file.buffer);
        } catch {
            errores.push("No pudimos procesar la imagen subida. Asegúrate de subir un archivo de imagen válido.");
        }
    }
    if (errores.length) {
        return renderFormularioActividad(req, res, {
            activity: { ...valoresDeFormulario(req.body), id: req.params.id },
            editing: true,
            errors: errores,
            status: 422
        });
    }

    try {
        const { data, error } = await req.supabaseOrganizer
            .from("actividades")
            .update(actividad)
            .eq("id", req.params.id)
            .select("id")
            .maybeSingle();
        if (error) throw error;
        if (!data) {
            return res.status(404).render("error.ejs", {
                title: "Actividad no encontrada - Muni Sport",
                status: 404,
                message: "La actividad que buscas no existe o ya no está disponible."
            });
        }
        res.redirect(303, "/admin/actividades?aviso=guardada");
    } catch (error) {
        console.error("Error editando actividad:", error.message || error);
        return renderFormularioActividad(req, res, {
            activity: { ...valoresDeFormulario(req.body), id: req.params.id },
            editing: true,
            errors: [error.code === "23514"
                ? "La capacidad total no puede ser menor que la cantidad de inscripciones confirmadas."
                : "No se pudo actualizar la actividad. Revisa Supabase y vuelve a intentarlo."],
            status: error.code === "23514" ? 422 : 503
        });
    }
});

router.get("/admin/actividades/:id/eliminar", requireOrganizer, async (req, res, next) => {
    if (!idValido.test(req.params.id)) {
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    try {
        const { data, error } = await req.supabaseOrganizer
            .from("actividades")
            .select("id,nombre,fecha,lugar")
            .eq("id", req.params.id)
            .maybeSingle();
        if (error) throw error;
        if (!data) {
            return res.status(404).render("error.ejs", {
                title: "Actividad no encontrada - Muni Sport",
                status: 404,
                message: "La actividad que buscas no existe o ya no está disponible."
            });
        }

        return res.render("admin/actividad-eliminar.ejs", {
            title: "Eliminar actividad - Muni Sport",
            activity: data,
            csrfToken: csrfTokenPara(req)
        });
    } catch (error) {
        next(error);
    }
});

router.post("/admin/actividades/:id/eliminar", requireOrganizer, validarCsrf, async (req, res, next) => {
    if (!idValido.test(req.params.id)) {
        return res.status(404).render("error.ejs", {
            title: "Actividad no encontrada - Muni Sport",
            status: 404,
            message: "La actividad que buscas no existe o ya no está disponible."
        });
    }

    try {
        const { data, error } = await req.supabaseOrganizer
            .from("actividades")
            .delete()
            .eq("id", req.params.id)
            .select("id")
            .maybeSingle();
        if (error) throw error;
        if (!data) {
            return res.status(404).render("error.ejs", {
                title: "Actividad no encontrada - Muni Sport",
                status: 404,
                message: "La actividad que buscas no existe o ya no está disponible."
            });
        }
        res.redirect(303, "/admin/actividades?aviso=eliminada");
    } catch (error) {
        console.error("Error eliminando actividad:", error.message || error);
        const tienePagosAsociados = error?.code === "23503";
        return res.status(tienePagosAsociados ? 409 : 503).render("error.ejs", {
            title: "No se pudo eliminar - Muni Sport",
            status: tienePagosAsociados ? 409 : 503,
            message: tienePagosAsociados
                ? "Esta actividad tiene pagos Webpay registrados y no puede eliminarse para preservar el historial financiero. Puedes cambiar su estado a pausada o cancelada."
                : "No pudimos eliminar esta actividad. Revisa Supabase y vuelve a intentarlo."
        });
    }
});

router.post("/admin/logout", requireOrganizer, validarCsrf, async (req, res, next) => {
    try {
        await req.supabaseOrganizer.auth.signOut({ scope: "local" });
    } catch (error) {
        console.error("No se pudo cerrar la sesión de Supabase:", error.message || error);
    }

    delete req.session.supabaseSession;
    delete req.session.residentSession;
    return req.session.destroy((error) => {
        if (error) return next(error);
        res.clearCookie("munisport.sid", {
            httpOnly: true,
            sameSite: "lax",
            secure: process.env.NODE_ENV === "production"
        });
        res.redirect(303, "/");
    });
});

export default router;
