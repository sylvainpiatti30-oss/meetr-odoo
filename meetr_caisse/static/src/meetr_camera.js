/** @odoo-module */
/**
 * Meetr, fidelite en caisse : lire le QR d'un client avec la camera de
 * l'appareil (tablette, telephone, webcam), depuis la fenetre Meetr.
 *
 * Le bouton camera d'Odoo ne suffit pas : il est masque quand la caisse est
 * en mode Restaurant, et il ne lit que dans un bandeau etroit prevu pour les
 * codes-barres. Ici toute l'image est lue, et la camera s'arrete au premier
 * QR Meetr.
 *
 * La lecture reprend les outils d'Odoo, identiques en 19 et en 20 : le
 * detecteur du navigateur quand il sait lire les QR (Chrome sur Android),
 * sinon la bibliotheque ZXing livree avec Odoo.
 */
import { loadJS } from "@web/core/assets";
import { buildZXingBarcodeDetector } from "@web/core/barcode/ZXingBarcodeDetector";

const CLE_FACE = "meetr_caisse:camera";

/** Une camera utilisable : navigateur recent, page en https. */
export function cameraDisponible() {
    return !!(window.isSecureContext && navigator.mediaDevices?.getUserMedia);
}

/** La camera choisie la derniere fois sur cet appareil : arriere par defaut. */
export function faceRetenue() {
    try {
        return localStorage.getItem(CLE_FACE) === "user" ? "user" : "environment";
    } catch {
        return "environment";
    }
}

function retenirFace(face) {
    try {
        localStorage.setItem(CLE_FACE, face);
    } catch {
        // Navigation privee : on reprendra la camera arriere.
    }
}

let detecteur = null;

async function preparerDetecteur() {
    if (detecteur) {
        return detecteur;
    }
    if ("BarcodeDetector" in window) {
        try {
            const formats = await window.BarcodeDetector.getSupportedFormats();
            if (formats.includes("qr_code")) {
                detecteur = new window.BarcodeDetector({ formats: ["qr_code"] });
                return detecteur;
            }
        } catch {
            // On passe a ZXing.
        }
    }
    await loadJS("/web/static/lib/zxing-library/zxing-library.js");
    const Detecteur = buildZXingBarcodeDetector(window.ZXing);
    detecteur = new Detecteur({ formats: ["qr_code"] });
    return detecteur;
}

function messageCamera(e) {
    switch (e?.name) {
        case "NotAllowedError":
        case "SecurityError":
            return "La caméra est bloquée pour ce site. Autorisez-la dans le navigateur (icône à gauche de l'adresse), puis réessayez.";
        case "NotFoundError":
        case "OverconstrainedError":
            return "Aucune caméra trouvée sur cet appareil.";
        case "NotReadableError":
        case "AbortError":
            return "La caméra est déjà utilisée par une autre application. Fermez-la, puis réessayez.";
        default:
            return "Impossible d'ouvrir la caméra : " + (e?.message || e);
    }
}

export class CameraQr {
    /**
     * @param {HTMLVideoElement} video
     * @param {object} rappels
     * @param {(texte: string) => boolean} rappels.surCode  QR lu ; renvoyer true pour continuer a lire
     * @param {(message: string) => void} rappels.surErreur
     */
    constructor(video, { surCode, surErreur }) {
        this.video = video;
        this.surCode = surCode;
        this.surErreur = surErreur;
        this.face = faceRetenue();
        this.actif = false;
        this.flux = null;
        this.minuteur = null;
        this.tour = 0;
    }

    async demarrer() {
        this.arreter();
        this.actif = true;
        const tour = ++this.tour;
        let d;
        try {
            d = await preparerDetecteur();
            const flux = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: this.face } },
                audio: false,
            });
            if (!this.actif || tour !== this.tour) {
                // Arretee pendant que le navigateur ouvrait la camera.
                flux.getTracks().forEach((t) => t.stop());
                return false;
            }
            this.flux = flux;
        } catch (e) {
            this.actif = false;
            this.surErreur(messageCamera(e));
            return false;
        }
        this.video.srcObject = this.flux;
        try {
            await this.video.play();
        } catch {
            // Lecture automatique refusee : la video reste lisible par le detecteur.
        }
        this.lire(d, tour);
        return true;
    }

    lire(d, tour) {
        const suivant = async () => {
            if (!this.actif || tour !== this.tour) {
                return;
            }
            if (this.video.readyState >= 2 && this.video.videoWidth) {
                let texte = null;
                try {
                    texte = (await d.detect(this.video))?.[0]?.rawValue || null;
                } catch {
                    // Image pas encore prete : on reessaie.
                }
                if (texte && this.actif && tour === this.tour) {
                    if (this.surCode(texte) !== true) {
                        this.arreter();
                        return;
                    }
                }
            }
            this.minuteur = setTimeout(suivant, 150);
        };
        suivant();
    }

    /** Plus d'une camera (avant et arriere) : on peut changer. */
    async plusieurs() {
        try {
            const appareils = await navigator.mediaDevices.enumerateDevices();
            return appareils.filter((a) => a.kind === "videoinput").length > 1;
        } catch {
            return false;
        }
    }

    async changer() {
        this.face = this.face === "user" ? "environment" : "user";
        retenirFace(this.face);
        return this.demarrer();
    }

    arreter() {
        this.actif = false;
        clearTimeout(this.minuteur);
        this.minuteur = null;
        if (this.flux) {
            this.flux.getTracks().forEach((t) => t.stop());
            this.flux = null;
        }
        if (this.video) {
            this.video.srcObject = null;
        }
    }
}
