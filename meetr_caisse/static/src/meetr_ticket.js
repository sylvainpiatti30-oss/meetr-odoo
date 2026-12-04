/** @odoo-module */
/**
 * Meetr, Odoo 20 : le prenom et le solde du client Meetr sur le ticket de
 * caisse. Odoo 20 dessine le ticket avec un gabarit du serveur
 * (point_of_sale.pos_order_receipt, complete par data/meetr_ticket.xml) et
 * les donnees de getOrderReceiptData : on y ajoute « meetr ». L'impression
 * attend la reponse de Meetr 2,5 s au plus, puis part sans le solde.
 */
import { patch } from "@web/core/utils/patch";
import { PosTicketPrinterPlugin } from "@point_of_sale/app/plugins/pos_ticket_printer_plugin";
import { Tickets } from "@meetr_caisse/meetr_api";
import { caisseMeetr } from "@meetr_caisse/meetr_caisse";

patch(PosTicketPrinterPlugin.prototype, {
    getOrderReceiptData(order) {
        const data = super.getOrderReceiptData(...arguments);
        try {
            const ticket = Tickets.lire(order?.uuid);
            if (ticket && data) {
                data.meetr = { prenom: ticket.prenom, lignes: ticket.lignes };
            }
        } catch (e) {
            console.warn("Meetr", e);
        }
        return data;
    },
    async printOrderReceipt(options = {}) {
        try {
            await caisseMeetr()?.attendreTicket(options.order);
        } catch (e) {
            console.warn("Meetr", e);
        }
        return await super.printOrderReceipt(...arguments);
    },
});
