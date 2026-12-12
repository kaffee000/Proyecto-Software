import { randomBytes } from "crypto";
// transbank-sdk es un módulo CommonJS: se importa por defecto y luego se desestructura.
import transbank from "transbank-sdk";

const {
    Environment,
    IntegrationApiKeys,
    IntegrationCommerceCodes,
    Options,
    WebpayPlus
} = transbank;

export const MINUTOS_RESERVA_PAGO = 10;
export const HORAS_LIMITE_REEMBOLSO = 48;
export const MONTO_MINIMO_WEBPAY = 50;
export const MONTO_MAXIMO_WEBPAY = 10_000_000;

const HOSTS_WEBPAY_PERMITIDOS = Object.freeze({
    production: new Set(["webpay3g.transbank.cl"]),
    integration: new Set(["webpay3gint.transbank.cl"])
});

const TIPOS_PAGO = {
    VD: "Tarjeta de Débito",
    VN: "Tarjeta de Crédito (sin cuotas)",
    VC: "Tarjeta de Crédito (cuotas normales)",
    SI: "Crédito (3 cuotas sin interés)",
    S2: "Crédito (2 cuotas sin interés)",
    NC: "Crédito (cuotas sin interés)",
    VP: "Tarjeta Prepago"
};

function enteroEstricto(valor) {
    if (valor === null || valor === undefined || valor === "" || typeof valor === "boolean") {
        return null;
    }
    if (typeof valor === "string" && !/^-?\d+$/.test(valor.trim())) {
        return null;
    }
    const numero = Number(valor);
    return Number.isSafeInteger(numero) ? numero : null;
}

export function formatearMontoCLP(monto) {
    const numero = Number(monto);
    if (!Number.isFinite(numero) || numero <= 0) return "$0";
    return new Intl.NumberFormat("es-CL", {
        style: "currency",
        currency: "CLP",
        maximumFractionDigits: 0
    }).format(Math.round(numero));
}

export function describirTipoPago(codigo) {
    return TIPOS_PAGO[codigo] || "Webpay Plus";
}

export function puedeSolicitarReembolso(fechaActividad, ahora = Date.now()) {
    if (!fechaActividad) return false;
    const fecha = fechaActividad instanceof Date ? fechaActividad : new Date(fechaActividad);
    if (Number.isNaN(fecha.getTime())) return false;
    const instanteActual = ahora instanceof Date ? ahora.getTime() : Number(ahora);
    if (!Number.isFinite(instanteActual)) return false;
    return (fecha.getTime() - instanteActual) >= HORAS_LIMITE_REEMBOLSO * 60 * 60 * 1000;
}

export function esTokenWebpayValido(token) {
    return typeof token === "string"
        && token.length >= 8
        && token.length <= 128
        && /^[A-Za-z0-9_-]+$/.test(token);
}

export function esBuyOrderValida(buyOrder) {
    return typeof buyOrder === "string"
        && buyOrder.length >= 1
        && buyOrder.length <= 26
        && /^[A-Za-z0-9_-]+$/.test(buyOrder);
}

export function esUrlWebpayValida(urlString, modo = "integration") {
    if (typeof urlString !== "string" || !urlString.trim() || urlString.length > 512) {
        return false;
    }
    try {
        const url = new URL(urlString);
        const hostsPermitidos = HOSTS_WEBPAY_PERMITIDOS[modo];
        if (!hostsPermitidos) return false;
        return url.protocol === "https:"
            && !url.username
            && !url.password
            && hostsPermitidos.has(url.hostname.toLowerCase());
    } catch {
        return false;
    }
}

export function generarBuyOrder() {
    const marca = Date.now().toString(36).toUpperCase();
    const sufijo = randomBytes(6).toString("hex").toUpperCase();
    return `MS-${marca}-${sufijo}`.slice(0, 26);
}

export function generarSessionId(userId) {
    const limpio = typeof userId === "string"
        ? userId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 61)
        : "";
    return limpio || `ses-${randomBytes(8).toString("hex")}`;
}

export function obtenerConfiguracionWebpay(env = process.env) {
    const esProduccionApp = typeof env.NODE_ENV === "string"
        && env.NODE_ENV.trim().toLowerCase() === "production";
    const tbkEnvCrudo = typeof env.TBK_ENV === "string" ? env.TBK_ENV.trim().toLowerCase() : "";
    const commerceCode = typeof env.TBK_COMMERCE_CODE === "string" ? env.TBK_COMMERCE_CODE.trim() : "";
    const apiKey = typeof env.TBK_API_KEY === "string" ? env.TBK_API_KEY.trim() : "";

    // En producción fallamos cerrado: jamás usar sandbox ni credenciales públicas de integración.
    if (esProduccionApp && tbkEnvCrudo !== "production") {
        return {
            configurado: false,
            modo: "production",
            error: "En producción debes configurar TBK_ENV=production con credenciales reales de Transbank."
        };
    }

    if (tbkEnvCrudo && tbkEnvCrudo !== "production" && tbkEnvCrudo !== "integration") {
        return {
            configurado: false,
            modo: tbkEnvCrudo,
            error: "Valor inválido para TBK_ENV. Usa 'integration' o 'production'."
        };
    }

    const modo = tbkEnvCrudo === "production" ? "production" : "integration";

    if (modo === "production") {
        if (!commerceCode || !apiKey) {
            return { configurado: false, modo, error: "Faltan TBK_COMMERCE_CODE y TBK_API_KEY para producción." };
        }
        if (commerceCode === IntegrationCommerceCodes.WEBPAY_PLUS || apiKey === IntegrationApiKeys.WEBPAY) {
            return {
                configurado: false,
                modo,
                error: "No se permiten credenciales de integración de Transbank en modo producción."
            };
        }
        return {
            configurado: true,
            modo,
            commerceCode,
            apiKey,
            environment: Environment.Production
        };
    }

    return {
        configurado: true,
        modo,
        commerceCode: commerceCode || IntegrationCommerceCodes.WEBPAY_PLUS,
        apiKey: apiKey || IntegrationApiKeys.WEBPAY,
        environment: Environment.Integration
    };
}

export function crearClienteWebpay(env = process.env) {
    const config = obtenerConfiguracionWebpay(env);
    if (!config.configurado) {
        throw new Error(config.error || "Webpay Plus no está configurado.");
    }
    return new WebpayPlus.Transaction(
        new Options(config.commerceCode, config.apiKey, config.environment)
    );
}

export function normalizarDatosTransaccion(respuesta = {}) {
    return {
        authorization_code: respuesta.authorization_code ? String(respuesta.authorization_code) : null,
        payment_type_code: respuesta.payment_type_code ? String(respuesta.payment_type_code) : null,
        installments_number: enteroEstricto(respuesta.installments_number),
        card_last4: respuesta.card_detail?.card_number ? String(respuesta.card_detail.card_number) : null,
        response_code: enteroEstricto(respuesta.response_code),
        vci: respuesta.vci ? String(respuesta.vci) : null,
        transaction_date: respuesta.transaction_date ? String(respuesta.transaction_date) : null
    };
}

export function evaluarRespuestaAutorizada(
    respuesta = {},
    { montoEsperado = null, buyOrderEsperado = null, sessionIdEsperado = null } = {}
) {
    const responseCode = enteroEstricto(respuesta?.response_code);
    const amountRecibido = enteroEstricto(respuesta?.amount);
    const aprobadoPorTransbank = respuesta?.status === "AUTHORIZED" && responseCode === 0;
    const montoCoincide = montoEsperado === null
        || (amountRecibido !== null && amountRecibido === enteroEstricto(montoEsperado));
    const ordenCoincide = buyOrderEsperado === null
        || String(respuesta?.buy_order || "") === String(buyOrderEsperado);
    const sesionCoincide = sessionIdEsperado === null
        || String(respuesta?.session_id || "") === String(sessionIdEsperado);

    return {
        autorizado: aprobadoPorTransbank && montoCoincide && ordenCoincide && sesionCoincide,
        aprobadoPorTransbank,
        montoCoincide,
        ordenCoincide,
        sesionCoincide,
        datosBd: normalizarDatosTransaccion(respuesta)
    };
}

export async function crearTransaccionWebpay({
    buyOrder,
    sessionId,
    amount,
    returnUrl,
    cliente = null,
    env = process.env
}) {
    const montoEntero = enteroEstricto(amount);
    if (montoEntero === null || montoEntero < MONTO_MINIMO_WEBPAY || montoEntero > MONTO_MAXIMO_WEBPAY) {
        throw new Error("El monto de la transacción Webpay no es válido.");
    }
    if (!esBuyOrderValida(buyOrder)) {
        throw new Error("La orden de compra para Webpay no es válida.");
    }
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 61) {
        throw new Error("El identificador de sesión para Webpay no es válido.");
    }
    let urlRetorno;
    try {
        urlRetorno = new URL(returnUrl);
    } catch {
        throw new Error("La URL de retorno para Webpay no es válida.");
    }
    const esProd = typeof env.NODE_ENV === "string" && env.NODE_ENV.trim().toLowerCase() === "production";
    const protocoloPermitido = esProd
        ? urlRetorno.protocol === "https:"
        : ["http:", "https:"].includes(urlRetorno.protocol);
    if (!protocoloPermitido || urlRetorno.username || urlRetorno.password || String(returnUrl).length > 256) {
        throw new Error("La URL de retorno para Webpay no es segura.");
    }

    const config = obtenerConfiguracionWebpay(env);
    const modoEsperado = config.modo === "production" ? "production" : "integration";
    const tx = cliente || crearClienteWebpay(env);
    const respuesta = await tx.create(buyOrder, sessionId, montoEntero, returnUrl);
    if (!esTokenWebpayValido(respuesta?.token) || !esUrlWebpayValida(respuesta?.url, modoEsperado)) {
        throw new Error("Transbank no devolvió un token o URL de pago válidos.");
    }
    return { token: respuesta.token, url: respuesta.url };
}

export async function confirmarTransaccionWebpay(
    tokenWs,
    { montoEsperado = null, buyOrderEsperado = null, sessionIdEsperado = null, cliente = null } = {}
) {
    if (!esTokenWebpayValido(tokenWs)) {
        throw new Error("El token de Webpay no es válido.");
    }
    const tx = cliente || crearClienteWebpay();
    const respuesta = await tx.commit(tokenWs);
    const evaluacion = evaluarRespuestaAutorizada(respuesta, {
        montoEsperado,
        buyOrderEsperado,
        sessionIdEsperado
    });

    return {
        ...evaluacion,
        respuesta
    };
}

export async function consultarEstadoWebpay(tokenWs, { cliente = null } = {}) {
    if (!esTokenWebpayValido(tokenWs)) {
        throw new Error("El token de Webpay no es válido.");
    }
    const tx = cliente || crearClienteWebpay();
    return tx.status(tokenWs);
}

export async function reembolsarTransaccionWebpay(tokenWs, amount, { cliente = null } = {}) {
    const montoEntero = enteroEstricto(amount);
    if (!esTokenWebpayValido(tokenWs) || montoEntero === null || montoEntero <= 0 || montoEntero > MONTO_MAXIMO_WEBPAY) {
        throw new Error("Datos inválidos para solicitar reembolso en Webpay.");
    }
    const tx = cliente || crearClienteWebpay();
    const respuesta = await tx.refund(tokenWs, montoEntero);
    const tipo = respuesta?.type ? String(respuesta.type) : "";
    const codigo = respuesta?.authorization_code ? String(respuesta.authorization_code) : "";
    const responseCode = enteroEstricto(respuesta?.response_code);
    const reembolsado = tipo === "REVERSED"
        || (tipo === "NULLIFIED" && responseCode === 0);

    return {
        reembolsado,
        tipo,
        codigo,
        respuesta
    };
}
