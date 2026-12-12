import session from "express-session";

const MAX_EDAD_DEFECTO_MS = 8 * 60 * 60 * 1000;

function calcularExpiracionMs(sess, ahora = Date.now()) {
    const expires = sess?.cookie?.expires;
    if (expires) {
        const ms = new Date(expires).getTime();
        if (Number.isFinite(ms)) return ms;
    }

    const maxAge = Number(sess?.cookie?.originalMaxAge);
    if (Number.isFinite(maxAge) && maxAge > 0) {
        return ahora + maxAge;
    }

    return ahora + MAX_EDAD_DEFECTO_MS;
}

function esErrorTablaInexistente(error) {
    if (!error) return false;
    const code = String(error.code || "");
    const message = String(error.message || "").toLowerCase();
    return code === "42P01"
        || code === "PGRST205"
        || message.includes("app_sessions") && (
            message.includes("does not exist")
            || message.includes("schema cache")
            || message.includes("could not find the table")
        );
}

function esErrorRedLocal(error) {
    if (!error || process.env.NODE_ENV === "production") return false;
    const texto = [
        error.code,
        error.cause?.code,
        error.message,
        error.cause?.message
    ].filter(Boolean).join(" ").toLowerCase();

    return texto.includes("fetch failed")
        || texto.includes("enotfound")
        || texto.includes("econnrefused")
        || texto.includes("etimedout")
        || texto.includes("network");
}

/**
 * Almacén de sesiones para express-session respaldado por public.app_sessions en Supabase,
 * con respaldo automático en memoria acotada si la tabla o red local aún no están disponibles.
 */
export class SupabaseSessionStore extends session.Store {
    constructor({
        supabase = null,
        maxMemoria = 5000,
        intervaloLimpiezaMs = 15 * 60 * 1000,
        logger = console
    } = {}) {
        super();
        this.supabase = supabase || null;
        this.usarSupabase = Boolean(this.supabase);
        this.maxMemoria = Math.max(1, Number(maxMemoria) || 5000);
        this.logger = logger;
        this.memoria = new Map();
        this.avisoFallbackEmitido = false;
        this.temporizadorLimpieza = null;

        if (Number.isFinite(intervaloLimpiezaMs) && intervaloLimpiezaMs > 0) {
            this.temporizadorLimpieza = setInterval(() => {
                void this.limpiarExpiradas();
            }, intervaloLimpiezaMs);
            this.temporizadorLimpieza.unref?.();
        }
    }

    cerrar() {
        if (this.temporizadorLimpieza) {
            clearInterval(this.temporizadorLimpieza);
            this.temporizadorLimpieza = null;
        }
    }

    _activarFallback(motivo) {
        this.usarSupabase = false;
        if (!this.avisoFallbackEmitido) {
            this.avisoFallbackEmitido = true;
            this.logger?.warn?.(
                `[Muni Sport Sesiones] Usando almacén en memoria acotado (${motivo}). Aplica la migración 20261210001100_pagos_webpay_y_seguridad.sql en Supabase para persistencia entre procesos.`
            );
        }
    }

    _debeHacerFallback(error) {
        if (esErrorTablaInexistente(error)) {
            this._activarFallback("tabla public.app_sessions no encontrada");
            return true;
        }
        if (esErrorRedLocal(error)) {
            this._activarFallback("Supabase no accesible en este entorno");
            return true;
        }
        return false;
    }

    _purgarMemoriaExpiradas(ahora = Date.now()) {
        for (const [sid, entrada] of this.memoria.entries()) {
            if (entrada.expireMs <= ahora) {
                this.memoria.delete(sid);
            }
        }
    }

    _guardarEnMemoria(sid, sess, expireMs) {
        const ahora = Date.now();
        if (this.memoria.size >= this.maxMemoria && !this.memoria.has(sid)) {
            this._purgarMemoriaExpiradas(ahora);
            while (this.memoria.size >= this.maxMemoria) {
                const masAntigua = this.memoria.keys().next().value;
                if (masAntigua === undefined) break;
                this.memoria.delete(masAntigua);
            }
        }
        this.memoria.set(sid, {
            sess: JSON.parse(JSON.stringify(sess)),
            expireMs
        });
    }

    _leerDeMemoria(sid) {
        const entrada = this.memoria.get(sid);
        if (!entrada) return null;
        if (entrada.expireMs <= Date.now()) {
            this.memoria.delete(sid);
            return null;
        }
        return JSON.parse(JSON.stringify(entrada.sess));
    }

    async limpiarExpiradas() {
        const ahora = Date.now();
        this._purgarMemoriaExpiradas(ahora);

        if (this.usarSupabase && this.supabase) {
            try {
                const { error } = await this.supabase
                    .from("app_sessions")
                    .delete()
                    .lt("expire", new Date(ahora).toISOString());
                if (error && !this._debeHacerFallback(error)) {
                    this.logger?.error?.("Error purgando sesiones expiradas:", error.message || error);
                }
            } catch (error) {
                if (!this._debeHacerFallback(error)) {
                    this.logger?.error?.("Error purgando sesiones expiradas:", error.message || error);
                }
            }
        }
    }

    get(sid, cb = () => {}) {
        if (!this.usarSupabase || !this.supabase) {
            try {
                return cb(null, this._leerDeMemoria(sid));
            } catch (error) {
                return cb(error);
            }
        }

        this.supabase
            .from("app_sessions")
            .select("sess,expire")
            .eq("sid", sid)
            .maybeSingle()
            .then(({ data, error }) => {
                if (error) {
                    if (this._debeHacerFallback(error)) {
                        return cb(null, this._leerDeMemoria(sid));
                    }
                    return cb(error);
                }
                if (!data) return cb(null, null);

                const expireMs = new Date(data.expire).getTime();
                if (!Number.isFinite(expireMs) || expireMs <= Date.now()) {
                    void this.supabase.from("app_sessions").delete().eq("sid", sid).then(() => {}, () => {});
                    return cb(null, null);
                }

                return cb(null, data.sess);
            })
            .catch((error) => {
                if (this._debeHacerFallback(error)) {
                    return cb(null, this._leerDeMemoria(sid));
                }
                return cb(error);
            });
    }

    set(sid, sess, cb = () => {}) {
        const expireMs = calcularExpiracionMs(sess);

        if (!this.usarSupabase || !this.supabase) {
            try {
                this._guardarEnMemoria(sid, sess, expireMs);
                return cb(null);
            } catch (error) {
                return cb(error);
            }
        }

        this.supabase
            .from("app_sessions")
            .upsert(
                {
                    sid,
                    sess,
                    expire: new Date(expireMs).toISOString()
                },
                { onConflict: "sid" }
            )
            .then(({ error }) => {
                if (error) {
                    if (this._debeHacerFallback(error)) {
                        this._guardarEnMemoria(sid, sess, expireMs);
                        return cb(null);
                    }
                    return cb(error);
                }
                return cb(null);
            })
            .catch((error) => {
                if (this._debeHacerFallback(error)) {
                    this._guardarEnMemoria(sid, sess, expireMs);
                    return cb(null);
                }
                return cb(error);
            });
    }

    touch(sid, sess, cb = () => {}) {
        const expireMs = calcularExpiracionMs(sess);

        if (!this.usarSupabase || !this.supabase) {
            try {
                const existente = this.memoria.get(sid);
                if (existente) {
                    existente.expireMs = expireMs;
                }
                return cb(null);
            } catch (error) {
                return cb(error);
            }
        }

        this.supabase
            .from("app_sessions")
            .update({ expire: new Date(expireMs).toISOString() })
            .eq("sid", sid)
            .then(({ error }) => {
                if (error) {
                    if (this._debeHacerFallback(error)) {
                        const existente = this.memoria.get(sid);
                        if (existente) existente.expireMs = expireMs;
                        return cb(null);
                    }
                    return cb(error);
                }
                return cb(null);
            })
            .catch((error) => {
                if (this._debeHacerFallback(error)) {
                    const existente = this.memoria.get(sid);
                    if (existente) existente.expireMs = expireMs;
                    return cb(null);
                }
                return cb(error);
            });
    }

    destroy(sid, cb = () => {}) {
        this.memoria.delete(sid);

        if (!this.usarSupabase || !this.supabase) {
            return cb(null);
        }

        this.supabase
            .from("app_sessions")
            .delete()
            .eq("sid", sid)
            .then(({ error }) => {
                if (error) {
                    if (this._debeHacerFallback(error)) {
                        return cb(null);
                    }
                    return cb(error);
                }
                return cb(null);
            })
            .catch((error) => {
                if (this._debeHacerFallback(error)) {
                    return cb(null);
                }
                return cb(error);
            });
    }
}

export function crearAlmacenSesiones(opciones = {}) {
    return new SupabaseSessionStore(opciones);
}
