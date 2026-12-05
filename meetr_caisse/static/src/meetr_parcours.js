/** @odoo-module */
/**
 * Meetr, fidelite en caisse : le parcours du caissier.
 *
 *  1. Relier la caisse une fois, avec le code de Meetr (case « Ma caisse »).
 *  2. Retrouver le client : QR lu par la douchette ou la camera, nom tape
 *     (recherche en direct parmi les clients du commerce), ou code tape.
 *  3. Offrir sa recompense : une remise posee sur le ticket AVANT le paiement.
 *  4. A l'encaissement, le passage part a Meetr, une seule fois par vente
 *     (reference = identifiant de la vente Odoo). Internet coupe : il attend
 *     et repart tout seul.
 *  5. Le ticket de caisse donne le prenom du client et son solde apres
 *     l'achat : l'impression attend la reponse de Meetr 2,5 s au plus.
 *
 * Les regles (clients offerts, carte demandee, boost, journal, cagnotte)
 * sont celles du comptoir Meetr : la caisse ne fait qu'appeler Meetr.
 */
import {
    appeler,
    arrondi,
    centimesEnEuros,
    codeAppairage,
    codeClient,
    codeDuQr,
    ErreurMeetr,
    euros,
    FileAttente,
    Liaison,
    lireMontant,
    montantPourChamp,
    Tickets,
    Ventes,
} from "@meetr_caisse/meetr_api";
import {
    chargerProduitRemise,
    estLigneMeetr,
    lignesAchat,
    poserRemise,
    prixUnitaire,
    retirerLignes,
    totalAchats,
} from "@meetr_caisse/meetr_remises";
import { el, Fenetre } from "@meetr_caisse/meetr_fenetre";
import { CameraQr, cameraDisponible } from "@meetr_caisse/meetr_camera";

const SEPT_JOURS = 7 * 86400000;

/**
 * Pas encore de compte Meetr : la page d'inscription de meetr.fr, dans un
 * nouvel onglet. Compte, carte bancaire et programme de fidelite se reglent
 * sur Meetr, jamais dans Odoo, et la caisse n'envoie rien en l'ouvrant.
 * utm_* : compter dans Meetr les commercants venus de la caisse Odoo.
 */
const INSCRIPTION_MEETR = "https://meetr.fr/register?utm_source=odoo&utm_medium=caisse&utm_campaign=meetr_caisse";

/**
 * Carte bancaire du commerce (1.1.3) : page « Tarif et facture » de
 * meetr.fr, ou est le formulaire. Sans connexion, Meetr passe par sa page
 * de connexion puis par le tableau de bord, qui ouvre ce meme formulaire
 * quand la carte est demandee. Jamais de paiement dans Odoo.
 */
const CARTE_MEETR = "https://meetr.fr/subscription?utm_source=odoo&utm_medium=caisse&utm_campaign=carte_bancaire";

/** Clients offerts restants a partir desquels la caisse previent (acces.clients_offerts). */
const PREVENIR_OFFERTS = 2;

const pluriel = (n, un, plusieurs) => `${n} ${Math.abs(n) > 1 ? plusieurs : un}`;

export class MeetrCaisse {
    constructor(pos) {
        this.pos = pos;
        const config = pos.config?.id ?? "0";
        this.liaison = new Liaison(config);
        this.file = new FileAttente(config);
        this.fenetre = null;
        this.commerce = null;
        this.commerceLu = 0;
        this.envoiEnCours = false;
        this.relancer = false;
        // Ventes payees dont l'impression du ticket attend la reponse de Meetr.
        this.attentes = new Map();
        this.majEnCours = new Set();
        this.minuteurs = new Map();
    }

    // ───────────────────────── Demarrage ─────────────────────────

    demarrer() {
        Ventes.nettoyer();
        Tickets.nettoyer();
        this.suivreLePanier();
        // Les ventes en cours sont deja restaurees quand la caisse demarre
        // le module ; on laisse Odoo finir d'afficher avant de les reprendre.
        setTimeout(() => this.reprendreVentes().catch((e) => console.warn("Meetr", e)), 1500);
        setTimeout(() => this.envoyerFile(), 4000);
        this.boucle = setInterval(() => {
            if (this.file.lire().length) {
                this.envoyerFile();
            }
        }, 120000);
    }

    /**
     * Carte a remise : le pourcentage suit le panier. Un article ajoute,
     * retire ou change, et la remise est recalculee (comme la remise globale
     * d'Odoo).
     */
    suivreLePanier() {
        const lignes = this.pos.models["pos.order.line"];
        const surLigne = (ligne) => {
            if (ligne && !estLigneMeetr(ligne)) {
                this.planifierPourcentage(ligne.order_id);
            }
        };
        lignes.addEventListener("update", ({ id }) => surLigne(lignes.get(id)));
        lignes.addEventListener("create", ({ ids }) => (ids || []).forEach((id) => surLigne(lignes.get(id))));
        lignes.addEventListener("delete", ({ key }) => {
            this.surSuppression(key);
            this.planifierPourcentage(this.pos.getOrder?.());
        });
    }

    /**
     * Une ligne de remise Meetr supprimee par le caissier : il ne veut pas
     * de cette remise sur la vente, on ne la remet pas. Une ligne absente
     * pour une autre raison (page rechargee avant que la caisse l'ait
     * enregistree) n'est pas une suppression : la remise est reposee.
     */
    surSuppression(uuid) {
        if (!uuid) {
            return;
        }
        const courante = this.pos.getOrder?.();
        const ventes = [courante, ...this.pos.models["pos.order"].filter((o) => o !== courante && o.state === "draft")];
        for (const order of ventes) {
            if (!order || this.majEnCours.has(order.uuid)) {
                continue;
            }
            const etat = Ventes.lire(order.uuid);
            if (!etat) {
                continue;
            }
            let change = false;
            if ((etat.lignesPourcentage || []).includes(uuid)) {
                const restes = order.lines.filter((l) => etat.lignesPourcentage.includes(l.uuid));
                this.sansSuivi(order, () => retirerLignes(restes));
                etat.pourcentage = 0;
                etat.lignesPourcentage = [];
                change = true;
                this.notifier("Remise fidélité Meetr retirée de la vente.", "info");
            }
            for (const r of etat.recompenses || []) {
                if ((r.lignes || []).includes(uuid)) {
                    r.supprimee = true;
                    change = true;
                }
            }
            if (change) {
                this.garderEtat(order, etat);
                return;
            }
        }
    }

    /** Lignes Meetr retirees par le module lui-meme : pas une suppression du caissier. */
    sansSuivi(order, action) {
        this.majEnCours.add(order.uuid);
        try {
            return action();
        } finally {
            this.majEnCours.delete(order.uuid);
        }
    }

    /**
     * Ventes en cours au demarrage (page rechargee, caisse rouverte) : le
     * bouton retrouve le client, et chaque remise Meetr absente du ticket,
     * que le caissier n'a pas supprimee, est reposee. Une recompense deja
     * prise sur la carte du client reste donc sur le ticket.
     */
    async reprendreVentes() {
        for (const order of this.pos.models["pos.order"].filter((o) => o.state === "draft")) {
            const etat = Ventes.lire(order.uuid);
            if (!etat?.client) {
                continue;
            }
            if (order.uiState) {
                order.uiState.meetrPrenom = etat.client.prenom || null;
            }
            if (etat.pourcentage) {
                this.planifierPourcentage(order);
            }
            let change = false;
            for (const r of etat.recompenses || []) {
                if (!(r.montant > 0) || r.supprimee || !r.lignes?.length) {
                    continue;
                }
                if (order.lines.some((l) => r.lignes.includes(l.uuid))) {
                    continue;
                }
                const base = r.base ? order.lines.filter((l) => l.uuid === r.base) : [];
                const lignes = await this.poserFixe(order, {
                    valeur: r.montant,
                    base: base.length ? base : null,
                    libelle: r.libelleLigne || r.libelle,
                    rang: r.rang || 1,
                });
                r.lignes = lignes.map((l) => l.uuid);
                change = true;
            }
            if (change) {
                this.garderEtat(order, etat);
                this.notifier(`Remise Meetr de ${etat.client.prenom} reposée sur la vente.`, "info");
            }
        }
    }

    planifierPourcentage(order) {
        if (!order || order.state !== "draft" || !Ventes.lire(order.uuid)?.pourcentage) {
            return;
        }
        clearTimeout(this.minuteurs.get(order.uuid));
        this.minuteurs.set(
            order.uuid,
            setTimeout(() => this.majPourcentage(order).catch((e) => console.warn("Meetr", e)), 150)
        );
    }

    async majPourcentage(order) {
        const etat = Ventes.lire(order.uuid);
        if (!etat?.pourcentage || order.state !== "draft") {
            return;
        }
        if (this.majEnCours.has(order.uuid)) {
            return this.planifierPourcentage(order);
        }
        const connues = etat.lignesPourcentage || [];
        await this.poserPourcentage(order, etat, order.lines.filter((l) => connues.includes(l.uuid)));
    }

    async poserPourcentage(order, etat, existantes) {
        this.majEnCours.add(order.uuid);
        try {
            const lignes = await poserRemise(this.pos, order, {
                type: "percent",
                valeur: etat.pourcentage,
                libelle: `Meetr : remise fidélité ${etat.pourcentage} %`,
                cle: "meetr_pourcentage",
                existantes,
            });
            this.garderEtat(order, { ...Ventes.lire(order.uuid), lignesPourcentage: lignes.map((l) => l.uuid) });
        } finally {
            this.majEnCours.delete(order.uuid);
        }
        this.enregistrerVente();
    }

    /**
     * La caisse enregistre la vente sur l'appareil un peu apres chaque
     * changement. Une remise Meetr est enregistree tout de suite : une page
     * rechargee dans la seconde la retrouve.
     */
    enregistrerVente() {
        try {
            this.pos.data?.synchronizeLocalDataInIndexedDB?.();
        } catch {
            // Enregistree au prochain changement.
        }
    }

    // ───────────────────────── Outils ─────────────────────────

    async api(chemin, options = {}) {
        const liaison = this.liaison.lire();
        if (!liaison) {
            throw new ErreurMeetr("Cette caisse n'est pas reliée à Meetr.", 401, { reason: "caisse_non_reliee" });
        }
        try {
            return await appeler(chemin, { ...options, cle: liaison.cle });
        } catch (e) {
            if (e.statut === 401) {
                this.liaison.effacer();
            }
            throw e;
        }
    }

    notifier(message, type = "success") {
        try {
            this.pos.notification?.add(message, { title: "Meetr", type });
        } catch {
            console.info("Meetr :", message);
        }
    }

    /** La vente en cours, si on peut encore la modifier. */
    vente() {
        const order = this.pos.getOrder?.();
        return order && order.state === "draft" ? order : null;
    }

    garderEtat(order, etat) {
        Ventes.ecrire(order.uuid, etat);
        if (order.uiState) {
            order.uiState.meetrPrenom = etat?.client?.prenom || null;
        }
    }

    oublierVente(order) {
        Ventes.effacer(order.uuid);
        if (order.uiState) {
            order.uiState.meetrPrenom = null;
        }
    }

    /** Libelle du bouton : « Meetr », ou « Meetr · Léa » quand un client est sur la vente. */
    libelleBouton(order) {
        if (!order) {
            return "Meetr";
        }
        if (order.uiState && order.uiState.meetrPrenom === undefined) {
            order.uiState.meetrPrenom = Ventes.lire(order.uuid)?.client?.prenom || null;
        }
        const prenom = order.uiState?.meetrPrenom;
        return prenom ? `Meetr · ${prenom}` : "Meetr";
    }

    nomParDefaut() {
        const nom = String(this.pos.config?.name || "").trim();
        return (nom ? `Odoo · ${nom}` : "Caisse Odoo").slice(0, 80);
    }

    logiciel() {
        const version = window.odoo?.info?.server_version || window.odoo?.__session_info__?.server_version;
        if (version) {
            return `Odoo ${version}`.slice(0, 30);
        }
        const owl = String(window.owl?.__info__?.version || "");
        return owl.startsWith("3") ? "Odoo 20" : owl.startsWith("2") ? "Odoo 19" : "Odoo";
    }

    async chargerCommerce(forcer = false) {
        if (!forcer && this.commerce && Date.now() - this.commerceLu < 600000) {
            return this.commerce;
        }
        try {
            this.commerce = await this.api("/caisse/commerce");
            this.commerceLu = Date.now();
        } catch (e) {
            if (e.statut === 401) {
                throw e;
            }
        }
        return this.commerce;
    }

    /**
     * Un geste qui appelle Meetr : fenetre bloquee pendant l'appel, erreur
     * affichee dans la fenetre. Caisse coupee depuis Meetr : retour a l'ecran
     * pour la relier.
     */
    async geste(action, surErreur = null) {
        const fenetre = this.fenetre;
        fenetre?.occupe(true);
        fenetre?.erreur(null);
        try {
            return await action();
        } catch (e) {
            const message =
                e instanceof ErreurMeetr ? e.message : `Une erreur est survenue : ${e?.message || e}`;
            if (e instanceof ErreurMeetr && e.statut === 401 && this.fenetre) {
                this.ecranRelier(
                    "Cette caisse n'est plus reliée à Meetr (elle a été coupée depuis Meetr). Reliez-la de nouveau avec un nouveau code."
                );
            } else if (surErreur) {
                surErreur(message, e);
            } else {
                this.fenetre?.erreur(message);
            }
            if (!(e instanceof ErreurMeetr)) {
                console.error("Meetr", e);
            }
            return undefined;
        } finally {
            if (fenetre === this.fenetre) {
                fenetre?.occupe(false);
            }
        }
    }

    preparerFenetre() {
        if (!this.fenetre?.ouverte) {
            this.fenetre = new Fenetre({ surFermeture: () => (this.fenetre = null) });
        }
        return this.fenetre;
    }

    // ───────────────────────── Ouverture ─────────────────────────

    /** Bouton « Meetr », ou QR d'un client lu par la douchette (code). */
    ouvrir({ code = null } = {}) {
        this.preparerFenetre();
        if (!this.liaison.lire()) {
            return this.ecranRelier();
        }
        if (code) {
            return this.chercher(code);
        }
        const order = this.vente();
        if (order && Ventes.lire(order.uuid)?.client) {
            return this.ecranFiche();
        }
        return this.ecranClient();
    }

    /**
     * QR d'un client lu par la douchette ou par la caméra de la caisse (bouton
     * code-barres d'Odoo, sur tablette). La caméra relit le même QR toutes les
     * deux secondes tant que le téléphone reste devant : on l'éteint dès le
     * premier QR Meetr (la grille des produits revient), et une relecture du
     * même client ne rouvre pas sa fiche, ce qui ramènerait le caissier en
     * arrière et interrogerait Meetr pour rien.
     */
    surQr(code) {
        if (this.pos.scanning) {
            this.pos.scanning = false;
        }
        const maintenant = Date.now();
        const relu = this.dernierQr?.code === code && maintenant - this.dernierQr.quand < 5000;
        this.dernierQr = { code, quand: maintenant };
        if (relu) {
            return;
        }
        const order = this.vente();
        if (this.fenetre?.ouverte && order && Ventes.lire(order.uuid)?.client?.code === code) {
            return;
        }
        return this.ouvrir({ code });
    }

    // ───────────────────────── Relier la caisse ─────────────────────────

    ecranRelier(message = null) {
        this.preparerFenetre();
        const code = el("input", {
            class: "form-control form-control-lg o_meetr_code",
            autocomplete: "off",
            autocapitalize: "characters",
            spellcheck: "false",
            maxlength: "9",
            placeholder: "ABCD-2345",
            "aria-label": "Code affiché dans Meetr",
            "data-focus": true,
        });
        code.addEventListener("input", () => {
            const v = codeAppairage(code.value).slice(0, 8);
            code.value = v.length > 4 ? `${v.slice(0, 4)}-${v.slice(4)}` : v;
        });
        const nom = el("input", { class: "form-control", maxlength: "80", value: this.nomParDefaut() });
        const relier = () => this.relier(code.value, nom.value);
        code.addEventListener("keydown", (e) => e.key === "Enter" && relier());
        this.fenetre.ecran({
            titre: "Relier la caisse à Meetr",
            corps: [
                message && el("div", { class: "o_meetr_alerte" }, message),
                // Premiere liaison seulement : apres une coupure, le compte existe deja.
                // Texte repris de la page d'accueil de meetr.fr (4 decembre 2026) :
                // si l'offre change, il faut une nouvelle version du module.
                !message &&
                    el(
                        "div",
                        { class: "o_meetr_inscription" },
                        el(
                            "p",
                            {},
                            el("strong", {}, "Pas encore de compte Meetr ?"),
                            " Créez-le sur meetr.fr : prêt en 2 minutes, sans abonnement, 5 premiers clients offerts."
                        ),
                        el(
                            "button",
                            { type: "button", class: "btn btn-dark o_meetr_inscrire", onclick: () => this.ouvrirInscription() },
                            "Créer mon compte Meetr"
                        )
                    ),
                el(
                    "p",
                    {},
                    !message && el("strong", {}, "Déjà sur Meetr ? "),
                    "Dans Meetr, ouvrez la case « Ma caisse » du tableau de bord, et touchez « Relier ma caisse ». Tapez ici le code affiché."
                ),
                el("label", { class: "o_meetr_etiquette" }, el("span", {}, "Code"), code),
                el("label", { class: "o_meetr_etiquette" }, el("span", {}, "Nom de cette caisse dans Meetr"), nom),
                // Ce que la caisse envoie a Meetr (regle de la boutique Odoo :
                // le dire dans l'application, avant tout envoi). Relier vaut accord.
                el(
                    "p",
                    { class: "o_meetr_note" },
                    "Une fois reliée, la caisse envoie à Meetr le client cherché, le montant et la référence de ses ventes, et les clients inscrits ici. Voir meetr.fr/confidentialite"
                ),
            ],
            actions: [
                { libelle: "Relier", principal: true, action: relier },
                { libelle: "Annuler", action: () => this.fenetre.fermer() },
            ],
        });
    }

    /** Une page de meetr.fr dans un nouvel onglet. Navigateur qui le bloque : le message dit ou aller. */
    ouvrirPage(adresse, sinon) {
        // Pas de "noopener" dans window.open : il renverrait toujours null et
        // on ne saurait plus si l'onglet a ete bloque (kiosque, appli mobile).
        const onglet = window.open(adresse, "_blank");
        if (onglet) {
            onglet.opener = null;
        } else {
            this.fenetre?.erreur(sinon);
        }
    }

    ouvrirInscription() {
        this.ouvrirPage(
            INSCRIPTION_MEETR,
            "La caisse n'a pas pu ouvrir la page. Sur un ordinateur ou un téléphone, allez sur meetr.fr/register pour créer votre compte, puis revenez ici avec le code."
        );
    }

    ouvrirCarte() {
        this.ouvrirPage(
            CARTE_MEETR,
            "La caisse n'a pas pu ouvrir la page. Sur un ordinateur ou un téléphone, connectez-vous à Meetr sur meetr.fr/subscription pour enregistrer votre carte bancaire."
        );
    }

    boutonCarte(libelle, classe = "btn btn-dark o_meetr_inscrire") {
        return el("button", { type: "button", class: classe, onclick: () => this.ouvrirCarte() }, libelle);
    }

    /** Ce qui change l'ecran de recherche : inscriptions fermees, clients offerts quand il en reste peu. */
    static etatOfferts(commerce) {
        const acces = commerce?.acces || {};
        const n = acces.clients_offerts;
        return String(acces.nouveaux_clients === false) + "/" + (typeof n === "number" && n <= PREVENIR_OFFERTS ? n : "-");
    }

    /**
     * Clients offerts et carte bancaire (1.1.3). Meetr donne ses 5 premiers
     * clients au commerce, puis demande sa carte bancaire pour en inscrire
     * d'autres (acces.clients_offerts, nul quand le commerce a deja un
     * acces payant). Il en reste peu : une ligne discrete. Plus aucun : le
     * bloc qui explique et mene a meetr.fr. Rien a regler dans Odoo.
     */
    blocOfferts() {
        const n = this.commerce?.acces?.clients_offerts;
        if (typeof n !== "number" || n > PREVENIR_OFFERTS) {
            return null;
        }
        if (n <= 0) {
            return el(
                "div",
                { class: "o_meetr_inscription o_meetr_carte_requise" },
                el(
                    "p",
                    {},
                    el("strong", {}, "Vos 5 clients offerts sont inscrits."),
                    " Pour inscrire de nouveaux clients, enregistrez votre carte bancaire sur meetr.fr : 0,80 € HT par nouveau client, une seule fois, sans abonnement. Vos clients déjà inscrits continuent de cumuler."
                ),
                this.boutonCarte("Enregistrer ma carte sur meetr.fr")
            );
        }
        return el(
            "div",
            { class: "o_meetr_offerts" },
            el(
                "p",
                {},
                el("strong", {}, n === 1 ? "Plus qu'un client offert." : "Plus que " + n + " clients offerts."),
                " Enregistrez votre carte bancaire sur meetr.fr pour continuer à inscrire de nouveaux clients."
            ),
            this.boutonCarte("Enregistrer ma carte", "btn btn-link o_meetr_lien_carte")
        );
    }

    async relier(codeTape, nomTape) {
        const code = codeAppairage(codeTape);
        if (code.length !== 8) {
            return this.fenetre.erreur("Le code fait 8 caractères, par exemple ABCD-2345.");
        }
        await this.geste(async () => {
            const r = await appeler("/caisse/appairer", {
                methode: "POST",
                corps: { code, nom: String(nomTape || "").trim() || this.nomParDefaut(), logiciel: this.logiciel() },
            });
            this.liaison.ecrire({
                cle: r.cle,
                caisse: r.caisse,
                commerce: r.commerce,
                reliee_le: new Date().toISOString(),
            });
            this.commerce = null;
            this.fenetre.ecran({
                titre: "Caisse reliée",
                corps: [
                    el(
                        "p",
                        { class: "o_meetr_bravo" },
                        `C'est fait : « ${r.caisse?.nom || "la caisse"} » est reliée à ${r.commerce?.nom || "votre commerce"}.`
                    ),
                    el(
                        "p",
                        {},
                        "Avec une douchette, scannez le QR d'un client à tout moment : sa fiche Meetr s'ouvre toute seule. Sinon, touchez le bouton Meetr : caméra, nom ou code du client."
                    ),
                ],
                actions: [
                    { libelle: "Chercher un client", principal: true, action: () => this.ecranClient() },
                    { libelle: "Fermer", action: () => this.fenetre.fermer() },
                ],
            });
            this.envoyerFile();
        });
    }

    async delier() {
        this.fenetre.ecran({
            titre: "Délier la caisse",
            corps: [
                el(
                    "p",
                    {},
                    "Cette caisse ne pourra plus valider de passages Meetr. Pour la relier de nouveau, il faudra un nouveau code depuis Meetr."
                ),
            ],
            actions: [
                {
                    libelle: "Délier",
                    danger: true,
                    action: () =>
                        this.geste(async () => {
                            try {
                                await this.api("/caisse/cle", { methode: "DELETE" });
                            } catch (e) {
                                if (e.statut !== 401 && !e.injoignable) {
                                    throw e;
                                }
                            }
                            this.liaison.effacer();
                            this.commerce = null;
                            this.ecranRelier("La caisse est déliée de Meetr.");
                        }),
                },
                { libelle: "Retour", action: () => this.ecranClient() },
            ],
        });
    }

    piedLiaison() {
        const liaison = this.liaison.lire();
        if (!liaison) {
            return [];
        }
        const attente = this.file.lire().length;
        return [
            el(
                "span",
                {},
                `« ${liaison.caisse?.nom || "Caisse"} » reliée à ${liaison.commerce?.nom || "Meetr"}`
            ),
            attente &&
                el(
                    "button",
                    { type: "button", class: "btn btn-link o_meetr_lien", onclick: () => this.envoyerFile({ ecran: true }) },
                    `${pluriel(attente, "passage", "passages")} en attente : renvoyer`
                ),
            el("button", { type: "button", class: "btn btn-link o_meetr_lien", onclick: () => this.delier() }, "Délier"),
        ];
    }

    // ───────────────────────── Trouver le client ─────────────────────────

    ecranClient(message = null, valeur = "") {
        this.preparerFenetre();
        const champ = el("input", {
            class: "form-control form-control-lg o_meetr_recherche",
            type: "search",
            autocomplete: "off",
            autocapitalize: "off",
            spellcheck: "false",
            enterkeyhint: "search",
            maxlength: "60",
            placeholder: "Nom, prénom ou code",
            "aria-label": "Nom, prénom ou code du client",
            value: valeur,
            "data-focus": true,
            "data-scan": true,
        });
        const liste = el("div", { class: "o_meetr_resultats" });
        const etat = el("p", { class: "o_meetr_etat_recherche", "aria-live": "polite" });
        const recherche = { champ, liste, etat, texte: "", clients: [], minuteur: null, numero: 0 };
        champ.addEventListener("input", () => this.planifierRecherche(recherche));
        champ.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                this.validerRecherche(recherche);
            } else if (e.key === "ArrowDown") {
                liste.querySelector("button")?.focus();
                e.preventDefault();
            }
        });
        liste.addEventListener("keydown", (e) => {
            const boutons = [...liste.querySelectorAll("button")];
            const i = boutons.indexOf(document.activeElement);
            if (e.key === "ArrowDown" && i >= 0) {
                (boutons[i + 1] || boutons[i]).focus();
                e.preventDefault();
            } else if (e.key === "ArrowUp" && i >= 0) {
                (i === 0 ? champ : boutons[i - 1]).focus();
                e.preventDefault();
            }
        });
        const inscrire = this.commerce?.acces?.nouveaux_clients !== false;
        const etatAvant = MeetrCaisse.etatOfferts(this.commerce);
        this.fenetre.ecran({
            titre: "Client Meetr",
            corps: [
                this.blocOfferts(),
                el("p", {}, "Scannez le QR du client, ou tapez son nom ou le code écrit sous son QR."),
                champ,
                etat,
                liste,
            ],
            actions: [
                { libelle: "Rechercher", principal: true, action: () => this.validerRecherche(recherche) },
                cameraDisponible() && { libelle: "Scanner avec la caméra", action: () => this.ecranCamera() },
                inscrire && { libelle: "Nouveau client", action: () => this.ecranNouveau() },
            ],
            pied: this.piedLiaison(),
        });
        this.fenetre.aQuitter = () => clearTimeout(recherche.minuteur);
        if (message) {
            this.fenetre.erreur(message);
        }
        if (valeur) {
            this.planifierRecherche(recherche);
        }
        // Commerce jamais lu, ou relu il y a plus de 10 minutes, ou un passage
        // est parti depuis (commerceLu remis a zero) : on le relit, et l'ecran
        // change si les inscriptions ou les clients offerts ont bouge.
        if (!this.commerce || Date.now() - this.commerceLu >= 600000) {
            this.chargerCommerce()
                .then((c) => {
                    if (MeetrCaisse.etatOfferts(c) !== etatAvant && this.fenetre?.titre.textContent === "Client Meetr") {
                        this.ecranClient(message, champ.value);
                    }
                })
                .catch(() => {});
        }
    }

    // ───────────────────────── Recherche par nom ─────────────────────────

    /**
     * Ce que tape le caissier est un nom (recherche en direct) ou un code
     * (cherche a la validation). Un code a des chiffres, le QR lu par une
     * douchette commence par « MEETR: » : ni l'un ni l'autre ne part en
     * recherche par nom.
     */
    static estUnNom(texte) {
        return texte.length >= 2 && !/[0-9:]/.test(texte);
    }

    planifierRecherche(recherche) {
        clearTimeout(recherche.minuteur);
        const texte = recherche.champ.value.trim().replace(/\s+/g, " ");
        if (!MeetrCaisse.estUnNom(texte)) {
            recherche.numero++;
            recherche.texte = "";
            recherche.clients = [];
            recherche.liste.replaceChildren();
            recherche.etat.textContent = "";
            return;
        }
        recherche.minuteur = setTimeout(() => this.rechercher(recherche, texte), 250);
    }

    async rechercher(recherche, texte) {
        const numero = ++recherche.numero;
        recherche.etat.textContent = "Recherche…";
        let r;
        try {
            r = await this.api("/caisse/clients", { methode: "POST", corps: { texte } });
        } catch (e) {
            if (numero !== recherche.numero || !recherche.champ.isConnected) {
                return;
            }
            if (e instanceof ErreurMeetr && e.statut === 401) {
                return this.ecranRelier(
                    "Cette caisse n'est plus reliée à Meetr (elle a été coupée depuis Meetr). Reliez-la de nouveau avec un nouveau code."
                );
            }
            recherche.etat.textContent = e instanceof ErreurMeetr && e.injoignable
                ? "Meetr ne répond pas : la recherche par nom reviendra avec la connexion. Le QR et le code marchent dès qu'elle revient."
                : "Recherche par nom indisponible pour le moment : scannez le QR ou tapez le code du client.";
            return;
        }
        // Une reponse arrivee apres une frappe plus recente est oubliee.
        if (numero !== recherche.numero || !recherche.champ.isConnected) {
            return;
        }
        recherche.texte = texte;
        recherche.clients = r.clients || [];
        recherche.liste.replaceChildren(
            ...recherche.clients.map((c) =>
                el(
                    "button",
                    {
                        type: "button",
                        class: "o_meetr_resultat",
                        onclick: () => this.chercher(c.code),
                    },
                    el("strong", {}, [c.prenom, c.nom].filter(Boolean).join(" ")),
                    c.indice && el("small", {}, c.indice)
                )
            )
        );
        recherche.etat.textContent = !recherche.clients.length
            ? `Aucun de vos clients ne s'appelle « ${texte} ».`
            : r.autres
              ? "D'autres clients correspondent : précisez le nom."
              : "";
    }

    /** « Rechercher », ou Entrée dans le champ. */
    validerRecherche(recherche) {
        clearTimeout(recherche.minuteur);
        const texte = recherche.champ.value.trim().replace(/\s+/g, " ");
        if (!texte) {
            return this.fenetre.erreur("Scannez le QR du client, ou tapez son nom ou son code.");
        }
        if (!MeetrCaisse.estUnNom(texte)) {
            // Des chiffres, ou le QR lu par une douchette : un code.
            return this.chercher(texte);
        }
        if (texte !== recherche.texte) {
            // La recherche de ce nom n'est pas encore revenue : on la lance.
            return this.rechercher(recherche, texte);
        }
        // La liste affichee repond a ce qui est tape : un seul client, on
        // l'ouvre ; plusieurs, le caissier choisit.
        if (recherche.clients.length === 1) {
            return this.chercher(recherche.clients[0].code);
        }
        if (recherche.clients.length > 1) {
            recherche.liste.querySelector("button")?.focus();
            recherche.etat.textContent = "Touchez le bon client dans la liste.";
            return;
        }
        // Aucun client a ce nom : huit lettres d'un bloc, c'est peut-etre un
        // code sans chiffre.
        if (/^[A-Z]{8}$/i.test(texte.replace(/[\s-]/g, ""))) {
            return this.chercher(texte);
        }
    }

    // ───────────────────────── Camera ─────────────────────────

    /** Le QR du client lu par la camera de l'appareil, depuis la fenetre Meetr. */
    ecranCamera() {
        this.preparerFenetre();
        if (this.pos.scanning) {
            // La camera d'Odoo, allumee, garderait la camera pour elle.
            this.pos.scanning = false;
        }
        const video = el("video", { autoplay: true, muted: true, playsinline: true, "aria-label": "Image de la caméra" });
        video.muted = true;
        const cadre = el("div", { class: "o_meetr_camera" }, video, el("div", { class: "o_meetr_viseur" }));
        const consigne = el("p", { class: "o_meetr_note" }, "Le client présente le QR de son appli Meetr devant la caméra.");
        const camera = new CameraQr(video, {
            surCode: (texte) => {
                const code = codeDuQr(texte) || (/^[A-Z0-9]{8}$/i.test(texte.trim()) ? texte.trim() : null);
                if (!code) {
                    consigne.textContent = "Ce QR n'est pas une carte Meetr. Demandez au client d'ouvrir son appli Meetr.";
                    return true;
                }
                this.chercher(code);
                return false;
            },
            surErreur: (message) => this.fenetre?.erreur(message),
        });
        const changer = { libelle: "Changer de caméra", action: () => camera.changer().then(miroir) };
        const miroir = () => cadre.classList.toggle("miroir", camera.face === "user");
        this.fenetre.ecran({
            titre: "Scanner le QR du client",
            corps: [cadre, consigne],
            actions: [{ libelle: "Retour", action: () => this.ecranClient() }],
            pied: this.piedLiaison(),
        });
        this.fenetre.aQuitter = () => camera.arreter();
        miroir();
        const fenetre = this.fenetre;
        camera.demarrer().then(async (ok) => {
            // Avant et arriere : le bouton pour changer apparait.
            if (ok && fenetre === this.fenetre && fenetre.corps.contains(cadre) && (await camera.plusieurs())) {
                fenetre.actions.prepend(
                    el("button", { type: "button", class: "btn btn-lg btn-secondary", onclick: () => changer.action() }, changer.libelle)
                );
            }
        });
    }

    async chercher(brut) {
        this.preparerFenetre();
        if (!this.liaison.lire()) {
            return this.ecranRelier();
        }
        const code = codeClient(brut);
        if (!code) {
            return this.ecranClient("Code non reconnu : il fait 8 caractères, écrits sous le QR du client.", brut);
        }
        const order = this.vente();
        if (!order) {
            return this.ecranClient("Aucune vente en cours : commencez une vente, puis cherchez le client.", brut);
        }
        const avant = Ventes.lire(order.uuid);
        if (avant?.client && avant.client.code !== code && (avant.recompenses?.length || avant.inscrit)) {
            return this.ecranFiche(
                `${avant.client.prenom} est déjà sur cette vente, avec une récompense ou une inscription. Terminez cette vente avant de passer à un autre client.`
            );
        }
        this.fenetre.ecran({
            titre: "Client Meetr",
            corps: [el("p", { class: "o_meetr_attente" }, "Recherche du client…")],
        });
        await this.geste(
            async () => {
                const r = await this.api("/caisse/client", { methode: "POST", corps: { code } });
                if (!r.carte) {
                    return this.ecranClient(
                        r.message || "Ce commerce n'a pas encore de carte de fidélité active dans Meetr."
                    );
                }
                let etat = {
                    client: { code, prenom: r.client?.prenom || "Client", deja_client: !!r.client?.deja_client },
                    carte: r.carte,
                    fidelite: r.fidelite || {},
                    nouveau_client_refuse: !!r.nouveau_client_refuse,
                    recompenses: [],
                    pourcentage: 0,
                    lignesPourcentage: [],
                };
                if (avant?.client?.code === code) {
                    // Le meme client, relu : ce qui est deja pose sur la vente reste.
                    etat = { ...avant, ...etat, recompenses: avant.recompenses || [], pourcentage: avant.pourcentage || 0, lignesPourcentage: avant.lignesPourcentage || [] };
                } else if (avant?.lignesPourcentage?.length) {
                    this.sansSuivi(order, () =>
                        retirerLignes(order.lines.filter((l) => avant.lignesPourcentage.includes(l.uuid)))
                    );
                }
                this.garderEtat(order, etat);
                this.ecranFiche();
            },
            (message) => this.ecranClient(message, brut)
        );
    }

    // ───────────────────────── Fiche du client ─────────────────────────

    ecranFiche(message = null) {
        this.preparerFenetre();
        const order = this.vente();
        const etat = order ? Ventes.lire(order.uuid) : null;
        if (!order || !etat?.client) {
            return this.ecranClient(message);
        }
        const { client } = etat;
        const premier = !client.deja_client && !etat.inscrit;
        const corps = [
            el(
                "div",
                { class: "o_meetr_client" },
                el("div", { class: "o_meetr_prenom" }, client.prenom || "Client"),
                premier && el("span", { class: "o_meetr_pastille" }, "Premier passage chez vous")
            ),
        ];
        if (etat.nouveau_client_refuse && !etat.inscrit) {
            corps.push(
                el(
                    "div",
                    { class: "o_meetr_alerte o_meetr_alerte_carte" },
                    el(
                        "p",
                        {},
                        "Premier passage chez vous : vos 5 clients offerts sont déjà inscrits. Ce client pourra l'être une fois votre carte bancaire enregistrée sur meetr.fr. Ce passage ne sera pas validé."
                    ),
                    this.boutonCarte("Enregistrer ma carte sur meetr.fr")
                )
            );
        }
        if (etat.resume) {
            corps.push(el("div", { class: "o_meetr_bravo" }, etat.resume));
        }
        corps.push(this.blocCarte(order, etat));
        for (const r of etat.recompenses || []) {
            corps.push(
                el(
                    "div",
                    { class: "o_meetr_fait" },
                    `✓ ${r.libelle}`,
                    r.montant ? ` : ${euros(-r.montant)} sur la vente` : r.aPart ? " : remis à part" : ""
                )
            );
        }
        // Client refuse (5 clients offerts atteints, pas de carte) : l'alerte
        // dit deja « Ce passage ne sera pas validé. », la note dirait le
        // contraire (essai Odoo Online, partie B, 2026-12-05).
        if (!(etat.nouveau_client_refuse && !etat.inscrit)) {
            corps.push(
                el(
                    "p",
                    { class: "o_meetr_note" },
                    etat.inscrit
                        ? (etat.dejaClientIci ? "Passage validé." : "Inscription faite : son premier passage est déjà validé.")
                        : "Le passage sera validé à l'encaissement de cette vente."
                )
            );
        }
        this.fenetre.ecran({
            titre: "Client Meetr",
            corps,
            actions: [
                { libelle: "Fermer", principal: true, action: () => this.fenetre.fermer() },
                !(etat.recompenses?.length) &&
                    !etat.inscrit && { libelle: "Autre client", action: () => this.ecranClient() },
                !(etat.recompenses?.length) && { libelle: "Retirer", titre: "Retirer ce client de la vente", danger: true, action: () => this.retirerClient() },
            ],
            pied: this.piedLiaison(),
        });
        if (message) {
            this.fenetre.erreur(message);
        }
    }

    blocCarte(order, etat) {
        const carte = etat.carte || this.commerce?.carte || null;
        const f = etat.fidelite || {};
        if (!carte) {
            return null;
        }
        const bouton = (libelle, action, principal = true) =>
            el(
                "button",
                { type: "button", class: `btn ${principal ? "btn-primary" : "btn-secondary"} btn-lg o_meetr_geste`, onclick: action },
                libelle
            );
        const chiffre = (grand, petit) => el("div", { class: "o_meetr_chiffre" }, grand, el("small", {}, petit));

        if (carte.type === "stamps") {
            if (etat.inscrit) {
                return null;
            }
            const tampons = Number(f.tampons) || 0;
            const objectif = Number(f.objectif || carte.objectif) || 10;
            const offerte = (etat.recompenses || []).length > 0;
            return el(
                "div",
                { class: "o_meetr_carte" },
                chiffre(`${tampons} / ${objectif}`, " tampons"),
                el(
                    "div",
                    { class: "o_meetr_tampons", "aria-hidden": "true" },
                    Array.from({ length: Math.min(objectif, 30) }, (_, i) => el("span", { class: i < tampons ? "plein" : "" }))
                ),
                (f.recompense || carte.recompense) &&
                    el("div", { class: "o_meetr_detail" }, `Récompense : ${f.recompense || carte.recompense}`),
                f.recompense_disponible &&
                    !offerte && [
                        el("div", { class: "o_meetr_dispo" }, el("strong", {}, "Carte pleine"), " : la récompense est disponible."),
                        bouton("Offrir la récompense", () =>
                            this.ecranOffrir({ libelle: f.recompense || carte.recompense || "Récompense" })
                        ),
                    ]
            );
        }

        if (carte.type === "points") {
            if (etat.inscrit) {
                return null;
            }
            const utilisees = new Set((etat.recompenses || []).map((r) => r.id));
            const dispo = (f.recompenses || []).filter((r) => !utilisees.has(r.id));
            return el(
                "div",
                { class: "o_meetr_carte" },
                chiffre(`${Number(f.points) || 0}`, " points"),
                dispo.length
                    ? dispo.map((r) =>
                          el(
                              "div",
                              { class: "o_meetr_ligne" },
                              el(
                                  "span",
                                  {},
                                  r.recompense || "Récompense",
                                  r.montant_cents ? el("small", {}, ` · ${centimesEnEuros(r.montant_cents)}`) : null
                              ),
                              bouton("Utiliser", () =>
                                  this.ecranOffrir({
                                      libelle: r.recompense || "Récompense",
                                      recompenseId: r.id,
                                      montantFixe: r.montant_cents ? r.montant_cents / 100 : null,
                                  })
                              )
                          )
                      )
                    : el("div", { class: "o_meetr_detail" }, "Pas encore de récompense à utiliser.")
            );
        }

        if (carte.type === "cashback") {
            if (etat.inscrit) {
                return null;
            }
            const cents = Number(f.cagnotte_cents) || 0;
            return el(
                "div",
                { class: "o_meetr_carte" },
                chiffre(centimesEnEuros(cents), " de cagnotte"),
                carte.taux && el("div", { class: "o_meetr_detail" }, `Elle grossit de ${carte.taux} de chaque achat.`),
                cents > 0 && bouton("Utiliser la cagnotte", () => this.ecranCagnotte())
            );
        }

        if (carte.type === "discount") {
            const pct = Number(f.pourcentage ?? carte.pourcentage) || 0;
            const condition = f.condition ?? carte.condition;
            return el(
                "div",
                { class: "o_meetr_carte" },
                chiffre(`${pct} %`, " de remise fidélité"),
                condition && el("div", { class: "o_meetr_detail" }, `Condition : ${condition}`),
                etat.pourcentage
                    ? [
                          el("div", { class: "o_meetr_fait" }, `✓ Remise de ${etat.pourcentage} % appliquée à la vente`),
                          bouton("Retirer la remise", () => this.retirerPourcentage(), false),
                      ]
                    : pct > 0 && bouton(`Appliquer la remise de ${pct} %`, () => this.appliquerPourcentage(pct))
            );
        }
        return null;
    }

    retirerClient() {
        const order = this.vente();
        if (order) {
            const etat = Ventes.lire(order.uuid);
            if (etat?.lignesPourcentage?.length) {
                this.sansSuivi(order, () =>
                    retirerLignes(order.lines.filter((l) => etat.lignesPourcentage.includes(l.uuid)))
                );
            }
            this.oublierVente(order);
        }
        this.ecranClient();
    }

    // ───────────────────────── Remise a chaque passage ─────────────────────────

    async appliquerPourcentage(pct) {
        const order = this.vente();
        if (!order) {
            return this.ecranFiche();
        }
        await this.geste(async () => {
            await chargerProduitRemise(this.pos);
            const etat = { ...Ventes.lire(order.uuid), pourcentage: pct, lignesPourcentage: [] };
            this.garderEtat(order, etat);
            await this.poserPourcentage(order, etat, []);
            if (!lignesAchat(order).length) {
                this.notifier("La remise s'appliquera aux articles ajoutés à la vente.", "info");
            }
            this.ecranFiche();
        });
    }

    retirerPourcentage() {
        const order = this.vente();
        if (!order) {
            return this.ecranFiche();
        }
        const etat = Ventes.lire(order.uuid) || {};
        this.sansSuivi(order, () =>
            retirerLignes(order.lines.filter((l) => (etat.lignesPourcentage || []).includes(l.uuid)))
        );
        this.garderEtat(order, { ...etat, pourcentage: 0, lignesPourcentage: [] });
        this.ecranFiche();
    }

    // ───────────────────────── Offrir une recompense ─────────────────────────

    /**
     * Tampons, ou recompense a points. Le caissier choisit ce que la
     * recompense devient sur le ticket : un article offert, un montant, ou
     * rien (cadeau remis a part). Une recompense a points qui vaut des euros
     * (montantFixe) est une remise de ce montant.
     */
    ecranOffrir({ libelle, recompenseId = null, montantFixe = null }) {
        const order = this.vente();
        if (!order) {
            return this.ecranFiche();
        }
        const total = totalAchats(order);
        const corps = [el("p", { class: "o_meetr_question" }, `« ${libelle} »`)];
        let choix = null;

        if (montantFixe) {
            const applique = arrondi(Math.min(montantFixe, total));
            choix = { type: "montant", montant: applique };
            corps.push(el("p", {}, `Remise de ${euros(applique)} sur la vente.`));
            if (total <= 0) {
                corps.push(el("div", { class: "o_meetr_alerte" }, "Ajoutez d'abord les articles à la vente."));
                choix = null;
            } else if (applique < montantFixe) {
                corps.push(
                    el(
                        "div",
                        { class: "o_meetr_alerte" },
                        `La vente (${euros(total)}) fait moins que la récompense (${euros(montantFixe)}) : la remise sera limitée à ${euros(applique)}, le reste est perdu.`
                    )
                );
            }
        } else {
            const lignes = lignesAchat(order).filter((l) => (l.getQuantity?.() ?? l.qty) > 0 && prixUnitaire(l) > 0);
            const champMontant = el("input", {
                class: "form-control form-control-lg o_meetr_montant",
                inputmode: "decimal",
                placeholder: "0,00",
                "aria-label": "Montant offert en euros",
            });
            const options = [];
            const choisir = (option, valeur) => {
                choix = valeur;
                for (const o of options) {
                    o.setAttribute("aria-pressed", o === option ? "true" : "false");
                }
                if (valeur.type === "montant" && document.activeElement !== champMontant) {
                    setTimeout(() => champMontant.focus(), 0);
                }
            };
            const option = (contenu, valeur) => {
                // Un div et non un bouton : l'option « Un montant » contient un champ.
                const o = el("div", { class: "o_meetr_option", role: "button", tabindex: "0", "aria-pressed": "false" }, contenu);
                o.addEventListener("click", () => choisir(o, valeur));
                o.addEventListener("keydown", (e) => {
                    if (e.target === o && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        choisir(o, valeur);
                    }
                });
                options.push(o);
                return o;
            };
            corps.push(el("div", { class: "o_meetr_etiquette" }, el("span", {}, "Sur le ticket")));
            const premiers = [];
            for (const l of lignes.slice(0, 12)) {
                const valeur = { type: "ligne", ligne: l };
                const o = option(
                    [
                        el("span", {}, `Offrir 1 × ${l.getFullProductName?.() || l.product_id?.display_name || "article"}`),
                        el("strong", {}, euros(prixUnitaire(l))),
                    ],
                    valeur
                );
                premiers.push([o, valeur]);
                corps.push(o);
            }
            const valeurMontant = { type: "montant" };
            const optionMontant = option([el("span", {}, "Un montant"), champMontant], valeurMontant);
            optionMontant.classList.add("o_meetr_option_montant");
            premiers.push([optionMontant, valeurMontant]);
            corps.push(optionMontant);
            corps.push(option([el("span", {}, "Rien sur le ticket, le cadeau est remis à part")], { type: "aPart" }));
            setTimeout(() => choisir(...premiers[0]), 0);
            this.champMontant = champMontant;
        }
        corps.push(el("p", { class: "o_meetr_note" }, "La récompense est retirée de sa carte Meetr dès que vous touchez « Offrir »."));

        this.fenetre.ecran({
            titre: "Offrir la récompense",
            corps,
            actions: [
                { libelle: "Offrir", principal: true, desactive: montantFixe && !choix, action: () => this.offrir({ libelle, recompenseId, choix: montantFixe ? choix : this.lireChoix(choix) }) },
                { libelle: "Retour", action: () => this.ecranFiche() },
            ],
        });
    }

    lireChoix(choix) {
        if (choix?.type === "montant" && !choix.montant) {
            return { type: "montant", montant: lireMontant(this.champMontant?.value) };
        }
        return choix;
    }

    async offrir({ libelle, recompenseId, choix }) {
        const order = this.vente();
        if (!order) {
            return this.ecranFiche();
        }
        const total = totalAchats(order);
        let montant = 0;
        let base = null;
        if (!choix) {
            return this.fenetre.erreur("Choisissez ce que la récompense devient sur le ticket.");
        }
        if (choix.type === "ligne") {
            if (!order.lines.includes(choix.ligne)) {
                return this.fenetre.erreur("Cet article n'est plus sur la vente.");
            }
            montant = prixUnitaire(choix.ligne);
            base = [choix.ligne];
        } else if (choix.type === "montant") {
            montant = choix.montant;
            if (!(montant > 0)) {
                return this.fenetre.erreur("Tapez le montant offert, par exemple 2,50.");
            }
            if (montant > total) {
                return this.fenetre.erreur(`Le montant dépasse celui de la vente (${euros(total)}).`);
            }
        }
        await this.geste(async () => {
            if (montant > 0) {
                await chargerProduitRemise(this.pos);
            }
            const etat = Ventes.lire(order.uuid);
            const rang = (etat.recompenses?.length || 0) + 1;
            await this.api("/caisse/recompense", {
                methode: "POST",
                corps: {
                    code: etat.client.code,
                    reference: `${order.uuid}:${rang}`,
                    ...(recompenseId ? { recompense_id: recompenseId } : {}),
                },
            });
            const recompense = {
                id: recompenseId,
                libelle,
                libelleLigne: `Meetr : ${libelle}`,
                montant: montant || 0,
                aPart: choix.type === "aPart",
                rang,
                base: base ? base[0].uuid : null,
                lignes: [],
            };
            const suite = { ...etat, recompenses: [...(etat.recompenses || []), recompense] };
            if (etat.carte?.type === "stamps") {
                suite.fidelite = { ...etat.fidelite, tampons: 0, recompense_disponible: false };
            }
            this.garderEtat(order, suite);
            if (montant > 0) {
                const lignes = await this.poserFixe(order, { valeur: montant, base, libelle: recompense.libelleLigne, rang });
                recompense.lignes = lignes.map((l) => l.uuid);
                this.garderEtat(order, suite);
            }
            this.notifier(`Récompense offerte : « ${libelle} ».`);
            this.ecranFiche();
        });
    }

    /**
     * Pose une remise d'un montant fixe. Si la caisse n'y arrive pas alors
     * que Meetr a deja valide, le caissier sait quoi faire a la main.
     */
    async poserFixe(order, { valeur, base = null, libelle, rang }) {
        try {
            const lignes = await poserRemise(this.pos, order, { type: "fixed", valeur, base, libelle, cle: `meetr_${rang}` });
            this.enregistrerVente();
            return lignes;
        } catch (e) {
            console.error("Meetr", e);
            throw new Error(
                `La récompense est validée dans Meetr, mais la remise n'a pas pu être ajoutée au ticket : faites une remise de ${euros(valeur)} à la main.`
            );
        }
    }

    // ───────────────────────── Cagnotte ─────────────────────────

    ecranCagnotte() {
        const order = this.vente();
        const etat = order ? Ventes.lire(order.uuid) : null;
        if (!etat?.client) {
            return this.ecranClient();
        }
        const cagnotte = (Number(etat.fidelite?.cagnotte_cents) || 0) / 100;
        const total = totalAchats(order);
        const propose = arrondi(Math.min(cagnotte, total));
        const champ = el("input", {
            class: "form-control form-control-lg o_meetr_montant",
            inputmode: "decimal",
            value: propose > 0 ? montantPourChamp(propose) : "",
            placeholder: "0,00",
            "aria-label": "Montant pris sur la cagnotte, en euros",
            "data-focus": true,
        });
        const deduire = () => this.deduire(lireMontant(champ.value));
        champ.addEventListener("keydown", (e) => e.key === "Enter" && deduire());
        this.fenetre.ecran({
            titre: "Utiliser la cagnotte",
            corps: [
                el(
                    "div",
                    { class: "o_meetr_ligne" },
                    el("span", {}, `Cagnotte de ${etat.client.prenom}`),
                    el("strong", {}, euros(cagnotte))
                ),
                el("div", { class: "o_meetr_ligne" }, el("span", {}, "Vente en cours"), el("strong", {}, euros(total))),
                el("label", { class: "o_meetr_etiquette" }, el("span", {}, "Montant à déduire"), champ),
                total <= 0 && el("div", { class: "o_meetr_alerte" }, "Ajoutez d'abord les articles à la vente."),
                el("p", { class: "o_meetr_note" }, "Le montant est retiré de sa cagnotte dès que vous touchez « Déduire »."),
            ],
            actions: [
                { libelle: "Déduire", principal: true, desactive: total <= 0, action: deduire },
                { libelle: "Retour", action: () => this.ecranFiche() },
            ],
        });
    }

    async deduire(montant) {
        const order = this.vente();
        if (!order) {
            return this.ecranFiche();
        }
        const etat = Ventes.lire(order.uuid);
        const cagnotte = (Number(etat?.fidelite?.cagnotte_cents) || 0) / 100;
        const total = totalAchats(order);
        if (!(montant > 0)) {
            return this.fenetre.erreur("Tapez le montant à déduire, par exemple 2,50.");
        }
        if (montant > cagnotte + 1e-9) {
            return this.fenetre.erreur(`La cagnotte est de ${euros(cagnotte)}.`);
        }
        if (montant > total + 1e-9) {
            return this.fenetre.erreur(`Le montant dépasse celui de la vente (${euros(total)}).`);
        }
        await this.geste(async () => {
            await chargerProduitRemise(this.pos);
            const rang = (etat.recompenses?.length || 0) + 1;
            const r = await this.api("/caisse/recompense", {
                methode: "POST",
                corps: { code: etat.client.code, reference: `${order.uuid}:${rang}`, montant },
            });
            const libelle = r.libelle || r.recompense || "Remise fidélité Meetr";
            const solde = Number.isFinite(Number(r.solde_cents))
                ? Number(r.solde_cents)
                : Math.round(cagnotte * 100 - montant * 100);
            const recompense = { id: null, libelle, libelleLigne: libelle, montant, rang, base: null, lignes: [] };
            const suite = {
                ...etat,
                fidelite: { ...etat.fidelite, cagnotte_cents: solde },
                recompenses: [...(etat.recompenses || []), recompense],
            };
            this.garderEtat(order, suite);
            const lignes = await this.poserFixe(order, { valeur: montant, libelle, rang });
            recompense.lignes = lignes.map((l) => l.uuid);
            this.garderEtat(order, suite);
            this.notifier(`${euros(montant)} pris sur la cagnotte de ${etat.client.prenom}.`);
            this.ecranFiche();
        });
    }

    // ───────────────────────── Nouveau client ─────────────────────────

    ecranNouveau() {
        const order = this.vente();
        if (!order) {
            return this.ecranClient("Aucune vente en cours : commencez une vente, puis inscrivez le client.");
        }
        const champ = (nom, libelle, attributs = {}) => {
            const input = el("input", { class: "form-control", name: nom, autocomplete: "off", ...attributs });
            return { input, bloc: el("label", { class: "o_meetr_etiquette" }, el("span", {}, libelle), input) };
        };
        const prenom = champ("prenom", "Prénom", { maxlength: "100", "data-focus": true, autocapitalize: "words" });
        const nom = champ("nom", "Nom", { maxlength: "100", autocapitalize: "words" });
        const email = champ("email", "E-mail", { type: "email", maxlength: "200", inputmode: "email" });
        const telephone = champ("telephone", "Téléphone (facultatif)", { type: "tel", maxlength: "40", inputmode: "tel" });
        const anniversaire = champ("anniversaire", "Date de naissance (facultatif)", {
            type: "date",
            max: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
        });
        const consentement = el("input", { type: "checkbox", class: "form-check-input", id: "o_meetr_consentement" });
        const montant = arrondi(order.priceIncl || 0);
        this.fenetre.ecran({
            titre: "Nouveau client Meetr",
            corps: [
                this.blocOfferts(),
                el("div", { class: "o_meetr_deux" }, prenom.bloc, nom.bloc),
                email.bloc,
                el("div", { class: "o_meetr_deux" }, telephone.bloc, anniversaire.bloc),
                el(
                    "div",
                    { class: "form-check o_meetr_consentement" },
                    consentement,
                    el(
                        "label",
                        { class: "form-check-label", for: "o_meetr_consentement" },
                        "Je confirme avoir le consentement du client pour créer son compte"
                    )
                ),
                el(
                    "p",
                    { class: "o_meetr_note" },
                    "Il reçoit un e-mail de Meetr pour retrouver sa carte. Son premier passage est validé tout de suite" +
                        (montant > 0 ? ", avec le montant actuel de la vente (" + euros(montant) + ")" : "") +
                        " : ajoutez d'abord tous les articles."
                ),
            ],
            actions: [
                {
                    libelle: "Inscrire",
                    principal: true,
                    action: () =>
                        this.inscrire(order, {
                            prenom: prenom.input.value.trim(),
                            nom: nom.input.value.trim(),
                            email: email.input.value.trim(),
                            telephone: telephone.input.value.trim(),
                            anniversaire: anniversaire.input.value,
                            consentement: consentement.checked,
                        }),
                },
                { libelle: "Retour", action: () => this.ecranClient() },
            ],
        });
    }

    async inscrire(order, champs) {
        if (!champs.prenom || !champs.nom) {
            return this.fenetre.erreur("Le prénom et le nom sont obligatoires.");
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(champs.email)) {
            return this.fenetre.erreur("L'adresse e-mail n'est pas valide.");
        }
        if (champs.anniversaire && champs.anniversaire >= new Date().toISOString().slice(0, 10)) {
            return this.fenetre.erreur("La date de naissance doit être passée.");
        }
        if (!champs.consentement) {
            return this.fenetre.erreur("Le consentement du client est obligatoire.");
        }
        if (order.state !== "draft") {
            return this.ecranClient("Cette vente est déjà encaissée.");
        }
        await this.geste(async () => {
            const r = await this.api("/caisse/nouveau-client", {
                methode: "POST",
                corps: {
                    prenom: champs.prenom,
                    nom: champs.nom,
                    email: champs.email,
                    telephone: champs.telephone || null,
                    anniversaire: champs.anniversaire || null,
                    consentement: true,
                    montant: Math.max(0, arrondi(order.priceIncl || 0)),
                    reference: order.uuid,
                },
            });
            // Relu : un client offert de moins.
            const commerce = await this.chargerCommerce(true).catch(() => null);
            const prenom = r.consumer_name || champs.prenom;
            this.garderEtat(order, {
                // Son code, rendu par Meetr : son QR relu sur cette vente rouvre
                // sa fiche, et ses recompenses restent utilisables.
                client: { code: codeClient(r.code), prenom, deja_client: true },
                carte: commerce?.carte || null,
                fidelite: {},
                inscrit: true,
                // Compte retrouve par son adresse ET carte deja dans son wallet :
                // il etait deja client de ce commerce, ce n'est pas son premier passage.
                dejaClientIci: !!r.reused_account && r.saved_card === false,
                ticket: this.lignesTicket(r),
                recompenses: [],
                pourcentage: 0,
                lignesPourcentage: [],
                // Jamais de gabarit (accents graves) dans un autre : le compresseur
                // d'Odoo y retire des espaces.
                resume:
                    (r.reused_account ? prenom + " avait déjà un compte Meetr" : prenom + " a sa carte Meetr") +
                    ". " +
                    this.resumePassage(r, prenom),
            });
            this.ecranFiche();
        }, (message, e) => {
            if (e?.raison === "card_required") {
                // Le dernier client offert vient d'etre pris : la carte est demandee.
                this.chargerCommerce(true)
                    .catch(() => null)
                    .then(() => this.ecranClient("Ce client n'a pas été inscrit : votre carte bancaire est demandée."));
            } else {
                this.fenetre?.erreur(message);
            }
        });
    }

    // ───────────────────────── Encaissement ─────────────────────────

    /**
     * Appele une fois la vente payee : le passage part a Meetr. Appele deux
     * fois pour une meme vente (avant l'impression du ticket, puis a la fin
     * de l'encaissement) : la seconde ne fait rien, l'etat de la vente est
     * deja efface.
     */
    apresEncaissement(order) {
        const etat = Ventes.lire(order.uuid);
        if (!etat?.client) {
            return;
        }
        if (order.state === "draft") {
            return;
        }
        this.oublierVente(order);
        const prenom = etat.client.prenom || "Client";
        if (etat.inscrit) {
            // Inscrit pendant la vente : Meetr a deja donne son solde.
            Tickets.ecrire(order.uuid, { prenom, lignes: etat.ticket || null });
            return;
        }
        if (!etat.client.code) {
            return;
        }
        const montant = arrondi(order.priceIncl || 0);
        if (montant < 0) {
            return;
        }
        Tickets.ecrire(order.uuid, { prenom, lignes: null });
        this.file.ajouter({
            reference: order.uuid,
            code: etat.client.code,
            montant,
            prenom,
            cree_le: Date.now(),
            essais: 0,
        });
        if (!this.attentes.has(order.uuid)) {
            let fin;
            const promesse = new Promise((ok) => (fin = ok));
            this.attentes.set(order.uuid, { promesse, fin });
        }
        this.envoyerFile();
    }

    /**
     * Avant d'imprimer le ticket d'une vente : attend que Meetr ait repondu
     * pour son passage (solde a jour), `delai` ms au plus. Sans passage en
     * cours, rend la main tout de suite.
     */
    async attendreTicket(order, delai = 2500) {
        const attente = order?.uuid ? this.attentes.get(order.uuid) : null;
        if (!attente) {
            return;
        }
        let minuteur;
        await Promise.race([attente.promesse, new Promise((ok) => (minuteur = setTimeout(ok, delai)))]);
        clearTimeout(minuteur);
    }

    finAttente(reference) {
        const attente = this.attentes.get(reference);
        if (attente) {
            this.attentes.delete(reference);
            attente.fin();
        }
    }

    async envoyerFile({ ecran = false } = {}) {
        if (this.envoiEnCours) {
            // Un envoi tourne deja : il repartira pour les passages ajoutes.
            this.relancer = true;
            return;
        }
        if (!this.liaison.lire()) {
            for (const reference of [...this.attentes.keys()]) {
                this.finAttente(reference);
            }
            return;
        }
        this.envoiEnCours = true;
        this.relancer = false;
        try {
            for (const e of this.file.lire()) {
                try {
                    if (Date.now() - (e.cree_le || 0) > SEPT_JOURS) {
                        this.file.retirer(e.reference);
                        this.notifier(`Le passage de ${e.prenom} n'a pas pu être envoyé à Meetr en 7 jours : il est abandonné.`, "warning");
                        continue;
                    }
                    try {
                        const r = await this.api("/caisse/passage", {
                            methode: "POST",
                            corps: { code: e.code, montant: e.montant, reference: e.reference },
                        });
                        this.file.retirer(e.reference);
                        // Un premier passage prend un client offert : commerce a relire.
                        this.commerceLu = 0;
                        const lignes = this.lignesTicket(r);
                        if (lignes) {
                            Tickets.ecrire(e.reference, { prenom: e.prenom, lignes });
                        }
                        this.notifier(this.resumePassage(r, e.prenom), r.stamped === false ? "warning" : "success");
                    } catch (err) {
                        if (err.injoignable || err.statut >= 500 || err.statut === 409 || err.statut === 429) {
                            this.file.mettreAJour(e.reference, { essais: (e.essais || 0) + 1, prevenu: true });
                            if (!e.prevenu) {
                                this.notifier(`Meetr ne répond pas : le passage de ${e.prenom} repartira tout seul.`, "warning");
                            }
                            if (err.injoignable) {
                                break;
                            }
                        } else if (err.statut === 401) {
                            this.notifier(
                                "Cette caisse n'est plus reliée à Meetr : reliez-la de nouveau pour envoyer les passages en attente.",
                                "danger"
                            );
                            break;
                        } else {
                            this.file.retirer(e.reference);
                            this.notifier(`Passage de ${e.prenom} non validé : ${err.message}`, "warning");
                        }
                    }
                } finally {
                    this.finAttente(e.reference);
                }
            }
        } finally {
            this.envoiEnCours = false;
            if (this.relancer) {
                this.envoyerFile({ ecran });
            } else {
                // Passages pas tentes (Meetr injoignable) : le ticket part sans solde.
                for (const reference of [...this.attentes.keys()]) {
                    this.finAttente(reference);
                }
                if (ecran && this.fenetre?.ouverte) {
                    this.ecranClient();
                }
            }
        }
    }

    /**
     * Le solde du client apres l'achat, en lignes courtes pour le ticket de
     * caisse (32 caracteres sur un ticket de 58 mm). null : rien de sur a
     * imprimer, le ticket renvoie a l'appli.
     */
    lignesTicket(r) {
        if (!r || r.stamped === false) {
            return null;
        }
        const boost = r.boost > 1 ? " (boost x" + r.boost + ")" : "";
        if (r.card_type === "stamps") {
            if (r.done) {
                return ["Carte pleine !", "Récompense au prochain passage :", r.reward || "votre récompense"];
            }
            const lignes = [pluriel(Number(r.stamps_count) || 0, "tampon", "tampons") + " sur " + r.goal_count + boost];
            if (r.milestone_unlocked?.reward) {
                lignes.push("Palier atteint : " + r.milestone_unlocked.reward);
            }
            return lignes;
        }
        if (r.card_type === "points") {
            const p = r.panier || {};
            if ((p.statut && p.statut >= 300) || p.solde === undefined) {
                return null;
            }
            const lignes = ["Solde : " + pluriel(Number(p.solde) || 0, "point", "points")];
            if (p.points_ajoutes !== undefined) {
                lignes.push("Aujourd'hui : +" + pluriel(Number(p.points_ajoutes) || 0, "point", "points") + boost);
            }
            if (Array.isArray(p.debloques) && p.debloques.length) {
                const noms = p.debloques.map((d) => d.reward || d.recompense).filter(Boolean);
                if (noms.length) {
                    lignes.push("Nouvelle récompense : " + noms.join(", "));
                }
            }
            return lignes;
        }
        if (r.card_type === "cashback") {
            const p = r.panier || {};
            if ((p.statut && p.statut >= 300) || p.solde_cents === undefined) {
                return null;
            }
            const lignes = ["Cagnotte : " + centimesEnEuros(p.solde_cents)];
            if (p.credit_cents !== undefined) {
                lignes.push("Aujourd'hui : +" + centimesEnEuros(p.credit_cents) + boost);
            }
            return lignes;
        }
        if (r.card_type === "discount") {
            return ["Merci de votre fidélité !"];
        }
        return null;
    }

    /** Ce que le passage a donne, en une phrase. */
    resumePassage(r, prenom) {
        if (!r || r.stamped === false) {
            return r?.message || `Passage de ${prenom} non validé.`;
        }
        const qui = r.consumer_name || prenom;
        const boost = r.boost > 1 ? ` (boost x${r.boost})` : "";
        if (r.card_type === "stamps") {
            let phrase = `${qui} : ${pluriel(Number(r.stamps_count) || 0, "tampon", "tampons")} sur ${r.goal_count}${boost}.`;
            if (r.milestone_unlocked?.reward) {
                phrase += ` Palier atteint : ${r.milestone_unlocked.reward}.`;
            }
            if (r.done) {
                phrase += ` Carte pleine : « ${r.reward || "la récompense"} » l'attend à son prochain passage.`;
            }
            return phrase;
        }
        if (r.card_type === "points") {
            const p = r.panier || {};
            if (p.statut && p.statut >= 300) {
                return `Passage de ${qui} validé, mais les points n'ont pas été ajoutés : ${p.message || "erreur Meetr"}.`;
            }
            let phrase = p.points_ajoutes !== undefined
                ? `${qui} : +${pluriel(Number(p.points_ajoutes) || 0, "point", "points")}${boost}, ${pluriel(Number(p.solde) || 0, "point", "points")} en tout.`
                : `Passage de ${qui} validé.`;
            if (Array.isArray(p.debloques) && p.debloques.length) {
                phrase += ` Nouvelle récompense : ${p.debloques.map((d) => d.reward || d.recompense).filter(Boolean).join(", ")}.`;
            }
            return phrase;
        }
        if (r.card_type === "cashback") {
            const p = r.panier || {};
            if (p.statut && p.statut >= 300) {
                // Le message de Meetr finit deja par un point : pas de « .. ».
                const raison = String(p.message || "erreur Meetr").replace(/[.\s]+$/, "");
                return `Passage de ${qui} validé, mais la cagnotte n'a pas été créditée : ${raison}.`;
            }
            return p.credit_cents !== undefined
                ? `${qui} : +${centimesEnEuros(p.credit_cents)} de cagnotte, ${centimesEnEuros(p.solde_cents)} en tout.`
                : `Passage de ${qui} validé.`;
        }
        return `Passage de ${qui} validé.`;
    }
}
