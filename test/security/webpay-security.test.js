import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import router from "../../src/routes/index.js";
import {
    HORAS_LIMITE_REEMBOLSO,
    MONTO_MAXIMO_WEBPAY,
    confirmarTransaccionWebpay,
    crearTransaccionWebpay,
    esTokenWebpayValido,
    esUrlWebpayValida,
    generarBuyOrder,
    normalizarDatosTransaccion,
    obtenerConfiguracionWebpay,
    puedeSolicitarReembolso,
    reembolsarTransaccionWebpay
} from "../../src/services/webpay.js";
import { procesarPagosExpirados } from "../../src/services/notificaciones.js";

function obtenerRuta(path, method) {
    const layer = router.stack.find(
        (item) => item.route?.path === path && (item.route.methods[method] || item.route.methods._all)
    );
    assert.ok(layer, `Ruta ${method.toUpperCase()} ${path} no encontrada`);
    return layer.route;
}

function obtenerHandler(path, method) {
    return obtenerRuta(path, method).stack.at(-1).handle;
}

function obtenerMiddlewares(path, method) {
    return obtenerRuta(path, method).stack.map((s) => s.handle.name || "(anonymous)");
}

function crearRespuesta() {
    const resultado = { headers: {}, status: 200 };
    return {
        resultado,
        res: {
            set(nombre, valor) {
                resultado.headers[nombre.toLowerCase()] = valor;
                return this;
            },
            status(codigo) {
                resultado.status = codigo;
                return this;
            },
            render(vista, datos) {
                resultado.vista = vista;
                resultado.datos = datos;
                return this;
            },
            redirect(codigo, destino) {
                resultado.status = codigo;
                resultado.destino = destino;
                return this;
            }
        }
    };
}

// ============================================================================
// 1. POLÍTICA DE REEMBOLSO (48 HORAS ANTES DEL EVENTO) Y CONCURRENCIA
// ============================================================================

test("puedeSolicitarReembolso permite reembolso con >= 48h de anticipación y lo bloquea con < 48h o evento pasado", () => {
    assert.equal(HORAS_LIMITE_REEMBOLSO, 48);
    const ahora = new Date("2026-12-10T18:00:00.000Z").getTime();

    assert.equal(puedeSolicitarReembolso(new Date(ahora + 48 * 60 * 60 * 1000), ahora), true);
    assert.equal(puedeSolicitarReembolso(new Date(ahora + 72 * 60 * 60 * 1000), ahora), true);
    assert.equal(puedeSolicitarReembolso(new Date(ahora + 48 * 60 * 60 * 1000 - 1000), ahora), false);
    assert.equal(puedeSolicitarReembolso(new Date(ahora + 12 * 60 * 60 * 1000), ahora), false);
    assert.equal(puedeSolicitarReembolso(new Date(ahora - 60 * 60 * 1000), ahora), false);
    assert.equal(puedeSolicitarReembolso("fecha-invalida", ahora), false);
    assert.equal(puedeSolicitarReembolso(null, ahora), false);
});

test("POST /inscripciones/:id/cancelar bloquea reembolso si faltan menos de 48 horas para el evento", async () => {
    const actividadId = "00000000-0000-4000-8000-000000000001";
    let refundLlamado = false;
    const req = {
        params: { id: actividadId },
        session: { residentSession: { userId: "11111111-1111-4111-8111-111111111111" } },
        app: {
            locals: {
                webpayService: {
                    async reembolsarTransaccionWebpay() {
                        refundLlamado = true;
                        return { reembolsado: true };
                    }
                }
            }
        },
        supabaseResident: {
            from() {
                return {
                    select() { return this; },
                    eq() { return this; },
                    async maybeSingle() { return { data: { pago_id: "pago-48h" }, error: null }; }
                };
            }
        },
        supabaseService: {
            async rpc(nombre) {
                assert.equal(nombre, "reclamar_reembolso_inscripcion");
                return { data: { status: "fuera_de_plazo_reembolso" }, error: null };
            }
        }
    };
    const { res, resultado } = crearRespuesta();
    await obtenerHandler("/inscripciones/:id/cancelar", "post")(req, res);

    assert.equal(refundLlamado, false);
    assert.equal(resultado.status, 303);
    assert.equal(resultado.destino, `/inscripciones/${actividadId}?estado=reembolso_fuera_de_plazo`);
});

test("POST /inscripciones/:id/cancelar impide doble reembolso concurrente mediante reclamo atómico y revierte si Transbank falla", async () => {
    const actividadId = "00000000-0000-4000-8000-000000000001";
    let refundLlamadas = 0;
    let reclamado = false;

    const crearReq = () => ({
        params: { id: actividadId },
        session: { residentSession: { userId: "11111111-1111-4111-8111-111111111111" } },
        app: {
            locals: {
                webpayService: {
                    async reembolsarTransaccionWebpay() {
                        refundLlamadas += 1;
                        await new Promise((r) => setTimeout(r, 20));
                        return { reembolsado: true, tipo: "REVERSED", codigo: "" };
                    }
                }
            }
        },
        supabaseResident: {
            from() {
                return {
                    select() { return this; },
                    eq() { return this; },
                    async maybeSingle() { return { data: { pago_id: "pago-concurrente" }, error: null }; }
                };
            }
        },
        supabaseService: {
            async rpc(nombre) {
                if (nombre === "reclamar_reembolso_inscripcion") {
                    if (reclamado) return { data: { status: "reembolso_en_curso" }, error: null };
                    reclamado = true;
                    return {
                        data: { status: "reclamado", pago_id: "pago-concurrente", token_ws: "tok_concurrente_01", monto: 5000 },
                        error: null
                    };
                }
                if (nombre === "cancelar_inscripcion_con_reembolso") {
                    return { data: { status: "cancelada_reembolsada" }, error: null };
                }
                throw new Error("RPC inesperada: " + nombre);
            }
        }
    });

    const r1 = crearRespuesta();
    const r2 = crearRespuesta();
    const handler = obtenerHandler("/inscripciones/:id/cancelar", "post");
    await Promise.all([handler(crearReq(), r1.res), handler(crearReq(), r2.res)]);

    assert.equal(refundLlamadas, 1, "Solo una petición concurrente puede invocar refund()");
    const destinos = [r1.resultado.destino, r2.resultado.destino].sort();
    assert.deepEqual(destinos, [
        `/inscripciones/${actividadId}?estado=cancelada_reembolsada`,
        `/inscripciones/${actividadId}?estado=reembolso_en_curso`
    ]);

    // Si Transbank rechaza, revierte el reclamo para no dejar el pago bloqueado
    let revertido = false;
    const reqFallo = {
        params: { id: actividadId },
        session: { residentSession: { userId: "11111111-1111-4111-8111-111111111111" } },
        app: {
            locals: {
                webpayService: {
                    async reembolsarTransaccionWebpay() {
                        return { reembolsado: false };
                    }
                }
            }
        },
        supabaseResident: {
            from() {
                return {
                    select() { return this; },
                    eq() { return this; },
                    async maybeSingle() { return { data: { pago_id: "pago-fallo" }, error: null }; }
                };
            }
        },
        supabaseService: {
            async rpc(nombre) {
                if (nombre === "reclamar_reembolso_inscripcion") {
                    return { data: { status: "reclamado", pago_id: "pago-fallo", token_ws: "tok_fallo_001", monto: 5000 }, error: null };
                }
                if (nombre === "revertir_reclamo_reembolso") {
                    revertido = true;
                    return { data: null, error: null };
                }
                throw new Error("RPC inesperada: " + nombre);
            }
        }
    };
    const rFallo = crearRespuesta();
    await handler(reqFallo, rFallo.res);
    assert.equal(revertido, true);
    assert.equal(rFallo.resultado.destino, `/inscripciones/${actividadId}?estado=error_reembolso`);
});

test("POST /asistencia/:token con respuesta 'no' no emite reembolso si faltan menos de 48 horas, pero libera el cupo", async () => {
    const token = "C".repeat(43);
    let refundLlamado = false;
    let asistenciaRpcLlamada = false;
    const req = {
        params: { token },
        body: { respuesta: "no" },
        app: {
            locals: {
                webpayService: {
                    async reembolsarTransaccionWebpay() {
                        refundLlamado = true;
                        return { reembolsado: true };
                    }
                }
            }
        },
        supabaseService: {
            from() {
                return {
                    select() { return this; },
                    eq() { return this; },
                    async maybeSingle() {
                        return {
                            data: {
                                actividad_id: "00000000-0000-4000-8000-000000000001",
                                user_id: "11111111-1111-4111-8111-111111111111",
                                pago_id: "pago-asist-1",
                                asistencia_estado: "pendiente",
                                asistencia_token_expira_at: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString()
                            },
                            error: null
                        };
                    }
                };
            },
            async rpc(nombre) {
                if (nombre === "reclamar_reembolso_inscripcion") {
                    return { data: { status: "fuera_de_plazo_reembolso" }, error: null };
                }
                if (nombre === "responder_confirmacion_asistencia") {
                    asistenciaRpcLlamada = true;
                    return { data: { status: "cupo_liberado" }, error: null };
                }
                throw new Error("RPC inesperada: " + nombre);
            }
        }
    };
    const { res, resultado } = crearRespuesta();
    await obtenerHandler("/asistencia/:token", "post")(req, res);

    assert.equal(refundLlamado, false);
    assert.equal(asistenciaRpcLlamada, true);
    assert.equal(resultado.status, 303);
    assert.equal(resultado.destino, `/asistencia/${token}?resultado=liberado`);
});

// ============================================================================
// 2. PROTECCIÓN DEL RETORNO WEBPAY (/pagos/webpay/retorno)
// ============================================================================

test("/pagos/webpay/retorno rechaza timeout falso sin TBK_ID_SESION y no expira pagos activos antes de expira_at", async () => {
    let liberarLlamado = false;
    const reqSinSesion = {
        query: { TBK_ORDEN_COMPRA: "MS-VICTIMA-01" },
        body: {},
        app: { locals: {} },
        supabaseService: {
            async rpc() {
                liberarLlamado = true;
                return { data: null, error: null };
            }
        }
    };
    const r1 = crearRespuesta();
    await obtenerHandler("/pagos/webpay/retorno", "get")(reqSinSesion, r1.res);
    assert.equal(liberarLlamado, false);
    assert.equal(r1.resultado.status, 400);
    assert.equal(r1.resultado.headers["referrer-policy"], "no-referrer");

    // Incluso con TBK_ID_SESION, si no venció en servidor y Transbank sigue INITIALIZED, NO expira
    const reqActivo = {
        query: { TBK_ORDEN_COMPRA: "MS-VICTIMA-01", TBK_ID_SESION: "ses-victima" },
        body: {},
        app: {
            locals: {
                webpayService: {
                    async consultarEstadoWebpay() {
                        return { status: "INITIALIZED" };
                    }
                }
            }
        },
        supabaseService: {
            from() {
                return {
                    select() { return this; },
                    eq() { return this; },
                    async maybeSingle() {
                        return {
                            data: {
                                id: "p-activo",
                                token_ws: "tok_activo_12345",
                                buy_order: "MS-VICTIMA-01",
                                session_id: "ses-victima",
                                estado: "pendiente",
                                expira_at: new Date(Date.now() + 8 * 60 * 1000).toISOString()
                            },
                            error: null
                        };
                    }
                };
            },
            async rpc() {
                liberarLlamado = true;
                return { data: null, error: null };
            }
        }
    };
    const r2 = crearRespuesta();
    await obtenerHandler("/pagos/webpay/retorno", "get")(reqActivo, r2.res);
    assert.equal(liberarLlamado, false, "No debe expirar un pago aún vigente e INITIALIZED");
});

test("/pagos/webpay/retorno maneja Escenario 4 (token_ws + TBK_TOKEN simultáneos) sin invocar commit()", async () => {
    let commitLlamado = false;
    let liberado = null;
    const req = {
        body: { token_ws: "tok_escenario4_01", TBK_TOKEN: "tok_escenario4_01", TBK_ORDEN_COMPRA: "MS-ESC4" },
        query: {},
        app: {
            locals: {
                webpayService: {
                    async consultarEstadoWebpay() { return { status: "FAILED" }; },
                    async confirmarTransaccionWebpay() {
                        commitLlamado = true;
                        return { autorizado: false };
                    }
                }
            }
        },
        supabaseService: {
            from() {
                return {
                    select() { return this; },
                    eq() { return this; },
                    async maybeSingle() {
                        return { data: { id: "p-esc4", buy_order: "MS-ESC4", session_id: "s1", estado: "pendiente" }, error: null };
                    }
                };
            },
            async rpc(nombre, params) {
                assert.equal(nombre, "liberar_pago_fallido");
                liberado = params;
                return { data: { status: "liberado" }, error: null };
            }
        }
    };
    const { res, resultado } = crearRespuesta();
    await obtenerHandler("/pagos/webpay/retorno", "post")(req, res);

    assert.equal(commitLlamado, false, "Nunca debe llamar commit() en Escenario 4");
    assert.equal(liberado.p_identificador, "p-esc4");
    assert.equal(liberado.p_estado, "anulado_usuario");
    assert.equal(resultado.destino, "/pagos/resultado/MS-ESC4");
});

test("/pagos/webpay/retorno reembolsa automáticamente si confirmar_pago_inscripcion devuelve sin_cupos_tardio", async () => {
    let reembolsoSolicitado = null;
    let registroReembolso = null;
    const req = {
        query: { token_ws: "tok_tardio_auto_01" },
        body: {},
        session: {},
        app: {
            locals: {
                webpayService: {
                    async confirmarTransaccionWebpay() {
                        return { autorizado: true, datosBd: { authorization_code: "7777", response_code: 0 } };
                    },
                    async reembolsarTransaccionWebpay(tok, monto) {
                        reembolsoSolicitado = { tok, monto };
                        return { reembolsado: true, tipo: "REVERSED", codigo: "REV1" };
                    }
                }
            }
        },
        supabaseService: {
            async rpc(nombre, params) {
                if (nombre === "reclamar_confirmacion_pago") {
                    return {
                        data: { status: "reclamado", pago_id: "p-tardio", actividad_id: "a1", user_id: "u1", buy_order: "MS-TARDIO-1", session_id: "s1", monto: 7000 },
                        error: null
                    };
                }
                if (nombre === "confirmar_pago_inscripcion") {
                    return { data: { status: "sin_cupos_tardio", pago_id: "p-tardio" }, error: null };
                }
                if (nombre === "registrar_reembolso_pago") {
                    registroReembolso = params;
                    return { data: { status: "reembolsado" }, error: null };
                }
                throw new Error("RPC inesperada: " + nombre);
            }
        }
    };
    const { res, resultado } = crearRespuesta();
    await obtenerHandler("/pagos/webpay/retorno", "get")(req, res);

    assert.deepEqual(reembolsoSolicitado, { tok: "tok_tardio_auto_01", monto: 7000 });
    assert.equal(registroReembolso.p_pago_id, "p-tardio");
    assert.equal(registroReembolso.p_reembolso_tipo, "REVERSED");
    assert.equal(resultado.destino, "/pagos/resultado/MS-TARDIO-1");
});

// ============================================================================
// 3. COMPROBANTES (/pagos/resultado/:buyOrder): ANTI-IDOR Y ANTI-SPOOFING
// ============================================================================

test("GET /pagos/resultado/:buyOrder exige requireResident, filtra por user_id e ignora spoofing en query string", async () => {
    const mws = obtenerMiddlewares("/pagos/resultado/:buyOrder", "get");
    assert.ok(mws.includes("requireResident"), "Debe exigir autenticación vecinal");

    const filtros = [];
    const req = {
        params: { buyOrder: "MS-ANULADO-01" },
        query: { resultado: "sin_cupos_tardio" },
        session: { residentSession: { userId: "user-dueno-1" } },
        supabaseService: {
            from() {
                return {
                    select() { return this; },
                    eq(col, val) {
                        filtros.push([col, val]);
                        return this;
                    },
                    async maybeSingle() {
                        return {
                            data: {
                                buy_order: "MS-ANULADO-01",
                                monto: 10000,
                                estado: "anulado_usuario",
                                actividades: { id: "a1", nombre: "Taller", lugar: "Talca" }
                            },
                            error: null
                        };
                    }
                };
            }
        }
    };
    const { res, resultado } = crearRespuesta();
    await obtenerHandler("/pagos/resultado/:buyOrder", "get")(req, res);

    assert.deepEqual(filtros, [["buy_order", "MS-ANULADO-01"], ["user_id", "user-dueno-1"]]);
    assert.equal(resultado.datos.estadoResultado, "anulado", "Debe reflejar el estado real de BD y nunca el query string");
    assert.equal(resultado.headers["cache-control"], "no-store");
    assert.equal(resultado.headers["referrer-policy"], "no-referrer");
});

// ============================================================================
// 4. SERVICIO WEBPAY: FAIL-CLOSED PROD, COERCIÓN ESTRICTA, ALLOWLIST URL, ENTROPÍA
// ============================================================================

test("obtenerConfiguracionWebpay falla cerrado en NODE_ENV=production si falta TBK_ENV=production o usa claves de integración", () => {
    assert.equal(obtenerConfiguracionWebpay({ NODE_ENV: "production" }).configurado, false);
    assert.equal(obtenerConfiguracionWebpay({ NODE_ENV: "production", TBK_ENV: "integration" }).configurado, false);
    assert.equal(obtenerConfiguracionWebpay({ NODE_ENV: "production", TBK_ENV: "prod" }).configurado, false);
    assert.equal(obtenerConfiguracionWebpay({ TBK_ENV: "staging" }).configurado, false);
    assert.equal(
        obtenerConfiguracionWebpay({
            NODE_ENV: "production",
            TBK_ENV: "production",
            TBK_COMMERCE_CODE: "597055555532",
            TBK_API_KEY: "clave-real"
        }).configurado,
        false,
        "Debe rechazar el commerce code de integración en producción"
    );
    assert.equal(
        obtenerConfiguracionWebpay({
            NODE_ENV: "production",
            TBK_ENV: "production",
            TBK_COMMERCE_CODE: "597000000001",
            TBK_API_KEY: "api-key-real-prod"
        }).configurado,
        true
    );
});

test("confirmarTransaccionWebpay y reembolsarTransaccionWebpay rechazan coerción Number(null)===0 y validan session_id", async () => {
    const nullCode = await confirmarTransaccionWebpay("tok_valid_0001", {
        montoEsperado: 5000,
        buyOrderEsperado: "MS-1",
        sessionIdEsperado: "ses-1",
        cliente: {
            async commit() {
                return { status: "AUTHORIZED", response_code: null, amount: 5000, buy_order: "MS-1", session_id: "ses-1" };
            }
        }
    });
    assert.equal(nullCode.autorizado, false);
    assert.equal(normalizarDatosTransaccion({ response_code: null, installments_number: "" }).response_code, null);
    assert.equal(normalizarDatosTransaccion({ response_code: null, installments_number: "" }).installments_number, null);

    const sesionDistinta = await confirmarTransaccionWebpay("tok_valid_0002", {
        montoEsperado: 5000,
        buyOrderEsperado: "MS-1",
        sessionIdEsperado: "ses-1",
        cliente: {
            async commit() {
                return { status: "AUTHORIZED", response_code: 0, amount: 5000, buy_order: "MS-1", session_id: "ses-OTRA" };
            }
        }
    });
    assert.equal(sesionDistinta.autorizado, false);
    assert.equal(sesionDistinta.sesionCoincide, false);

    const refundNull = await reembolsarTransaccionWebpay("tok_valid_0003", 5000, {
        cliente: { async refund() { return { type: "NULLIFIED", response_code: null }; } }
    });
    assert.equal(refundNull.reembolsado, false);
});

test("crearTransaccionWebpay valida lista blanca de URLs Transbank, monto máximo y enteros estrictos", async () => {
    assert.equal(esUrlWebpayValida("https://webpay3gint.transbank.cl/webpayserver/initTransaction", "integration"), true);
    assert.equal(esUrlWebpayValida("https://webpay3g.transbank.cl/webpayserver/initTransaction", "production"), true);
    assert.equal(esUrlWebpayValida("https://webpay3gint.transbank.cl/init", "production"), false);
    assert.equal(esUrlWebpayValida("https://evil.example/webpay", "integration"), false);
    assert.equal(esUrlWebpayValida("javascript:alert(1)", "integration"), false);
    assert.equal(esTokenWebpayValido("ab"), false);

    await assert.rejects(
        () => crearTransaccionWebpay({
            buyOrder: "MS-1",
            sessionId: "ses-1",
            amount: MONTO_MAXIMO_WEBPAY + 1,
            returnUrl: "http://localhost:3000/pagos/webpay/retorno",
            cliente: { async create() { return { token: "tok_12345678", url: "https://webpay3gint.transbank.cl/init" }; } }
        }),
        /monto/i
    );

    await assert.rejects(
        () => crearTransaccionWebpay({
            buyOrder: "MS-1",
            sessionId: "ses-1",
            amount: 5000.75,
            returnUrl: "http://localhost:3000/pagos/webpay/retorno",
            cliente: { async create() { return { token: "tok_12345678", url: "https://webpay3gint.transbank.cl/init" }; } }
        }),
        /monto/i
    );

    await assert.rejects(
        () => crearTransaccionWebpay({
            buyOrder: "MS-1",
            sessionId: "ses-1",
            amount: 5000,
            returnUrl: "http://localhost:3000/pagos/webpay/retorno",
            cliente: { async create() { return { token: "tok_12345678", url: "https://attacker.example/steal" }; } }
        }),
        /URL de pago/i
    );

    const orden = generarBuyOrder();
    assert.ok(orden.length <= 26);
    assert.equal(orden.split("-")[2].length, 12, "buy_order debe incluir 48 bits (12 hex) de aleatoriedad");
});

// ============================================================================
// 5. CONCILIACIÓN EN SEGUNDO PLANO, CABECERAS HTTP Y MIGRACIÓN SQL
// ============================================================================

test("procesarPagosExpirados exige buy_order y response_code===0 estrictos, y reembolsa si ocurre sin_cupos_tardio", async () => {
    let confirmaciones = 0;
    let liberaciones = 0;
    let reembolsos = 0;

    await procesarPagosExpirados({
        supabase: {
            async rpc(nombre) {
                if (nombre === "listar_pagos_expirados") {
                    return {
                        data: [
                            { id: "p-mismatch", buy_order: "MS-ESPERADA", session_id: "s1", token_ws: "tok_mismatch_01", monto: 5000 },
                            { id: "p-tardio", buy_order: "MS-TARDIO", session_id: "s2", token_ws: "tok_tardio_0002", monto: 6000 }
                        ],
                        error: null
                    };
                }
                if (nombre === "confirmar_pago_inscripcion") {
                    confirmaciones += 1;
                    return { data: { status: "sin_cupos_tardio", pago_id: "p-tardio" }, error: null };
                }
                if (nombre === "registrar_reembolso_pago") {
                    return { data: { status: "reembolsado" }, error: null };
                }
                if (nombre === "liberar_pago_fallido") {
                    liberaciones += 1;
                    return { data: { status: "liberado" }, error: null };
                }
                return { data: null, error: null };
            }
        },
        logger: { error() {} },
        consultarEstado: async (tok) => {
            if (tok === "tok_mismatch_01") {
                return { status: "AUTHORIZED", response_code: null, amount: 5000, buy_order: "MS-OTRA", session_id: "s1" };
            }
            return { status: "AUTHORIZED", response_code: 0, amount: 6000, buy_order: "MS-TARDIO", session_id: "s2" };
        },
        reembolsar: async () => {
            reembolsos += 1;
            return { reembolsado: true, tipo: "REVERSED", codigo: "" };
        }
    });

    assert.equal(confirmaciones, 1, "No debe confirmar el pago con buy_order distinto / response_code null");
    assert.equal(liberaciones, 1);
    assert.equal(reembolsos, 1, "Debe reembolsar automáticamente el pago tardío sin cupos");
});

test("Hardening de app (cabeceras HTTP, trust proxy, x-powered-by) y migración SQL 011 (pagos Webpay y seguridad) están aplicados", () => {
    const indexJs = readFileSync(join(process.cwd(), "src/index.js"), "utf8");
    assert.match(indexJs, /app\.disable\("x-powered-by"\)/);
    assert.match(indexJs, /trust proxy/);
    assert.match(indexJs, /X-Frame-Options/);
    assert.match(indexJs, /X-Content-Type-Options/);
    assert.match(indexJs, /Content-Security-Policy/);
    assert.match(indexJs, /form-action 'self' https:\/\/webpay3g\.transbank\.cl https:\/\/webpay3gint\.transbank\.cl/);
    assert.match(indexJs, /Referrer-Policy/);

    const sql = readFileSync(join(process.cwd(), "supabase/migrations/20261210001100_pagos_webpay_y_seguridad.sql"), "utf8");
    assert.match(sql, /on delete restrict/i);
    assert.match(sql, /interval '48 hours'/i);
    assert.match(sql, /reclamar_confirmacion_pago/i);
    assert.match(sql, /reclamar_reembolso_inscripcion/i);
    assert.match(sql, /muni\.omitir_notificacion_cupo/i);
});
