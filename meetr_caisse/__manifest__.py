# Meetr, fidelite en caisse : la carte de fidelite Meetr dans le Point de
# Vente d'Odoo. Module SANS PYTHON (module « de donnees ») : il s'importe en
# .zip, y compris sur Odoo Online, formule gratuite comprise. Seul autre
# fichier .py : __init__.py, SANS code, pour qu'Odoo reconnaisse le dossier
# copie sur le disque (Odoo.sh, serveur) ; l'import .zip l'ignore.
# Les fichiers sont listes un par un : l'import refuse les * et **.
# Sources communes a Odoo 19 et 20 dans sources/meetr_caisse/commun, seul le
# gabarit du bouton (meetr_bouton.xml) et le ticket (meetr_ticket.*) changent
# d'une version a l'autre.
# Boutique apps.odoo.com : 'images' donne la banniere (2 x 1, 1120 x 560),
# la page vient de static/description/index.html. Module GRATUIT sur la
# boutique (decision de Sylvain, 2026-12-04) : aucune cle 'price' ni
# 'currency'. Le commercant paie Meetr directement, jamais par Odoo.
{
    'name': 'Meetr, fidélité en caisse',
    'version': '19.0.1.1.0',
    'summary': "Carte de fidélité Meetr dans la caisse : client par QR, récompense en remise, passage validé à l'encaissement",
    'description': "Relie la caisse à Meetr avec le code affiché dans Meetr (case « Ma caisse » du tableau de bord). Le caissier retrouve le client par son QR (douchette ou caméra) ou par son nom, voit ses tampons, points ou cagnotte, offre sa récompense en remise avant le paiement, et le passage est validé à l'encaissement. Le ticket de caisse donne le prénom du client et son nouveau solde. Nécessite un compte commerçant Meetr (meetr.fr). Données envoyées à Meetr (api.meetr.fr), seulement une fois la caisse reliée, et pour les ventes associées à un client Meetr : code du client ou texte tapé pour le chercher, montant TTC et référence de la vente, récompense utilisée ; pour un nouveau client inscrit avec son accord, prénom, nom, e-mail, et s'ils sont donnés téléphone et date de naissance. Le détail des articles n'est pas envoyé. Politique de confidentialité : meetr.fr/confidentialite",
    'author': 'Meetr',
    'website': 'https://meetr.fr',
    'license': 'LGPL-3',
    'category': 'Sales/Point of Sale',
    'depends': ['point_of_sale'],
    'data': [
        'data/produit_remise.xml',
    ],
    'assets': {
        'point_of_sale._assets_pos': [
            'meetr_caisse/static/src/meetr_api.js',
            'meetr_caisse/static/src/meetr_remises.js',
            'meetr_caisse/static/src/meetr_fenetre.js',
            'meetr_caisse/static/src/meetr_camera.js',
            'meetr_caisse/static/src/meetr_parcours.js',
            'meetr_caisse/static/src/meetr_caisse.js',
            'meetr_caisse/static/src/meetr_caisse.css',
            'meetr_caisse/static/src/meetr_bouton.xml',
            'meetr_caisse/static/src/meetr_ticket.js',
            'meetr_caisse/static/src/meetr_ticket.xml',
        ],
    },
    'images': ['static/description/banner.png'],
    'installable': True,
    'application': False,
}
