# Meetr, fidelite en caisse : la carte de fidelite Meetr dans le Point de
# Vente d'Odoo. Module SANS PYTHON (module « de donnees ») : il s'importe en
# .zip, y compris sur Odoo Online, formule gratuite comprise. Seul autre
# fichier .py : __init__.py, SANS code, pour qu'Odoo reconnaisse le dossier
# copie sur le disque (Odoo.sh, serveur) ; l'import .zip l'ignore.
# Les fichiers sont listes un par un : l'import refuse les * et **.
# Sources communes a Odoo 19 et 20 dans sources/meetr_caisse/commun, seul le
# gabarit du bouton (meetr_bouton.xml) et le ticket (meetr_ticket.*) changent
# d'une version a l'autre.
# Boutique apps.odoo.com : nom, resume et description en ANGLAIS (la boutique
# les affiche et exige l'anglais) ; i18n/fr.po les traduit pour les bases
# Odoo en francais. Les ecrans du module restent en francais.
# 'images' donne la banniere, un GIF anime (2 x 1, 1120 x 560) fait par
# boutique\animations\rendre.mjs (la boutique sert le fichier tel quel),
# la page vient de static/description/index.html. Module GRATUIT sur la
# boutique (decision de Sylvain, 2026-12-04) : aucune cle 'price' ni
# 'currency'. Le commercant paie Meetr directement, jamais par Odoo.
{
    'name': 'Meetr Loyalty for POS',
    'version': '19.0.1.1.1',
    'summary': 'Meetr loyalty card in the Point of Sale: find the customer by QR code or name, give the reward as a discount, record the visit at payment',
    'description': "Links the Point of Sale to Meetr with the code shown in Meetr (Ma caisse tile of the dashboard). The cashier finds the customer by QR code (barcode scanner or camera) or by name, sees their stamps, points or cash back, gives the reward as a discount before payment, and the visit is recorded when the sale is paid. The receipt shows the customer's first name and new balance. The module screens are in French. Requires a Meetr merchant account (meetr.fr). Learn more: meetr.fr/odoo. Data sent to Meetr (api.meetr.fr), only once the till is linked, and for sales with a Meetr customer: customer code or the text typed to search for them, sale amount including taxes and reference, reward used; for a new customer signed up with their consent: first name, last name, email, and if given phone number and date of birth. Item details are not sent. Privacy policy: meetr.fr/confidentialite",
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
    'images': ['static/description/banner.gif'],
    'installable': True,
    'application': False,
}
