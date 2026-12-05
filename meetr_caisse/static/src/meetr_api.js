/** @odoo-module */
/**
 * Meetr, fidelite en caisse : echanges avec Meetr et memoire de la caisse.
 *
 * Aucun lien avec la version d'Odoo : ce fichier est le meme pour Odoo 19
 * et Odoo 20.
 *
 * La caisse parle a Meetr avec SA cle (« mcai_... »), recue une seule fois en
 * echange du code affiche dans Meetr (tableau de bord, case « Ma caisse »). Odoo Online
 * n'accepte pas de module Python : pas de champ de reglage cote serveur, la
 * cle reste donc dans ce navigateur. Chaque appareil de caisse se relie
 * lui-meme et apparait a part dans Meetr, ou on peut le couper.
 *
 * Jamais de cookie vers Meetr (credentials: "omit") : seule la cle compte.
 */

export const API_MEETR = "https://api.meetr.fr/api/v1";

/**
 * Essais sur le PC uniquement : un Meetr local en http://localhost ou
 * http://127.0.0.1. Toute autre valeur est ignoree, la caisse ne parle
 * jamais a une autre adresse que Meetr.
 */
const CLE_API_LOCALE = "meetr_caisse_api";

function lire(cle) {
    try {
        const brut = window.localStorage.getItem(cle);
        return brut ? JSON.parse(brut) : null;
    } catch {
        return null;
    }
}

function ecrire(cle, valeur) {
    try {
        window.localStorage.setItem(cle, JSON.stringify(valeur));
        return true;
    } catch {
        return false;
    }
}

function effacer(cle) {
    try {
        window.localStorage.removeItem(cle);
    } catch {
        // Stockage bloque : rien a effacer.
    }
}

export function adresseApi() {
    try {
        const locale = window.localStorage.getItem(CLE_API_LOCALE);
        if (locale && /^http:\/\/(localhost|127\.0\.0\.1)(:\d{2,5})?\/api\/v1$/.test(locale)) {
            return locale;
        }
    } catch {
        // Stockage bloque : adresse de Meetr.
    }
    return API_MEETR;
}

export class ErreurMeetr extends Error {
    constructor(message, statut = 0, donnees = null) {
        super(message);
        this.name = "ErreurMeetr";
        this.statut = statut;
        this.donnees = donnees;
        this.raison = donnees?.reason || null;
    }

    /** Meetr n'a pas repondu (reseau coupe, delai depasse) : on peut reessayer. */
    get injoignable() {
        return this.statut === 0;
    }
}

function messageErreur(statut, donnees) {
    if (statut === 422 && donnees?.errors && typeof donnees.errors === "object") {
        const premiere = Object.values(donnees.errors)[0];
        if (Array.isArray(premiere) && premiere[0]) {
            return String(premiere[0]);
        }
    }
    if (typeof donnees?.message === "string" && donnees.message) {
        return donnees.message;
    }
    if (statut === 429) {
        return "Trop de demandes en peu de temps. Patientez une minute.";
    }
    if (statut >= 500) {
        return "Meetr rencontre un problème. Réessayez dans un instant.";
    }
    return `Meetr a répondu avec le code ${statut}.`;
}

/**
 * Un appel a Meetr. Renvoie le JSON de la reponse, ou leve une ErreurMeetr
 * dont le message peut etre montre tel quel au caissier.
 */
export async function appeler(chemin, { methode = "GET", corps = null, cle = null, delai = 15000 } = {}) {
    const controle = new AbortController();
    const minuteur = setTimeout(() => controle.abort(), delai);
    const entetes = { Accept: "application/json" };
    if (corps) {
        entetes["Content-Type"] = "application/json";
    }
    if (cle) {
        entetes.Authorization = `Bearer ${cle}`;
    }
    let reponse;
    try {
        reponse = await fetch(adresseApi() + chemin, {
            method: methode,
            headers: entetes,
            body: corps ? JSON.stringify(corps) : undefined,
            signal: controle.signal,
            cache: "no-store",
            credentials: "omit",
        });
    } catch {
        throw new ErreurMeetr(
            navigator.onLine === false
                ? "Pas de connexion internet sur cette caisse."
                : "Meetr ne répond pas. Vérifiez la connexion internet, puis réessayez."
        );
    } finally {
        clearTimeout(minuteur);
    }
    let donnees = null;
    try {
        donnees = await reponse.json();
    } catch {
        donnees = null;
    }
    if (!reponse.ok) {
        throw new ErreurMeetr(messageErreur(reponse.status, donnees), reponse.status, donnees);
    }
    return donnees || {};
}

/** La liaison de cette caisse (une par caisse Odoo et par navigateur). */
export class Liaison {
    constructor(configId) {
        this.cle = `meetr_caisse:liaison:${configId}`;
    }
    lire() {
        const v = lire(this.cle);
        return v && typeof v.cle === "string" && v.cle.startsWith("mcai_") ? v : null;
    }
    ecrire(valeur) {
        return ecrire(this.cle, valeur);
    }
    effacer() {
        effacer(this.cle);
    }
}

/**
 * Ce que Meetr sait de la vente en cours (client, recompenses offertes,
 * remise appliquee), garde par vente pour survivre a un rechargement de la
 * page. Efface a l'encaissement, ou au bout de 7 jours.
 */
const PREFIXE_VENTE = "meetr_caisse:vente:";

export const Ventes = {
    lire(uuid) {
        return uuid ? lire(PREFIXE_VENTE + uuid) : null;
    },
    ecrire(uuid, etat) {
        if (uuid) {
            ecrire(PREFIXE_VENTE + uuid, { ...etat, maj: Date.now() });
        }
    },
    effacer(uuid) {
        if (uuid) {
            effacer(PREFIXE_VENTE + uuid);
        }
    },
    nettoyer(jours = 7) {
        nettoyerPrefixe(PREFIXE_VENTE, jours);
    },
};

/** Efface les entrees d'un prefixe plus vieilles que `jours`. */
function nettoyerPrefixe(prefixe, jours) {
    try {
        const limite = Date.now() - jours * 86400000;
        const cles = [];
        for (let i = 0; i < window.localStorage.length; i++) {
            const cle = window.localStorage.key(i);
            if (cle && cle.startsWith(prefixe)) {
                cles.push(cle);
            }
        }
        for (const cle of cles) {
            const v = lire(cle);
            if (!v || !v.maj || v.maj < limite) {
                effacer(cle);
            }
        }
    } catch {
        // Stockage bloque : rien a nettoyer.
    }
}

/**
 * Ce que le ticket de caisse dit de la fidelite du client : son prenom et
 * son solde apres l'achat ({ prenom, lignes }), lignes = null tant que Meetr
 * n'a pas repondu. Garde par vente 7 jours, pour une reimpression.
 * `surChangement` : le ticket affiche a l'ecran (Odoo 19) se redessine.
 */
const PREFIXE_TICKET = "meetr_caisse:ticket:";
const ticketsVus = new Map();

export const Tickets = {
    surChangement: null,
    lire(uuid) {
        if (!uuid) {
            return null;
        }
        if (!ticketsVus.has(uuid)) {
            const v = lire(PREFIXE_TICKET + uuid);
            if (!v || typeof v.prenom !== "string") {
                return null;
            }
            ticketsVus.set(uuid, v);
        }
        return ticketsVus.get(uuid);
    },
    ecrire(uuid, ticket) {
        if (!uuid) {
            return;
        }
        const v = { prenom: ticket.prenom, lignes: Array.isArray(ticket.lignes) ? ticket.lignes : null, maj: Date.now() };
        ticketsVus.set(uuid, v);
        ecrire(PREFIXE_TICKET + uuid, v);
        try {
            Tickets.surChangement?.();
        } catch {
            // L'ecran se mettra a jour au prochain affichage.
        }
    },
    nettoyer(jours = 7) {
        nettoyerPrefixe(PREFIXE_TICKET, jours);
    },
};

/**
 * Passages encaisses pas encore recus par Meetr (internet coupe au moment
 * de payer). Renvoyes ensuite avec la meme reference : Meetr ne compte
 * jamais deux fois la meme vente.
 */
export class FileAttente {
    constructor(configId) {
        this.cle = `meetr_caisse:file:${configId}`;
    }
    lire() {
        const v = lire(this.cle);
        return Array.isArray(v) ? v : [];
    }
    ecrire(liste) {
        if (liste.length) {
            ecrire(this.cle, liste);
        } else {
            effacer(this.cle);
        }
    }
    ajouter(element) {
        const liste = this.lire().filter((e) => e.reference !== element.reference);
        liste.push(element);
        this.ecrire(liste);
    }
    retirer(reference) {
        this.ecrire(this.lire().filter((e) => e.reference !== reference));
    }
    mettreAJour(reference, changements) {
        this.ecrire(this.lire().map((e) => (e.reference === reference ? { ...e, ...changements } : e)));
    }
}

/** « MEETR:ABCD1234 », « abcd 1234 », un lien : les 8 derniers caracteres, comme Meetr. */
export function codeClient(brut) {
    const propre = String(brut || "")
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
    const m = propre.match(/([A-Z0-9]{8})$/);
    return m ? m[1] : null;
}

/** Le QR d'un client Meetr, tel que la douchette le tape : « MEETR:ABCD1234 ». */
export function codeDuQr(brut) {
    const m = String(brut || "")
        .trim()
        .match(/^(?:MEETR|MC)\W?([A-Z0-9]{4}-?[A-Z0-9]{4})$/i);
    // Les comptes les plus anciens ont un code « XXXX-XXXX » : leur QR est
    // « MEETR:7HBW-HQU4 ». Meetr lit les deux formes, la caisse envoie 8 caracteres.
    return m ? m[1].replace("-", "").toUpperCase() : null;
}

export function codeAppairage(brut) {
    return String(brut || "")
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
}

const FORMAT_EUROS = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });

export function euros(montant) {
    return FORMAT_EUROS.format(Number(montant) || 0);
}

export function centimesEnEuros(centimes) {
    return euros((Number(centimes) || 0) / 100);
}

export function arrondi(montant) {
    return Math.round((Number(montant) || 0) * 100) / 100;
}

/** « 4,5 », « 4.50 », « 4,50 € » : le montant, ou NaN. */
export function lireMontant(texte) {
    const n = parseFloat(
        String(texte || "")
            .replace(/[\s€]/g, "")
            .replace(",", ".")
    );
    return Number.isFinite(n) ? arrondi(n) : NaN;
}

/** « 4,50 » pour pre-remplir un champ. */
export function montantPourChamp(montant) {
    return arrondi(montant).toFixed(2).replace(".", ",");
}
