/** @odoo-module */
/**
 * Meetr, fidelite en caisse : la fenetre Meetr.
 *
 * Ecrite en HTML simple, sans composant OWL : Odoo 19 tourne sous OWL 2,
 * Odoo 20 sous OWL 3, dont l'ecriture des composants n'est plus la meme. Une
 * fenetre en HTML simple marche dans les deux, et dans les suivantes, avec
 * les styles de la caisse (Bootstrap).
 *
 * Les textes venus de Meetr (prenom, libelle d'une recompense) passent
 * toujours par textContent, jamais par innerHTML.
 */

/** Cree un element : el("p", { class: "x", onclick: f }, "texte", autreElement). */
export function el(balise, attributs = {}, ...enfants) {
    const noeud = document.createElement(balise);
    for (const [cle, valeur] of Object.entries(attributs || {})) {
        if (valeur === null || valeur === undefined || valeur === false) {
            continue;
        }
        if (cle === "class") {
            noeud.className = valeur;
        } else if (cle.startsWith("on") && typeof valeur === "function") {
            noeud.addEventListener(cle.slice(2), valeur);
        } else if (cle === "value") {
            noeud.value = valeur;
        } else if (valeur === true) {
            noeud.setAttribute(cle, "");
        } else {
            noeud.setAttribute(cle, String(valeur));
        }
    }
    for (const enfant of enfants.flat(Infinity)) {
        if (enfant === null || enfant === undefined || enfant === false) {
            continue;
        }
        noeud.append(enfant instanceof Node ? enfant : document.createTextNode(String(enfant)));
    }
    return noeud;
}

const LOGO = "/meetr_caisse/static/description/icon.png";

export class Fenetre {
    constructor({ surFermeture = null } = {}) {
        this.surFermeture = surFermeture;
        this.titre = el("h2", { class: "o_meetr_titre", id: "o_meetr_titre" });
        this.corps = el("div", { class: "o_meetr_corps" });
        this.zoneErreur = el("div", { class: "o_meetr_erreur", role: "alert", hidden: true });
        this.actions = el("div", { class: "o_meetr_actions" });
        this.pied = el("div", { class: "o_meetr_pied" });
        const fermer = el(
            "button",
            { type: "button", class: "o_meetr_fermer", "aria-label": "Fermer", title: "Fermer", onclick: () => this.fermer() },
            "×"
        );
        this.boite = el(
            "div",
            { class: "o_meetr_boite" },
            el(
                "div",
                { class: "o_meetr_tete" },
                el("img", { class: "o_meetr_logo", src: LOGO, alt: "" }),
                this.titre,
                fermer
            ),
            this.corps,
            this.zoneErreur,
            this.actions,
            this.pied
        );
        this.racine = el(
            "div",
            { class: "o_meetr_fond", role: "dialog", "aria-modal": "true", "aria-labelledby": "o_meetr_titre" },
            this.boite
        );
        // Ce qui est tape dans la fenetre reste dans la fenetre : le pave
        // numerique de la caisse ne doit pas changer la quantite d'une ligne,
        // ni un raccourci d'Odoo se declencher. Une douchette qui « tape » un
        // QR alors que le champ n'a pas le focus le retrouve.
        const garder = (ev) => {
            if (ev.type === "keydown") {
                if (ev.key === "Escape") {
                    ev.preventDefault();
                    this.fermer();
                } else if (
                    ev.key.length === 1 &&
                    !ev.ctrlKey &&
                    !ev.metaKey &&
                    !ev.altKey &&
                    !estChamp(ev.target) &&
                    // La barre d'espace sur un bouton le touche : on la laisse faire.
                    !(ev.key === " " && ev.target?.tagName === "BUTTON")
                ) {
                    this.racine.querySelector("[data-scan]")?.focus();
                }
            }
            ev.stopPropagation();
        };
        for (const type of ["keydown", "keyup", "keypress"]) {
            this.racine.addEventListener(type, garder);
        }
        document.body.append(this.racine);
    }

    get ouverte() {
        return this.racine.isConnected;
    }

    /**
     * Affiche un ecran.
     * @param {object} e
     * @param {string} e.titre
     * @param {Array} e.corps  elements
     * @param {Array} [e.actions] { libelle, action, principal, danger, desactive }
     * @param {Array} [e.pied] elements
     */
    ecran({ titre, corps = [], actions = [], pied = [] }) {
        this.quitterEcran();
        this.titre.textContent = titre || "Meetr";
        this.corps.replaceChildren(...corps.flat(Infinity).filter(Boolean));
        this.erreur(null);
        this.actions.replaceChildren(
            ...actions.filter(Boolean).map((a) =>
                el(
                    "button",
                    {
                        type: "button",
                        class: `btn btn-lg ${a.principal ? "btn-primary" : a.danger ? "btn-outline-danger" : "btn-secondary"}`,
                        disabled: a.desactive || false,
                        title: a.titre || null,
                        onclick: () => a.action?.(),
                    },
                    a.libelle
                )
            )
        );
        this.pied.replaceChildren(...pied.flat(Infinity).filter(Boolean));
        this.pied.hidden = !this.pied.childNodes.length;
        this.boite.scrollTop = 0;
        const focus = this.corps.querySelector("[data-focus]") || this.actions.querySelector(".btn-primary");
        setTimeout(() => focus?.focus(), 0);
    }

    erreur(message) {
        this.zoneErreur.textContent = message || "";
        this.zoneErreur.hidden = !message;
        if (message) {
            this.zoneErreur.scrollIntoView?.({ block: "nearest" });
        }
    }

    /** Pendant un appel a Meetr : boutons et champs bloques. */
    occupe(oui) {
        this.boite.classList.toggle("o_meetr_occupe", !!oui);
        for (const n of this.boite.querySelectorAll("button, input, select, textarea")) {
            if (n.classList.contains("o_meetr_fermer")) {
                continue;
            }
            if (oui) {
                n.dataset.meetrEtait = n.disabled ? "1" : "0";
                n.disabled = true;
            } else if (n.dataset.meetrEtait !== undefined) {
                n.disabled = n.dataset.meetrEtait === "1";
                delete n.dataset.meetrEtait;
            }
        }
    }

    /**
     * Ce que l'ecran affiche doit arreter en partant (la camera) : un ecran
     * le range dans aQuitter, il est appele au changement d'ecran et a la
     * fermeture de la fenetre.
     */
    quitterEcran() {
        const action = this.aQuitter;
        this.aQuitter = null;
        try {
            action?.();
        } catch (e) {
            console.warn("Meetr", e);
        }
    }

    fermer() {
        if (!this.ouverte) {
            return;
        }
        this.quitterEcran();
        this.racine.remove();
        this.surFermeture?.();
    }
}

function estChamp(cible) {
    return !!cible && (cible.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(cible.tagName));
}
