import assert from "node:assert/strict";
import test from "node:test";
import {
    MINUTOS_RESERVA_PAGO,
    confirmarTransaccionWebpay,
    crearTransaccionWebpay,
    describirTipoPago,
    formatearMontoCLP,
    generarBuyOrder,
    generarSessionId,
    obtenerConfiguracionWebpay,
    reembolsarTransaccionWebpay
} from "../../src/services/webpay.js";

test("generarBuyOrder y generarSessionId respetan los límites de Transbank", () => {
    const buyOrder = generarBuyOrder();
    assert.ok(buyOrder.startsWith("MS-"));
    assert.ok(buyOrder.length <= 26);

    const sessionId = generarSessionId("123e4567-e89b-12d3-a456-426614174000");
    assert.ok(sessionId.length > 0 && sessionId.length <= 61);
    assert.equal(MINUTOS_RESERVA_PAGO, 10);
});

test("formatearMontoCLP y describirTipoPago formatean valores correctamente", () => {
    assert.match(formatearMontoCLP(5000), /5\.000/);
    assert.equal(describirTipoPago("VD"), "Tarjeta de Débito");
    assert.equal(describirTipoPago("VN"), "Tarjeta de Crédito (sin cuotas)");
    assert.equal(describirTipoPago("OTRO"), "Webpay Plus");
});

test("obtenerConfiguracionWebpay usa credenciales de integración por defecto y exige claves en producción", () => {
    const integracion = obtenerConfiguracionWebpay({});
    assert.equal(integracion.configurado, true);
    assert.equal(integracion.modo, "integration");
    assert.ok(integracion.commerceCode);
    assert.ok(integracion.apiKey);

    const prodSinClaves = obtenerConfiguracionWebpay({ TBK_ENV: "production" });
    assert.equal(prodSinClaves.configurado, false);

    const prodConClaves = obtenerConfiguracionWebpay({
        TBK_ENV: "production",
        TBK_COMMERCE_CODE: "597000000001",
        TBK_API_KEY: "clave-secreta"
    });
    assert.equal(prodConClaves.configurado, true);
    assert.equal(prodConClaves.modo, "production");
});

test("crearTransaccionWebpay valida monto mínimo y delega al cliente Webpay", async () => {
    await assert.rejects(
        () => crearTransaccionWebpay({
            buyOrder: "MS-TEST-1",
            sessionId: "ses-1",
            amount: 10,
            returnUrl: "http://localhost:3000/pagos/webpay/retorno",
            cliente: { async create() { return { token: "t", url: "u" }; } }
        }),
        /monto/i
    );

    const resultado = await crearTransaccionWebpay({
        buyOrder: "MS-TEST-1",
        sessionId: "ses-1",
        amount: 5000,
        returnUrl: "http://localhost:3000/pagos/webpay/retorno",
        cliente: {
            async create(buyOrder, sessionId, amount, returnUrl) {
                assert.equal(buyOrder, "MS-TEST-1");
                assert.equal(amount, 5000);
                assert.equal(returnUrl, "http://localhost:3000/pagos/webpay/retorno");
                return { token: "token_ws_123", url: "https://webpay3gint.transbank.cl/webpayserver/initTransaction" };
            }
        }
    });
    assert.equal(resultado.token, "token_ws_123");
});

test("confirmarTransaccionWebpay valida estado AUTHORIZED, response_code 0 y coincidencia de monto y orden", async () => {
    const ok = await confirmarTransaccionWebpay("tok_webpay_0001", {
        montoEsperado: 5000,
        buyOrderEsperado: "MS-1",
        cliente: {
            async commit() {
                return {
                    status: "AUTHORIZED",
                    response_code: 0,
                    amount: 5000,
                    buy_order: "MS-1",
                    authorization_code: "1213",
                    payment_type_code: "VD",
                    installments_number: 0,
                    card_detail: { card_number: "6623" },
                    vci: "TSY",
                    transaction_date: "2026-12-10T18:00:00.000Z"
                };
            }
        }
    });
    assert.equal(ok.autorizado, true);
    assert.equal(ok.datosBd.authorization_code, "1213");
    assert.equal(ok.datosBd.card_last4, "6623");

    const montoDistinto = await confirmarTransaccionWebpay("tok_webpay_0002", {
        montoEsperado: 5000,
        buyOrderEsperado: "MS-1",
        cliente: {
            async commit() {
                return { status: "AUTHORIZED", response_code: 0, amount: 1000, buy_order: "MS-1" };
            }
        }
    });
    assert.equal(montoDistinto.autorizado, false);
    assert.equal(montoDistinto.montoCoincide, false);
});

test("reembolsarTransaccionWebpay acepta REVERSED y NULLIFIED con response_code 0", async () => {
    const reversed = await reembolsarTransaccionWebpay("tok_webpay_0001", 5000, {
        cliente: { async refund() { return { type: "REVERSED" }; } }
    });
    assert.equal(reversed.reembolsado, true);
    assert.equal(reversed.tipo, "REVERSED");

    const nullified = await reembolsarTransaccionWebpay("tok_webpay_0002", 5000, {
        cliente: { async refund() { return { type: "NULLIFIED", response_code: 0, authorization_code: "9988" }; } }
    });
    assert.equal(nullified.reembolsado, true);
    assert.equal(nullified.codigo, "9988");
});
