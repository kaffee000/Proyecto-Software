(() => {
    const checkboxPago = document.getElementById("requierePago");
    const bloqueMonto = document.getElementById("bloqueMontoCuota");
    const inputMonto = document.getElementById("montoCuota");
    if (checkboxPago && bloqueMonto && inputMonto) {
        const sincronizar = () => {
            const activo = checkboxPago.checked;
            bloqueMonto.classList.toggle("hidden", !activo);
            inputMonto.disabled = !activo;
            inputMonto.required = activo;
            if (!activo) inputMonto.value = "";
        };
        checkboxPago.addEventListener("change", sincronizar);
        sincronizar();
    }

    document.querySelectorAll("form[data-single-submit]").forEach((form) => {
        form.addEventListener("submit", () => {
            const btn = form.querySelector('button[type="submit"]');
            if (btn) btn.disabled = true;
        });
    });

    const enviarRedireccionWebpay = () => {
        const form = document.getElementById("webpay-redirect-form");
        if (form) form.submit();
    };
    if (document.readyState === "loading") {
        window.addEventListener("DOMContentLoaded", enviarRedireccionWebpay);
    } else {
        enviarRedireccionWebpay();
    }

    document.querySelectorAll("form[data-demo-contact-form]").forEach((form) => {
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            document.getElementById("contactFeedback")?.classList.remove("hidden");
        });
    });
})();
