/** @odoo-module */
/**
 * Meetr, Odoo 19 : le prenom et le solde du client Meetr sur le ticket de
 * caisse (gabarit meetr_ticket.xml, sous le total). Le ticket affiche a
 * l'ecran se redessine des que Meetr repond ; l'impression attend cette
 * reponse 2,5 s au plus, puis part sans le solde.
 */
import { patch } from "@web/core/utils/patch";
import { reactive, useState } from "@odoo/owl";
import { OrderReceipt } from "@point_of_sale/app/screens/receipt_screen/receipt/order_receipt";
import { PosStore } from "@point_of_sale/app/services/pos_store";
import { Tickets } from "@meetr_caisse/meetr_api";
import { caisseMeetr } from "@meetr_caisse/meetr_caisse";

const vu = reactive({ n: 0 });
Tickets.surChangement = () => {
    vu.n++;
};

patch(OrderReceipt.prototype, {
    setup() {
        super.setup(...arguments);
        this.meetrVu = useState(vu);
    },
    /** { prenom, lignes } du client Meetr de cette vente, ou null. */
    get ticketMeetr() {
        try {
            if (this.meetrVu.n < 0) {
                return null;
            }
            return Tickets.lire(this.props.order?.uuid);
        } catch {
            return null;
        }
    },
});

patch(PosStore.prototype, {
    async printReceipt(options = {}) {
        try {
            await caisseMeetr()?.attendreTicket(options.order || this.getOrder());
        } catch (e) {
            console.warn("Meetr", e);
        }
        return await super.printReceipt(...arguments);
    },
});
