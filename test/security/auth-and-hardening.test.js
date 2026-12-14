import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import router from "../../src/routes/index.js";
import {
    crearDesafioVerificacionCorreo,
    limpiarRegistroVecinosEnMemoria,
    reenviarDesafioVerificacionCorreo,
    registrarVecino,
    verificarCodigoCorreo,
    verificarDisponibilidadVecino
} from "../../src/middleware/vecino.js";
import { SupabaseSessionStore } from "../../src/services/session-store.js";

function obtenerRuta(path, method) {
    const layer = router.stack.find((item) => item.route?.path === path && item.route.methods[method]);
    assert.ok(layer, `Ruta ${method.toUpperCase()} ${path} no encontrada`);
    return layer.route;
}

function obtenerMiddlewares(path, method) {
    return obtenerRuta(path, method).stack.map((s) => s.handle.name || "(anonymous)");
}

function listarArchivosEjs(dir) {
    const archivos = [];
    for (const entry of readdirSync(dir)) {
        const ruta = join(dir, entry);
        if (statSync(ruta).isDirectory()) {
            archivos.push(...listarArchivosEjs(ruta));
        } else if (entry.endsWith(".ejs")) {
            archivos.push(ruta);
        }
    }
    return archivos;
}

test("reenviarDesafioVerificacionCorreo preserva intentos, bloquea tras 5 fallos y limita a 3 reenvíos", () => {
    const datos = {
        rut: "12345678-5",
        primerNombre: "Camila",
        apellidoPaterno: "González",
        apellidoMaterno: "Rojas",
        telefono: "912345678",
        email: "camila@talca.cl"
    };

    let desafio = crearDesafioVerificacionCorreo(datos, { codigo: "1234", ahora: 1000 });
    assert.equal(desafio.reenvios, 0);
    assert.equal(desafio.maxReenvios, 3);

    // 2 intentos fallidos previos al reenvío deben conservarse
    verificarCodigoCorreo(desafio, "0000", { ahora: 2000 });
    verificarCodigoCorreo(desafio, "0001", { ahora: 3000 });
    assert.equal(desafio.intentos, 2);

    const r1 = reenviarDesafioVerificacionCorreo(desafio, { codigo: "2345", ahora: 4000 });
    assert.equal(r1.ok, true);
    assert.equal(r1.desafio.intentos, 2);
    assert.equal(r1.desafio.reenvios, 1);

    const r2 = reenviarDesafioVerificacionCorreo(r1.desafio, { codigo: "3456", ahora: 5000 });
    assert.equal(r2.ok, true);
    assert.equal(r2.desafio.reenvios, 2);

    const r3 = reenviarDesafioVerificacionCorreo(r2.desafio, { codigo: "4567", ahora: 6000 });
    assert.equal(r3.ok, true);
    assert.equal(r3.desafio.reenvios, 3);

    // El 4to reenvío debe ser rechazado
    const r4 = reenviarDesafioVerificacionCorreo(r3.desafio, { codigo: "5678", ahora: 7000 });
    assert.equal(r4.ok, false);
    assert.equal(r4.limiteReenvios, true);

    // Si alcanza 5 intentos fallidos, el reenvío también queda bloqueado
    verificarCodigoCorreo(r3.desafio, "9991", { ahora: 8000 });
    verificarCodigoCorreo(r3.desafio, "9992", { ahora: 9000 });
    verificarCodigoCorreo(r3.desafio, "9993", { ahora: 10000 });
    assert.equal(r3.desafio.intentos, 5);

    const rBloqueado = reenviarDesafioVerificacionCorreo({ ...r3.desafio, reenvios: 0 }, { codigo: "6789", ahora: 11000 });
    assert.equal(rBloqueado.ok, false);
    assert.equal(rBloqueado.bloqueado, true);
});

test("rutas de autenticación y recuperación tienen limitador de solicitudes y responden 429 con Retry-After", () => {
    const rutasConLimitador = [
        "/login",
        "/admin/login",
        "/password/recuperar",
        "/password/restablecer",
        "/register",
        "/register/verificar",
        "/register/reenviar-codigo"
    ];

    for (const ruta of rutasConLimitador) {
        const mws = obtenerMiddlewares(ruta, "post");
        assert.ok(mws.includes("limitarSolicitudes"), `POST ${ruta} debe incluir limitarSolicitudes`);
        assert.ok(
            mws.indexOf("limitarSolicitudes") < mws.indexOf("validarCsrf"),
            `POST ${ruta} debe aplicar limitarSolicitudes antes de validarCsrf`
        );
    }

    const limitadorLogin = obtenerRuta("/login", "post").stack.find((s) => s.handle.name === "limitarSolicitudes").handle;
    const ipPrueba = "198.51.100.77";
    let ultimoStatus = 200;
    const headers = {};
    const crearRes = () => ({
        set(k, v) { headers[k] = v; return this; },
        status(c) { ultimoStatus = c; return this; },
        render() { return this; }
    });

    for (let i = 0; i < 11; i += 1) {
        ultimoStatus = 200;
        let paso = false;
        limitadorLogin({ ip: ipPrueba, session: {} }, crearRes(), () => { paso = true; });
        if (i < 10) {
            assert.equal(paso, true, `Intento ${i + 1} debería pasar`);
        } else {
            assert.equal(paso, false, "Intento 11 debe ser bloqueado");
            assert.equal(ultimoStatus, 429);
            assert.ok(Number(headers["Retry-After"]) > 0);
        }
    }
});

test("verificarDisponibilidadVecino y registrarVecino usan req.supabaseService en lugar de cliente anónimo", async () => {
    limpiarRegistroVecinosEnMemoria();
    let rpcLlamado = null;
    const reqDisp = {
        app: {
            locals: {
                supabaseConfig: { url: "https://no-debe-usarse.local", key: "anon" }
            }
        },
        supabaseService: {
            async rpc(nombre, params) {
                rpcLlamado = { nombre, params };
                return { data: { correo_registrado: true, rut_registrado: false }, error: null };
            }
        }
    };

    const resDisp = await verificarDisponibilidadVecino(reqDisp, {
        email: "organizador@talca.cl",
        rut: "12345678-5"
    });
    assert.deepEqual(rpcLlamado, {
        nombre: "verificar_disponibilidad_vecino",
        params: { p_correo: "organizador@talca.cl", p_rut: "12345678-5" }
    });
    assert.equal(resDisp.disponible, false);
    assert.equal(resDisp.correoRegistrado, true);

    // Sin supabaseService no intenta consultar con clave anónima
    const resSinServicio = await verificarDisponibilidadVecino(
        { app: { locals: { supabaseConfig: { url: "https://no-debe-usarse.local", key: "anon" } } } },
        { email: "nuevo@talca.cl", rut: "12345678-5" }
    );
    assert.equal(resSinServicio.disponible, true);

    // registrarVecino persiste en public.vecinos usando req.supabaseService
    const originalFetch = globalThis.fetch;
    const upserts = [];
    globalThis.fetch = async () => new Response(JSON.stringify({
        access_token: "tok_acc",
        refresh_token: "tok_ref",
        token_type: "bearer",
        expires_in: 3600,
        user: {
            id: "00000000-0000-4000-8000-000000000123",
            email: "vecina@talca.cl",
            identities: [{ id: "id-1" }],
            user_metadata: { primer_nombre: "Camila", apellido_paterno: "González", apellido_materno: "Rojas", rut: "12345678-5", telefono: "912345678" }
        }
    }), { status: 200, headers: { "content-type": "application/json" } });

    try {
        const reqReg = {
            app: { locals: { supabaseConfig: { url: "https://mock.supabase.local", key: "pub_key" } } },
            supabaseService: {
                async rpc() {
                    return { data: { correo_registrado: false, rut_registrado: false }, error: null };
                },
                from(tabla) {
                    assert.equal(tabla, "vecinos");
                    return {
                        async upsert(fila, opts) {
                            upserts.push({ fila, opts });
                            return { error: null };
                        }
                    };
                }
            }
        };

        const resReg = await registrarVecino(reqReg, {
            rut: "12345678-5",
            primerNombre: "Camila",
            apellidoPaterno: "González",
            apellidoMaterno: "Rojas",
            telefono: "912345678",
            email: "vecina@talca.cl",
            password: "Password123!",
            emailVerified: true
        });
        assert.ok(resReg.user);
        assert.equal(upserts.length, 1);
        assert.equal(upserts[0].fila.user_id, "00000000-0000-4000-8000-000000000123");
        assert.equal(upserts[0].fila.rut, "12345678-5");
        assert.equal(upserts[0].fila.correo, "vecina@talca.cl");
    } finally {
        globalThis.fetch = originalFetch;
        limpiarRegistroVecinosEnMemoria();
    }
});

test("SupabaseSessionStore maneja CRUD en Supabase, expiración, fallback por tabla faltante y tope de memoria", async () => {
    const tablaMock = new Map();
    const supabaseMock = {
        from(nombre) {
            assert.equal(nombre, "app_sessions");
            return {
                select() { return this; },
                eq(col, sid) {
                    return {
                        async maybeSingle() {
                            return { data: tablaMock.get(sid) || null, error: null };
                        },
                        async then(resolve) {
                            resolve({ error: null });
                        }
                    };
                },
                async upsert(row) {
                    tablaMock.set(row.sid, { sess: row.sess, expire: row.expire });
                    return { error: null };
                },
                update(vals) {
                    return {
                        async eq(col, sid) {
                            const actual = tablaMock.get(sid);
                            if (actual) actual.expire = vals.expire;
                            return { error: null };
                        }
                    };
                },
                delete() {
                    return {
                        async eq(col, sid) {
                            tablaMock.delete(sid);
                            return { error: null };
                        },
                        async lt(col, iso) {
                            const corte = new Date(iso).getTime();
                            for (const [sid, val] of tablaMock.entries()) {
                                if (new Date(val.expire).getTime() < corte) tablaMock.delete(sid);
                            }
                            return { error: null };
                        }
                    };
                }
            };
        }
    };

    const store = new SupabaseSessionStore({ supabase: supabaseMock, intervaloLimpiezaMs: 0 });
    await new Promise((r, rej) => store.set("sid-1", { user: "ana", cookie: { originalMaxAge: 60_000 } }, (e) => (e ? rej(e) : r())));
    const leida = await new Promise((r, rej) => store.get("sid-1", (e, s) => (e ? rej(e) : r(s))));
    assert.equal(leida.user, "ana");

    await new Promise((r, rej) => store.touch("sid-1", { cookie: { originalMaxAge: 120_000 } }, (e) => (e ? rej(e) : r())));
    // Sesión expirada devuelve null y se elimina
    tablaMock.set("sid-exp", { sess: { user: "viejo" }, expire: new Date(Date.now() - 5000).toISOString() });
    const expirada = await new Promise((r, rej) => store.get("sid-exp", (e, s) => (e ? rej(e) : r(s))));
    assert.equal(expirada, null);

    await new Promise((r, rej) => store.destroy("sid-1", (e) => (e ? rej(e) : r())));
    assert.equal(tablaMock.has("sid-1"), false);
    store.cerrar();

    // Fallback ante tabla inexistente (42P01 / PGRST205) y expulsión por maxMemoria
    let avisos = 0;
    const supabaseSinTabla = {
        from() {
            return {
                async upsert() { return { error: { code: "PGRST205", message: "Could not find the table 'public.app_sessions' in the schema cache" } }; },
                select() { return this; },
                eq() { return { async maybeSingle() { return { data: null, error: { code: "42P01", message: "relation \"app_sessions\" does not exist" } }; } }; }
            };
        }
    };
    const storeFallback = new SupabaseSessionStore({
        supabase: supabaseSinTabla,
        maxMemoria: 2,
        intervaloLimpiezaMs: 0,
        logger: { warn() { avisos += 1; }, error() {} }
    });

    await new Promise((r, rej) => storeFallback.set("s1", { n: 1, cookie: { originalMaxAge: 60_000 } }, (e) => (e ? rej(e) : r())));
    await new Promise((r, rej) => storeFallback.set("s2", { n: 2, cookie: { originalMaxAge: 60_000 } }, (e) => (e ? rej(e) : r())));
    await new Promise((r, rej) => storeFallback.set("s3", { n: 3, cookie: { originalMaxAge: 60_000 } }, (e) => (e ? rej(e) : r())));

    assert.equal(avisos, 1);
    assert.equal(storeFallback.usarSupabase, false);
    assert.equal(storeFallback.memoria.size, 2);
    assert.equal(await new Promise((r) => storeFallback.get("s1", (_e, s) => r(s))), null);
    assert.equal((await new Promise((r) => storeFallback.get("s3", (_e, s) => r(s)))).n, 3);
    storeFallback.cerrar();
});

test("CSP no incluye 'unsafe-inline' en script-src ni plantillas con JS inline o manejadores on*=", () => {
    const indexJs = readFileSync(join(process.cwd(), "src/index.js"), "utf8");
    const lineaScriptSrc = indexJs.match(/"script-src[^"]+"/)?.[0] || "";
    assert.ok(lineaScriptSrc.includes("'self'"), "Debe incluir 'self' en script-src");
    assert.equal(lineaScriptSrc.includes("'unsafe-inline'"), false, "script-src no debe permitir 'unsafe-inline'");
    assert.ok(
        lineaScriptSrc.includes("https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"),
        "script-src debe fijar la ruta exacta de Leaflet"
    );
    assert.ok(indexJs.includes("crearAlmacenSesiones"), "src/index.js debe usar el almacén de sesiones persistente");

    const archivosEjs = listarArchivosEjs(join(process.cwd(), "src/views"));
    assert.ok(archivosEjs.length > 0);
    for (const archivo of archivosEjs) {
        const contenido = readFileSync(archivo, "utf8");
        const etiquetasScript = contenido.match(/<script\b[^>]*>/gi) || [];
        for (const tag of etiquetasScript) {
            const esJson = /type\s*=\s*["']application\/json["']/i.test(tag);
            const esExterno = /\bsrc\s*=/i.test(tag);
            assert.ok(esJson || esExterno, `Etiqueta <script> inline no permitida en ${archivo}: ${tag}`);
        }
        assert.equal(
            /\son[a-z]+\s*=/i.test(contenido),
            false,
            `Atributo manejador inline on*= no permitido en ${archivo}`
        );
    }
});

test("migración SQL 011 (endurecimiento de seguridad) e instrucciones de JMeter cumplen con el endurecimiento", () => {
    const sql = readFileSync(join(process.cwd(), "supabase/migrations/20261210001100_pagos_webpay_y_seguridad.sql"), "utf8");
    assert.match(sql, /alter column correo_verificado set default false/i);
    assert.match(sql, /revoke insert, update, delete on table public\.vecinos from anon, authenticated/i);
    assert.match(sql, /grant update \(primer_nombre, apellido_paterno, apellido_materno, telefono\) on table public\.vecinos to authenticated/i);
    assert.match(sql, /new\.email_confirmed_at is not null/i);
    assert.match(sql, /revoke all on function public\.verificar_disponibilidad_vecino\(text, text\) from public, anon, authenticated/i);
    assert.match(sql, /grant execute on function public\.verificar_disponibilidad_vecino\(text, text\) to service_role/i);
    assert.match(sql, /create table if not exists public\.app_sessions/i);

    const leerTxt = readFileSync(join(process.cwd(), "evidence/pruebasJmeter/leer.txt"), "utf8");
    assert.doesNotMatch(leerTxt, /eliminar la librería de validaciones CSRF/i);
    assert.match(leerTxt, /NO desactives ni elimines la validación CSRF/i);
    assert.match(leerTxt, /Regular Expression Extractor/i);
    assert.match(leerTxt, /csrfToken/);
});
