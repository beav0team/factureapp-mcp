# FactureApp — serveur MCP

> **English summary** — A remote [Model Context Protocol](https://modelcontextprotocol.io)
> server for FactureApp, a Moroccan invoicing and inventory app. It exposes a
> shop's catalogue, documents, clients, stock, credit limits, supplier invoices
> and VAT summary, and the draft lifecycle — create, edit, delete, duplicate,
> credit — to Claude, ChatGPT or n8n, authenticated with a per-shop `fb_…` token.
> Twenty-two tools.
> It is a thin relay over the public REST API: no business rule lives here, and
> **a draft is never issued on the model's word alone** — emission needs a token
> allowed to emit and a six-digit code the shop owner reads in the app. Published in the official MCP Registry as
> `ma.factureapp/facturation`. MIT.

[![tests](https://github.com/beav0team/factureapp-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/beav0team/factureapp-mcp/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![FactureApp MCP connector](https://glama.ai/mcp/connectors/ma.factureapp.mcp/facture-app/badges/score.svg)](https://glama.ai/mcp/connectors/ma.factureapp.mcp/facture-app)
[![mcptry](https://mcptry.com/badge/ma.factureapp/facturation)](https://mcptry.com/servers/ma.factureapp/facturation)

Serveur MCP distant pour **FactureApp**, le logiciel de facturation et de
gestion de stock marocain. Il permet à un assistant — Claude, ChatGPT, n8n — de
lire le catalogue, les documents, les clients et le stock d'une boutique, et
mener le cycle de vie d'un brouillon — créer, corriger, supprimer, dupliquer,
créditer par un avoir —, suivre et régler le crédit d'un client, gérer les
factures fournisseurs et la TVA, et émettre un brouillon avec l'accord du
commerçant. Vingt-deux outils.

- Adresse : `https://mcp.factureapp.ma/mcp` (transport Streamable HTTP)
- Registre officiel : `ma.factureapp/facturation`
- Documentation : <https://factureapp.ma/mcp> · API : <https://factureapp.ma/api>
- Fiche et note de qualité : <https://glama.ai/mcp/connectors/ma.factureapp.mcp/facture-app>

## Ce qu'il fait, ce qu'il refuse
| Outil | Ce qu'il fait | Accès |
|---|---|---|
| `catalogue` | Boutique, articles, prix, unité, stock, TVA par défaut | lecture |
| `rechercher_article` | Cinq candidats pour un mot du commerçant (arabe, darija, français) | lecture |
| `creer_brouillon` | Facture, devis, bon de commande, ticket ou proforma — sans prix | écriture |
| `mouvement_stock` | Réception, inventaire ou correction | écriture |
| `lister_documents` | Documents filtrés par type, statut, client, période ou texte | lecture |
| `lister_clients` | Clients, recherche par nom, ICE ou téléphone | lecture |
| `creer_client` | Crée un client ; un nom déjà présent rend la fiche existante | écriture |
| `etat_stock` | Stock, articles sous leur seuil, valeur du stock | lecture |
| `modifier_brouillon` | Remplace les lignes d'un brouillon | écriture |
| `supprimer_brouillon` | Supprime un brouillon, jamais un document émis | écriture |
| `dupliquer_document` | Copie un document en brouillon | écriture |
| `creer_avoir` | Crée l'avoir d'une facture émise | écriture |
| `encaisser` | Enregistre un règlement total ou partiel sur un document émis | écriture |
| `solde_client` | Encours d'un client : facturé, payé, reste, retards, plafond et disponible | lecture |
| `credit_client` | Crédit d'un client : plafond, encours, disponible, dépassement | lecture |
| `definir_credit_client` | Règle le plafond de crédit (0 à 100 000 000 DH) ou l'efface avec null | écriture |
| `lister_factures_fournisseur` | Factures fournisseurs : filtres fournisseur, période et annulation | lecture |
| `creer_facture_fournisseur` | Enregistre une facture fournisseur (plans Essentiel et Pro), TVA 20/10/0 et TTC calculés | écriture |
| `annuler_facture_fournisseur` | Annule une facture fournisseur sans l'effacer | écriture |
| `resume_tva` | TVA collectée, déductible et solde d'une période | lecture |
| `lire_document` | En-tête, lignes et paiements d'un document de la boutique | lecture |
| `emettre` | Émet un brouillon avec un code à six chiffres lu par le commerçant ; sans code, ouvre la demande | confirmation |


Le serveur **n'émet pas de lui-même** : `emettre` ne fonctionne que si le jeton
y est autorisé, et seulement sur un brouillon préparé par ce même jeton. Sans
code, l'appel ouvre une demande d'approbation ; le commerçant lit un code à six
chiffres dans **Paramètres → Accès API** et le transmet. L'émission est
irréversible : un document émis se corrige par un avoir, jamais par suppression.
Les prix et la TVA viennent du catalogue, jamais du modèle. Un jeton ne voit
qu'une boutique.

## Authentification

Un jeton par boutique, créé dans **Paramètres → Accès API** de l'application :

- portée `lecture` : catalogue, recherche, relecture ;
- portée `ecriture` : la lecture, plus les brouillons et le stock ;
- droit d'**émettre**, séparé et faux par défaut : seul un jeton qui le porte
  peut appeler `emettre`, dans la limite quotidienne fixée pour le jeton.

Le jeton voyage en `Authorization: Bearer fb_…`. Il est révocable à tout
moment ; cinq jetons actifs au plus par boutique. Limites : 60 appels par
minute et 5 000 par 24 heures.

## Brancher un client

```json
{
  "mcpServers": {
    "factureapp": {
      "type": "http",
      "url": "https://mcp.factureapp.ma/mcp",
      "headers": { "Authorization": "Bearer fb_…" }
    }
  }
}
```

Pour un connecteur qui demande une URL et un en-tête, ce sont les deux valeurs
ci-dessus. Vérifier que le serveur répond :

```bash
curl -s https://mcp.factureapp.ma/mcp \
  -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
```

## Ce que fait ce dépôt

Le Worker relaie chaque outil vers `https://api.factureapp.ma/v1` avec le jeton
du client. Il ne connaît ni prix, ni règle métier, ni base de données : tout
vit dans l'API. C'est volontaire — un serveur MCP qui recopierait les règles
finirait par diverger.

Ce dépôt publie **le serveur**, pas le produit : l'application, la base et
l'API restent privées.

## Développer

```bash
node --test          # tests, sans réseau
npx wrangler dev     # serveur local sur http://localhost:8787/mcp
```

Les tests simulent l'API : aucun jeton ni accès réseau n'est nécessaire.

## Déployer le vôtre

`wrangler.toml` route le Worker sur `mcp.factureapp.ma`. Pour votre propre
domaine, changez la route et `compatibility_date`, puis :

```bash
npx wrangler deploy
```

Le serveur reste sans état : une requête, une réponse JSON, pas de session.

## Licence

MIT — voir [LICENSE](LICENSE).
