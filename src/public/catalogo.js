(() => {
    const catalogoSection = document.getElementById("catalogo-actividades");
    if (!catalogoSection || catalogoSection.dataset.filtersBound === "true") return;
    catalogoSection.dataset.filtersBound = "true";

    async function actualizarCatalogo(url) {
        const filtroEnFoco = document.activeElement?.matches("a[data-catalog-filter]")
            && catalogoSection.contains(document.activeElement);
        const response = await fetch(url, {
            headers: { "X-Requested-With": "XMLHttpRequest" }
        });
        if (!response.ok) throw new Error("No se pudo actualizar la cartelera.");

        const html = await response.text();
        const documento = new DOMParser().parseFromString(html, "text/html");
        const catalogoActualizado = documento.getElementById("catalogo-actividades");
        if (!catalogoActualizado) throw new Error("La respuesta no contiene la cartelera.");

        if (catalogoActualizado.dataset.mode) {
            catalogoSection.dataset.mode = catalogoActualizado.dataset.mode;
        }
        catalogoSection.innerHTML = catalogoActualizado.innerHTML;
        const filtroActivo = catalogoSection.querySelector('a[data-catalog-filter][aria-current="page"]');
        if (filtroEnFoco) filtroActivo?.focus({ preventScroll: true });
        const total = catalogoSection.querySelectorAll("article[data-categoria]").length;
        const categoria = filtroActivo?.textContent.trim() || "Cartelera";
        const status = document.getElementById("catalogo-status");
        if (status) {
            status.textContent = `${categoria}: ${total} ${total === 1 ? "actividad" : "actividades"}`;
        }
        window.MuniSportMaps?.renderActivityMap();
    }

    async function manejarFavorito(form) {
        if (!form) return;
        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn && submitBtn.disabled) return;
        if (submitBtn) submitBtn.disabled = true;

        // Se usa getAttribute('action') porque form.action colisiona con <input name="action">
        const actionUrl = form.getAttribute("action");
        if (!actionUrl) {
            if (submitBtn) submitBtn.disabled = false;
            return;
        }

        try {
            const formData = new FormData(form);
            const response = await fetch(actionUrl, {
                method: "POST",
                body: new URLSearchParams(formData),
                headers: {
                    "X-Requested-With": "XMLHttpRequest",
                    "Accept": "application/json"
                }
            });

            if (response.status === 401 || response.status === 403) {
                const data = await response.json().catch(() => ({}));
                window.location.assign(data.redirect || "/login?expired=1");
                return;
            }

            if (!response.ok) {
                throw new Error("No se pudo actualizar el favorito.");
            }

            const data = await response.json();
            if (!data.ok) {
                throw new Error(data.error || "Error al actualizar favorito.");
            }

            const isFavoritosView = catalogoSection.dataset.mode === "favorites";
            const actionInput = form.querySelector('input[name="action"]');
            const svg = form.querySelector("svg");

            if (data.action === "removed") {
                if (isFavoritosView) {
                    const article = form.closest("article");
                    if (article) {
                        article.style.transition = "opacity 0.25s ease, transform 0.25s ease";
                        article.style.opacity = "0";
                        article.style.transform = "scale(0.98)";
                        setTimeout(() => {
                            article.remove();
                            const remaining = catalogoSection.querySelectorAll("article");
                            if (remaining.length === 0) {
                                actualizarCatalogo(window.location.href).catch(() => {});
                            }
                        }, 250);
                    }
                } else {
                    if (actionInput) actionInput.value = "add";
                    if (submitBtn) {
                        const actividadTitulo = submitBtn.getAttribute("aria-label")?.replace(/^(Quitar de|Guardar en) favoritos:\s*/, "") || "";
                        submitBtn.setAttribute("aria-label", `Guardar en favoritos${actividadTitulo ? ': ' + actividadTitulo : ''}`);
                        submitBtn.setAttribute("title", "Guardar en favoritos");
                        submitBtn.setAttribute("aria-pressed", "false");
                    }
                    if (svg) {
                        svg.classList.remove("fill-muni-red-dark", "text-muni-red-dark");
                        svg.setAttribute("fill", "none");
                    }
                }
            } else if (data.action === "added") {
                if (actionInput) actionInput.value = "remove";
                if (submitBtn) {
                    const actividadTitulo = submitBtn.getAttribute("aria-label")?.replace(/^(Quitar de|Guardar en) favoritos:\s*/, "") || "";
                    submitBtn.setAttribute("aria-label", `Quitar de favoritos${actividadTitulo ? ': ' + actividadTitulo : ''}`);
                    submitBtn.setAttribute("title", "Quitar de favoritos");
                    submitBtn.setAttribute("aria-pressed", "true");
                }
                if (svg) {
                    svg.classList.add("fill-muni-red-dark", "text-muni-red-dark");
                    svg.setAttribute("fill", "currentColor");
                }
            }
        } catch (error) {
            console.error("Error al actualizar favorito:", error);
            let alertBox = catalogoSection.querySelector("[data-favorite-alert]");
            if (!alertBox) {
                alertBox = document.createElement("div");
                alertBox.dataset.favoriteAlert = "true";
                alertBox.className = "mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900";
                catalogoSection.prepend(alertBox);
            }
            alertBox.textContent = "No se pudo actualizar el favorito en este momento. Inténtalo nuevamente.";
            setTimeout(() => {
                alertBox?.remove();
            }, 4000);
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    }

    catalogoSection.addEventListener("click", async (event) => {
        const favButton = event.target.closest("button[data-favorite-button]");
        if (favButton && catalogoSection.contains(favButton)) {
            event.preventDefault();
            event.stopPropagation();
            const form = favButton.closest("form[data-favorite-form]");
            await manejarFavorito(form);
            return;
        }

        const enlace = event.target.closest("a[data-catalog-filter]");
        if (!enlace || !catalogoSection.contains(enlace)) return;

        const destino = new URL(enlace.href, window.location.href);
        if (destino.origin !== window.location.origin) return;
        event.preventDefault();
        if (destino.pathname === window.location.pathname && destino.search === window.location.search) return;

        try {
            await actualizarCatalogo(destino.href);
            window.history.pushState({}, "", `${destino.pathname}${destino.search}`);
        } catch (error) {
            window.location.assign(destino.href);
        }
    });

    catalogoSection.addEventListener("submit", async (event) => {
        const form = event.target.closest("form[data-favorite-form]");
        if (!form || !catalogoSection.contains(form)) return;
        event.preventDefault();
        event.stopPropagation();
        await manejarFavorito(form);
    });

    window.addEventListener("popstate", async () => {
        try {
            await actualizarCatalogo(window.location.href);
        } catch (error) {
            window.location.reload();
        }
    });
})();
