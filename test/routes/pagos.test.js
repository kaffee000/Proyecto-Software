import assert from "node:assert/strict";
import test from "node:test";
import router from "../../src/routes/index.js";

function obtenerHandler(path, method) {
    const layer = router.stack.find((item) => item.route?.path === path && (item.route.methods[method] || item.route.methods._all));
    assert.ok(layer, `Ruta ${method.toUpperCase()} ${path} no encontrada`);
    return layer.route.stack.at(-1).handle;
}

function crearRespuesta() {
    const resultado = { headers: {} };
    return {
        resultado,
        res: {
            set(nombre, valor) {
                resultado.headers[nombre] = valor;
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

test("POST /pagos/webpay/iniciar/:id reserva cupo por 10 minutos y renderiza redirección a Webpay", async () => {
    const actividadId = "00000000-0000-4000-8000-000000000001";
    const llamadasRpc = [];
    const req = {
        params: { id: actividadId },
        session: { residentSession: { userId: "11111111-1111-4111-8111-111111111111" } },
        app: {
            locals: {
                publicUrl: "http://localhost:3000",
                webpayService: {
                    obtenerConfiguracionWebpay: () => ({ configurado: true }),
                    async crearTransaccionWebpay({ amount, returnUrl }) {
                        assert.equal(amount, 5000);
                        assert.equal(returnUrl, "http://localhost:3000/pagos/webpay/retorno");
                        return { token: "tok_webpay_ok", url: "https://webpay3gint.transbank.cl/init" };
                    }
                }
            }
        },
        supabaseService: {
            async rpc(nombre, params) {
                llamadasRpc.push({ nombre, params });
                if (nombre === "iniciar_pago_inscripcion") {
                    assert.equal(params.p_minutos_reserva, 10);
                    return {
                        data: { status: "iniciado", pago_id: "pago-uuid-1", monto: 5000, actividad: "Taller Pagado" },
                        error: null
                    };
                }
                if (nombre === "registrar_token_webpay") {
                    assert.equal(params.p_token_ws, "tok_webpay_ok");
                    return { data: null, error: null };
                }
                throw new Error("RPC inesperada: " + nombre);
            }
        }
    };
    const { res, resultado } = crearRespuesta();

    await obtenerHandler("/pagos/webpay/iniciar/:id", "post")(req, res);

    assert.equal(resultado.vista, "pagos-redirigir.ejs");
    assert.equal(resultado.datos.tokenWs, "tok_webpay_ok");
    assert.equal(resultado.datos.monto, 5000);
    assert.equal(llamadasRpc.length, 2);
});

test("POST /pagos/webpay/iniciar/:id libera el cupo si Transbank falla al crear la transacción", async () => {
    const actividadId = "00000000-0000-4000-8000-000000000001";
    let liberado = null;
    const req = {
        params: { id: actividadId },
        session: { residentSession: { userId: "11111111-1111-4111-8111-111111111111" } },
        app: {
            locals: {
                publicUrl: "http://localhost:3000",
                webpayService: {
                    obtenerConfiguracionWebpay: () => ({ configurado: true }),
                    async crearTransaccionWebpay() {
                        throw new Error("Transbank no disponible");
                    }
                }
            }
        },
        supabaseService: {
            async rpc(nombre, params) {
                if (nombre === "iniciar_pago_inscripcion") {
                    return { data: { status: "iniciado", pago_id: "pago-uuid-2", monto: 3000, actividad: "Taller" }, error: null };
                }
                if (nombre === "liberar_pago_fallido") {
                    liberado = params;
                    return { data: { status: "liberado" }, error: null };
                }
                throw new Error("RPC inesperada: " + nombre);
            }
        }
    };
    const { res, resultado } = crearRespuesta();

    await obtenerHandler("/pagos/webpay/iniciar/:id", "post")(req, res);

    assert.equal(resultado.status, 303);
    assert.equal(resultado.destino, `/inscripciones/${actividadId}?estado=error_webpay`);
    assert.equal(liberado.p_identificador, "pago-uuid-2");
    assert.equal(liberado.p_estado, "error_inicio");
});

test("retorno Webpay con TBK_TOKEN anula sin llamar a commit y libera el cupo", async () => {
    let commitLlamado = false;
    let liberado = null;
    const req = {
        query: { TBK_TOKEN: "tbk_tok_abort_001", TBK_ORDEN_COMPRA: "MS-ABORT-1" },
        body: {},
        app: {
            locals: {
                webpayService: {
                    async consultarEstadoWebpay() {
                        return { status: "FAILED" };
                    },
                    async confirmarTransaccionWebpay() {
                        commitLlamado = true;
                        return {};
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
                            data: { id: "pago-abort-1", buy_order: "MS-ABORT-1", session_id: "ses-1", estado: "pendiente" },
                            error: null
                        };
                    }
                };
            },
            async rpc(nombre, params) {
                assert.equal(nombre, "liberar_pago_fallido");
                liberado = params;
                return { data: { status: "liberado", buy_order: "MS-ABORT-1" }, error: null };
            }
        }
    };
    const { res, resultado } = crearRespuesta();

    await obtenerHandler("/pagos/webpay/retorno", "get")(req, res);

    assert.equal(commitLlamado, false);
    assert.equal(liberado.p_identificador, "pago-abort-1");
    assert.equal(liberado.p_estado, "anulado_usuario");
    assert.equal(resultado.status, 303);
    assert.equal(resultado.destino, "/pagos/resultado/MS-ABORT-1");
});

test("retorno Webpay con token_ws aprobado confirma la inscripción y es idempotente si ya estaba autorizado", async () => {
    let commitLlamadas = 0;
    let confirmado = null;
    const req = {
        query: { token_ws: "tok_ws_aprobado" },
        body: {},
        session: {},
        app: {
            locals: {
                webpayService: {
                    async confirmarTransaccionWebpay(tokenWs, opts) {
                        commitLlamadas += 1;
                        assert.equal(tokenWs, "tok_ws_aprobado");
                        assert.equal(opts.montoEsperado, 5000);
                        assert.equal(opts.buyOrderEsperado, "MS-OK-1");
                        assert.equal(opts.sessionIdEsperado, "ses-u1");
                        return {
                            autorizado: true,
                            datosBd: { authorization_code: "1213", card_last4: "6623", response_code: 0 }
                        };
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
                        return { data: null, error: null };
                    }
                };
            },
            async rpc(nombre, params) {
                if (nombre === "reclamar_confirmacion_pago") {
                    assert.equal(params.p_token_ws, "tok_ws_aprobado");
                    return {
                        data: {
                            status: "reclamado",
                            pago_id: "p1",
                            actividad_id: "00000000-0000-4000-8000-000000000001",
                            user_id: "u1",
                            buy_order: "MS-OK-1",
                            session_id: "ses-u1",
                            monto: 5000
                        },
                        error: null
                    };
                }
                assert.equal(nombre, "confirmar_pago_inscripcion");
                confirmado = params;
                return { data: { status: "confirmada" }, error: null };
            }
        }
    };
    const { res, resultado } = crearRespuesta();

    await obtenerHandler("/pagos/webpay/retorno", "get")(req, res);

    assert.equal(commitLlamadas, 1);
    assert.equal(confirmado.p_token_ws, "tok_ws_aprobado");
    assert.equal(resultado.status, 303);
    assert.equal(resultado.destino, "/pagos/resultado/MS-OK-1");

    // Segunda llamada idempotente cuando ya está autorizado
    const reqIdempotente = {
        ...req,
        supabaseService: {
            async rpc(nombre) {
                assert.equal(nombre, "reclamar_confirmacion_pago");
                return { data: { status: "ya_confirmada", buy_order: "MS-OK-1" }, error: null };
            }
        }
    };
    const { res: res2, resultado: resultado2 } = crearRespuesta();
    await obtenerHandler("/pagos/webpay/retorno", "get")(reqIdempotente, res2);
    assert.equal(commitLlamadas, 1);
    assert.equal(resultado2.status, 303);
    assert.equal(resultado2.destino, "/pagos/resultado/MS-OK-1");
});

test("POST /inscripciones/:id/cancelar reembolsa automáticamente en Webpay cuando la inscripción tiene pago dentro del plazo", async () => {
    const actividadId = "00000000-0000-4000-8000-000000000001";
    let reembolsoSolicitado = null;
    let cancelacionRpc = null;
    const req = {
        params: { id: actividadId },
        session: { residentSession: { userId: "11111111-1111-4111-8111-111111111111" } },
        app: {
            locals: {
                webpayService: {
                    async reembolsarTransaccionWebpay(tokenWs, monto) {
                        reembolsoSolicitado = { tokenWs, monto };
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
                    async maybeSingle() {
                        return { data: { pago_id: "pago-uuid-9" }, error: null };
                    }
                };
            }
        },
        supabaseService: {
            async rpc(nombre, params) {
                if (nombre === "reclamar_reembolso_inscripcion") {
                    return {
                        data: { status: "reclamado", pago_id: "pago-uuid-9", token_ws: "tok_paid_9", monto: 4500, buy_order: "MS-9" },
                        error: null
                    };
                }
                cancelacionRpc = { nombre, params };
                return { data: { status: "cancelada_reembolsada" }, error: null };
            }
        }
    };
    const { res, resultado } = crearRespuesta();

    await obtenerHandler("/inscripciones/:id/cancelar", "post")(req, res);

    assert.deepEqual(reembolsoSolicitado, { tokenWs: "tok_paid_9", monto: 4500 });
    assert.equal(cancelacionRpc.nombre, "cancelar_inscripcion_con_reembolso");
    assert.equal(cancelacionRpc.params.p_reembolso_tipo, "REVERSED");
    assert.equal(resultado.status, 303);
    assert.equal(resultado.destino, `/inscripciones/${actividadId}?estado=cancelada_reembolsada`);
});
