/** @odoo-module */
/**
 * Meetr, fidelite en caisse : les remises sur le ticket.
 *
 * Toute recompense Meetr devient une ou plusieurs lignes de l'article
 * « Remise fidelite Meetr » (cree par le module, code MEETR-REMISE), ajoutees
 * AVANT le paiement : un ticket valide n'est jamais modifie.
 *
 * Le calcul est celui de la remise globale d'Odoo (module pos_discount) :
 * une ligne par groupe de taxes, au prorata des articles, montants de TVA
 * fixes exactement. La TVA de la vente baisse donc avec la remise, comme
 * pour toute reduction de prix. Les memes fonctions existent dans Odoo 19 et
 * Odoo 20 (« fixed » pour un montant, « percent » pour un pourcentage).
 *
 *  - un article offert : montant de cet article, calcule sur sa seule ligne,
 *    donc avec son taux de TVA ;
 *  - une cagnotte ou une recompense en euros : montant sur toute la vente ;
 *  - une carte a remise : pourcentage de toute la vente, recalcule quand le
 *    panier change.
 */
import { accountTaxHelpers } from "@account/helpers/account_tax";
import { arrondi } from "@meetr_caisse/meetr_api";

export const CODE_PRODUIT = "MEETR-REMISE";

export function produitRemise(pos) {
    return pos.models["product.product"].find((p) => p.default_code === CODE_PRODUIT) || null;
}

/**
 * L'article de remise, charge a la demande si la caisse ne montre que
 * certaines categories (il n'en a aucune).
 */
export async function chargerProduitRemise(pos) {
    let produit = produitRemise(pos);
    if (!produit) {
        try {
            await pos.loadNewProducts([["default_code", "=", CODE_PRODUIT]]);
        } catch {
            // Hors ligne : on dira plus bas que l'article manque.
        }
        produit = produitRemise(pos);
    }
    if (!produit) {
        throw new Error(
            "L'article « Remise fidélité Meetr » est introuvable. Réinstallez le module Meetr, ou vérifiez qu'il est disponible en point de vente."
        );
    }
    return produit;
}

export function estLigneMeetr(ligne) {
    return ligne?.product_id?.default_code === CODE_PRODUIT;
}

/** Les articles vendus : ni les remises Meetr, ni le pourboire, ni les frais de service. */
export function lignesAchat(order) {
    return (order?.lines || []).filter(
        (l) => !estLigneMeetr(l) && !l.isTipLine?.() && !l.isServiceFeeLine?.()
    );
}

/** Total TTC des articles vendus, remises Meetr deja posees non comprises. */
export function totalAchats(order) {
    return arrondi(lignesAchat(order).reduce((somme, l) => somme + (l.priceIncl || 0), 0));
}

/** Total TTC des remises Meetr deja sur la vente (negatif). */
export function totalRemisesMeetr(order) {
    return arrondi(
        (order?.lines || []).filter(estLigneMeetr).reduce((somme, l) => somme + (l.priceIncl || 0), 0)
    );
}

/** Prix TTC d'une unite d'une ligne, remise de ligne comprise. */
export function prixUnitaire(ligne) {
    const qte = ligne.getQuantity ? ligne.getQuantity() : ligne.qty;
    return qte ? arrondi((ligne.priceIncl || 0) / qte) : 0;
}

const cleTaxes = (taxes) =>
    [...(taxes || [])]
        .map((t) => t.id)
        .sort((a, b) => a - b)
        .join("_");

/**
 * Pose (ou met a jour) les lignes d'une remise Meetr.
 *
 * @param {object} p
 * @param {"fixed"|"percent"} p.type
 * @param {number} p.valeur  euros TTC ou pourcentage
 * @param {Array} [p.base]   lignes sur lesquelles porte la remise (toute la vente par defaut)
 * @param {string} p.libelle nom de la ligne sur le ticket
 * @param {Array} [p.existantes] lignes Meetr de cette remise deja sur la vente, reprises
 *        telles quelles si rien ne change (pas de boucle avec le suivi du panier)
 * @param {string} p.cle     cle de calcul propre a cette remise : Odoo arrondit la TVA par
 *        cle, une cle a part garde le total de chaque remise exact au centime
 * @returns {Promise<Array>} les lignes de la remise
 */
export async function poserRemise(pos, order, { type, valeur, base, libelle, cle, existantes = [] }) {
    const produit = await chargerProduitRemise(pos);
    const lignesBase = (base || lignesAchat(order)).filter(
        (l) => !estLigneMeetr(l) && order.lines.includes(l)
    );
    const parTaxes = new Map(existantes.map((l) => [cleTaxes(l.tax_ids), l]));

    let cibles = [];
    if (lignesBase.length && valeur > 0) {
        const baseLines = lignesBase.map((ligne) =>
            accountTaxHelpers.prepare_base_line_for_taxes_computation(
                ligne,
                ligne.prepareBaseLineForTaxesComputationExtraValues()
            )
        );
        accountTaxHelpers.add_tax_details_in_base_lines(baseLines, order.company_id);
        accountTaxHelpers.round_base_lines_tax_details(baseLines, order.company_id);
        cibles = accountTaxHelpers.prepare_global_discount_lines(
            baseLines,
            order.company_id,
            type,
            valeur,
            {
                computation_key: cle || "meetr",
                grouping_function: () => ({
                    grouping_key: { product_id: produit },
                    raw_grouping_key: { product_id: produit.id },
                }),
            }
        );
    }

    const avant = order.getSelectedOrderline?.();
    const resultat = [];
    for (const baseLine of cibles) {
        const extra = accountTaxHelpers.export_base_line_extra_tax_data(baseLine);
        const taxes = cleTaxes(baseLine.tax_ids);
        const existante = parTaxes.get(taxes);
        if (existante) {
            parTaxes.delete(taxes);
            const memePrix = Math.abs((existante.price_unit || 0) - baseLine.price_unit) < 1e-9;
            if (!memePrix || JSON.stringify(existante.extra_tax_data) !== JSON.stringify(extra)) {
                existante.extra_tax_data = extra;
                existante.price_unit = baseLine.price_unit;
            }
            if (existante.full_product_name !== libelle) {
                existante.full_product_name = libelle;
            }
            marquerPrixCalcule(existante);
            resultat.push(existante);
            continue;
        }
        const ligne = await pos.addLineToOrder(
            {
                product_id: baseLine.product_id,
                product_tmpl_id: baseLine.product_id.product_tmpl_id,
                price_unit: baseLine.price_unit,
                qty: baseLine.quantity,
                tax_ids: [["link", ...baseLine.tax_ids]],
                extra_tax_data: extra,
            },
            order,
            { force: true },
            false
        );
        if (ligne) {
            ligne.full_product_name = libelle;
            marquerPrixCalcule(ligne);
            resultat.push(ligne);
        }
    }
    for (const reste of parTaxes.values()) {
        reste.delete();
    }
    // La caisse selectionne chaque ligne ajoutee : on rend la main sur la
    // ligne d'avant, pour que le pave numerique ne modifie pas la remise.
    if (avant && order.lines.includes(avant) && !estLigneMeetr(avant)) {
        order.selectOrderline?.(avant);
    }
    return resultat;
}

/**
 * Prix calcule par Meetr, pas saisi par le caissier. Odoo marque « manual »
 * toute ligne creee avec un prix : en France, le module de certification
 * (l10n_fr_pos_cert) imprime alors « Ancien prix unitaire 0,00 € » sous la
 * remise (essai Odoo Online du 2026-12-05). « automatic » est la valeur
 * d'Odoo pour un prix pose par un programme (frais de service, retours) :
 * jamais recalcule (seul « original » l'est), jamais affiche comme modifie.
 */
function marquerPrixCalcule(ligne) {
    if (ligne.price_type !== "automatic") {
        ligne.price_type = "automatic";
    }
}

export function retirerLignes(lignes) {
    for (const ligne of lignes) {
        ligne.delete();
    }
}
