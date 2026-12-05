/** @odoo-module */
/**
 * Meetr, fidelite en caisse : les branchements dans la caisse Odoo.
 *
 * Seuls points de contact avec le code d'Odoo, les memes en 19 et en 20 :
 *  - la caisse (PosStore) demarre Meetr et cache l'article de remise de la
 *    grille des produits ;
 *  - le bouton « Meetr » de l'ecran de vente (gabarit propre a chaque
 *    version, dans meetr_bouton.xml) ;
 *  - la douchette, ou la caméra de la caisse sur tablette : un QR client
 *    Meetr (« MEETR:ABCD1234 ») ouvre sa fiche au lieu de chercher un produit ;
 *  - l'encaissement : une fois la vente payee, le passage part a Meetr,
 *    AVANT l'impression automatique du ticket (afterOrderValidation), pour
 *    que le ticket porte le solde du client (meetr_ticket.js, propre a
 *    chaque version : l'impression du ticket a change entre 19 et 20) ;
 *  - le nom des lignes de remise (« Meetr : 1 café offert ») a l'ecran, sur
 *    le ticket, et apres un rechargement de la page ;
 *  - la vente (PosOrder, 1.1.4) : une remise Meetr ne compte ni dans le
 *    « Nombre total d'articles » du ticket, ni dans le total des remises
 *    d'Odoo ;
 *  - l'ecran de veille (SaverScreen, 1.1.5) et l'ecran de connexion
 *    (LoginScreen, 1.1.4) : la caisse verrouillee ferme la fenetre Meetr.
 *
 * Une erreur de Meetr ne doit jamais bloquer la caisse : chaque branchement
 * rend la main a Odoo quoi qu'il arrive.
 */
import { patch } from "@web/core/utils/patch";
import { ControlButtons } from "@point_of_sale/app/screens/product_screen/control_buttons/control_buttons";
import { PosStore } from "@point_of_sale/app/services/pos_store";
import { PosOrderline } from "@point_of_sale/app/models/pos_order_line";
import { PosOrder } from "@point_of_sale/app/models/pos_order";
import { LoginScreen } from "@point_of_sale/app/screens/login_screen/login_screen";
import { SaverScreen } from "@point_of_sale/app/screens/saver_screen/saver_screen";
import { BarcodeReader } from "@point_of_sale/app/services/barcode_reader_service";
import OrderPaymentValidation from "@point_of_sale/app/utils/order_payment_validation";
import { codeDuQr } from "@meetr_caisse/meetr_api";
import { estLigneMeetr, produitRemise } from "@meetr_caisse/meetr_remises";
import { MeetrCaisse } from "@meetr_caisse/meetr_parcours";

/** La caisse ouverte dans cet onglet (une seule). */
let caisse = null;

/** Pour meetr_ticket.js : la caisse Meetr de cet onglet, ou null. */
export function caisseMeetr() {
    return caisse;
}

patch(PosStore.prototype, {
    async setup() {
        await super.setup(...arguments);
        try {
            caisse = this.meetr = new MeetrCaisse(this);
            this.meetr.demarrer();
        } catch (e) {
            console.error("Meetr : démarrage impossible", e);
        }
    },

    getExcludedProductIds() {
        const exclus = super.getExcludedProductIds(...arguments);
        try {
            const tmpl = produitRemise(this)?.product_tmpl_id?.id;
            if (tmpl && !exclus.includes(tmpl)) {
                exclus.push(tmpl);
            }
        } catch {
            // Rien a cacher.
        }
        return exclus;
    },
});

patch(ControlButtons.prototype, {
    clickMeetr() {
        if (!this.pos.meetr) {
            this.pos.notification?.add("Le module Meetr n'a pas pu démarrer dans cette caisse. Rechargez la page.", {
                title: "Meetr",
                type: "danger",
            });
            return;
        }
        this.pos.meetr.ouvrir();
    },
    get libelleMeetr() {
        try {
            return this.pos.meetr?.libelleBouton(this.pos.getOrder()) || "Meetr";
        } catch {
            return "Meetr";
        }
    },
});

patch(BarcodeReader.prototype, {
    async _scan(code) {
        const client = caisse && typeof code === "string" ? codeDuQr(code) : null;
        if (client) {
            try {
                caisse.surQr(client);
            } catch (e) {
                console.error("Meetr", e);
            }
            return;
        }
        return super._scan(...arguments);
    },
});

patch(OrderPaymentValidation.prototype, {
    /**
     * Vente enregistree, juste avant qu'Odoo imprime le ticket : le passage
     * part a Meetr maintenant, l'impression attend sa reponse (2,5 s au plus).
     */
    async afterOrderValidation() {
        try {
            if (caisse && this.order && this.order.state !== "draft") {
                caisse.apresEncaissement(this.order);
            }
        } catch (e) {
            console.error("Meetr : passage non envoyé", e);
        }
        return await super.afterOrderValidation(...arguments);
    },

    async finalizeValidation() {
        const order = this.order;
        try {
            return await super.finalizeValidation(...arguments);
        } finally {
            try {
                if (caisse && order && order.state !== "draft") {
                    caisse.apresEncaissement(order);
                }
            } catch (e) {
                console.error("Meetr : passage non envoyé", e);
            }
        }
    },
});

patch(PosOrder.prototype, {
    /** « Nombre total d'articles » du ticket (Odoo 20) : une remise Meetr n'est pas un article. */
    _isItemCountExcludedLine(line) {
        return super._isItemCountExcludedLine?.(...arguments) || estLigneMeetr(line);
    },
    /** Total des remises d'Odoo : celles de Meetr restent a part, comme avant la 1.1.4. */
    _getIgnoredProductIdsTotalDiscount() {
        const ids = super._getIgnoredProductIdsTotalDiscount(...arguments);
        try {
            const id = caisse ? produitRemise(caisse.pos)?.id : null;
            return id && !ids.includes(id) ? [...ids, id] : ids;
        } catch {
            return ids;
        }
    },
});

/** Caisse verrouillee : la fenetre Meetr (cagnotte, nom du client) ne reste pas a l'ecran. */
function fermerFenetreMeetr() {
    try {
        caisse?.fenetre?.fermer();
    } catch (e) {
        console.error("Meetr", e);
    }
}

patch(LoginScreen.prototype, {
    setup() {
        super.setup(...arguments);
        fermerFenetreMeetr();
    },
});

/**
 * Ecran de veille (1.1.5) : apres 3 minutes sans geste, Odoo oublie le
 * caissier et passe par lui AVANT l'ecran de connexion. La 1.1.4 ne fermait
 * la fenetre qu'a la connexion : elle restait sur la veille (essai Odoo
 * Online du 2026-12-05). Odoo y ferme ses propres fenetres, pas la notre.
 */
patch(SaverScreen.prototype, {
    setup() {
        super.setup(...arguments);
        fermerFenetreMeetr();
    },
});

patch(PosOrderline.prototype, {
    /** Le nom pose par Meetr reste, meme quand Odoo recharge la ligne. */
    setFullProductName() {
        if (estLigneMeetr(this) && this.full_product_name && this.full_product_name !== this.product_id?.display_name) {
            return;
        }
        return super.setFullProductName(...arguments);
    },
    get orderDisplayProductName() {
        const nom = super.orderDisplayProductName;
        if (estLigneMeetr(this) && this.full_product_name) {
            return { ...nom, name: this.full_product_name, attributeString: "" };
        }
        return nom;
    },
});
