// Serveur MCP de FactureApp — le même API, en Model Context Protocol.
//
// `mcp.factureapp.ma/mcp` parle JSON-RPC 2.0 sur le transport « Streamable
// HTTP » du protocole : un POST, une réponse JSON. Pas de session, pas d'état,
// pas de flux SSE — un Worker Cloudflare n'a rien à garder entre deux appels,
// et le protocole autorise explicitement cette forme.
//
// Le Worker n'a AUCUNE règle métier : il relaie vers `api.factureapp.ma/v1`,
// avec le jeton `fb_…` de la boutique que le client MCP présente en
// `Authorization: Bearer`. Prix, TVA, stock, idempotence et quotas restent
// dans la base. Ce qui n'existe pas côté API — l'émission — n'existe pas ici.
//
// Pourquoi un serveur MCP alors que l'API a un OpenAPI : parce que Claude,
// ChatGPT et n8n savent brancher un serveur MCP sans lire une spec, et parce
// qu'un agent y trouve les règles écrites pour lui (brouillon seulement,
// jamais de prix inventé, une clé d'idempotence par commande).

const API = 'https://api.factureapp.ma'
const VERSION = '1.3.2'
const PROTOCOLES = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const DEFAUT = '2025-06-18'

const INSTRUCTIONS = `FactureApp est un logiciel de facturation et de gestion de stock marocain.

Règles que ce serveur ne transmet pas au modèle :

- Les prix et la TVA viennent du catalogue de la boutique. N'inventez jamais un
  prix et ne l'envoyez jamais : les outils n'acceptent qu'un article et une
  quantité.
- L'émission est un acte à part. L'outil « emettre » ne fonctionne que si le
  jeton y est autorisé, et seulement sur un brouillon que ce même jeton a
  préparé. Sans code, l'appel ouvre une demande : le commerçant lit un code à
  six chiffres dans Paramètres → Accès API et vous le donne ; rappelez avec ce
  code. Ne demandez jamais un code que le commerçant n'a pas lu lui-même.
- Un même appel rejoué doit porter la même clé d'idempotence. Si vous n'en
  fournissez pas, le serveur en dérive une des arguments et de la date du jour.
- Un document émis ne se réécrit pas : il se corrige par un avoir, que
  « creer_avoir » prépare en brouillon.
- Un jeton ne voit qu'une boutique. Un article d'une autre boutique est refusé.
- Vous pouvez lister et chercher documents et clients, lire ou régler le plafond
  de crédit d'un client, corriger ou supprimer un brouillon, le dupliquer, et
  créer l'avoir d'une facture émise. Un brouillon supprimé ou dupliqué ne touche
  jamais un document émis.
- Les factures fournisseurs demandent les paliers Essentiel ou Pro pour
  l'écriture ; la TVA déductible (resume_tva) demande le palier Pro : créer une
  facture fournisseur calcule TVA (20, 10 ou 0) et TTC côté serveur ; une
  facture fournisseur s'annule, ne se supprime pas.
- « resume_tva » rend la TVA collectée, la TVA déductible et le solde d'une
  période ; la période par défaut est le mois en cours (palier Pro requis).
- Chaque outil annonce sa classe : « Lecture seule », « Écriture » ou
  « Confirmation du commerçant ». Annoncez la classe à l'utilisateur avant
  d'appeler un outil d'écriture, et ne présentez jamais une émission comme
  faite tant qu'aucun numéro n'est revenu.
- En cas de 429, lisez l'en-tête Retry-After (en secondes) et ne réessayez
  qu'après ce délai : il peut courir jusqu'au lendemain pour un plafond
  journalier de documents ou d'appels ; /v1/usage donne les budgets restants.

Le catalogue et les commandes du commerçant sont en français ou en arabe ;
répondez dans la langue de la conversation.`

// Classe d'accès de chaque outil. Un modèle qui lit `tools/list` ne voit
// aujourd'hui que des noms et des schémas : « creer_brouillon » et « emettre »
// se ressemblent. La classe est donc écrite dans la description (visible par
// tous les clients) et dans `_meta` (lisible par ceux qui la comprennent).
const ACCES = {
  lecture: {
    libelle: 'Lecture seule',
    detail: 'Ne modifie rien : ni document, ni stock, ni client.',
  },
  ecriture: {
    libelle: 'Écriture',
    detail:
      'Crée ou modifie des données réversibles. Ne touche jamais un document émis ; un brouillon se supprime, un document émis se corrige par un avoir.',
  },
  confirmation: {
    libelle: 'Confirmation du commerçant',
    detail:
      "N'aboutit qu'avec un code à six chiffres lu par le commerçant dans Paramètres → Accès API. Sans code, l'appel ouvre une demande et rien n'est émis.",
  },
}

const OUTILS = [
  {
    name: 'catalogue',
    acces: 'lecture',
    title: 'Lire le catalogue',
    description:
      "Boutique et articles avec prix, unité, stock et TVA par défaut. À appeler avant toute écriture : les identifiants d'articles et les prix viennent d'ici, jamais du modèle.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'rechercher_article',
    acces: 'lecture',
    title: 'Retrouver un article',
    description:
      "Cinq candidats au plus pour un mot du commerçant, du meilleur au moins bon, avec un score et l'alias reconnu. Sert quand un article est nommé en darija ou approximativement.",
    inputSchema: {
      type: 'object',
      properties: {
        texte: { type: 'string', description: 'Le mot ou la phrase du commerçant (arabe, darija ou français).' },
      },
      required: ['texte'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'creer_brouillon',
    acces: 'ecriture',
    title: 'Préparer un brouillon',
    description:
      "Crée un brouillon de facture, devis, bon de commande, ticket ou proforma. Il n'est pas émis : le commerçant le relit et le confirme dans l'application, où il reçoit son numéro.",
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['facture', 'devis', 'bon_commande', 'ticket', 'proforma'],
          description: 'Type de document.',
        },
        lignes: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          description: 'Une ligne par article, sans prix.',
          items: {
            type: 'object',
            properties: {
              article_id: { type: 'string', description: "Identifiant venu de l'outil catalogue." },
              quantite: { type: 'number', exclusiveMinimum: 0, description: 'Quantité vendue, strictement positive.' },
            },
            required: ['article_id', 'quantite'],
            additionalProperties: false,
          },
        },
        client_id: { type: 'string', description: 'Client existant de la boutique (facultatif).' },
        reference: { type: 'string', description: 'Référence de la commande côté commerçant (facultatif).' },
        date: { type: 'string', description: 'AAAA-MM-JJ ; vide = aujourd’hui.' },
        idempotence: {
          type: 'string',
          maxLength: 120,
          description: 'Clé stable pour cette commande. Sans elle, le serveur en dérive une des arguments et de la date.',
        },
      },
      required: ['type', 'lignes'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'mouvement_stock',
    acces: 'ecriture',
    title: 'Ajuster le stock',
    description:
      "Réception, inventaire ou correction de stock. Un delta nul, une prestation, un passage sous zéro ou un article d'une autre boutique sont refusés. Une facture ou un avoir ne passent pas par ici : leur stock suit le document.",
    inputSchema: {
      type: 'object',
      properties: {
        article_id: { type: 'string', description: "Identifiant de l'article, venu de l'outil catalogue." },
        delta: { type: 'number', description: 'Positif pour une entrée, négatif pour une sortie. Jamais zéro.' },
        motif: {
          type: 'string',
          enum: ['purchase', 'stocktake', 'adjustment'],
          description: 'purchase = réception fournisseur, stocktake = inventaire, adjustment = correction.',
        },
        note: { type: 'string', description: 'Texte libre, par exemple « Livraison fournisseur ».' },
        cout: { type: 'number', description: 'Coût unitaire HT pour une réception (facultatif).' },
        idempotence: { type: 'string', maxLength: 120, description: 'Clé stable pour cette commande ; sans elle, le serveur en dérive une.' },
      },
      required: ['article_id', 'delta', 'motif'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'lister_documents',
    acces: 'lecture',
    title: 'Lister les documents',
    description:
      "Documents de la boutique, du plus récent au plus ancien : type, statut, client, période, recherche par numéro ou nom. Paginé (50 par défaut, 200 au maximum). À appeler avant « relire » quand l'identifiant n'est pas connu.",
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['facture', 'devis', 'bon_commande', 'ticket', 'avoir', 'proforma', 'acompte', 'regul', 'simplifiee', 'export'],
          description: 'Ne garder qu’un type de document.',
        },
        statut: {
          type: 'string',
          enum: ['brouillon', 'emis'],
          description: 'brouillon = en attente de confirmation, emis = numéroté et figé.',
        },
        client: { type: 'string', description: 'Identifiant du client.' },
        depuis: { type: 'string', description: 'Date de création minimale, AAAA-MM-JJ.' },
        jusqua: { type: 'string', description: 'Date de création maximale, AAAA-MM-JJ.' },
        recherche: { type: 'string', description: 'Numéro, référence ou nom du client.' },
        limite: { type: 'integer', minimum: 1, maximum: 200, description: 'Documents par page (50 par défaut).' },
        offset: { type: 'integer', minimum: 0, description: 'Documents à sauter, pour la page suivante.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'lister_clients',
    acces: 'lecture',
    title: 'Lister les clients',
    description:
      "Clients de la boutique, avec ICE, IF, téléphone et régime de TVA. Recherche par nom, ICE ou téléphone. Sert à retrouver l'identifiant avant un brouillon.",
    inputSchema: {
      type: 'object',
      properties: {
        recherche: { type: 'string', description: 'Nom, ICE ou téléphone.' },
        role: { type: 'string', enum: ['client', 'fournisseur'], description: 'client par défaut ; fournisseur pour les achats.' },
        limite: { type: 'integer', minimum: 1, maximum: 200, description: 'Fiches par page (200 au maximum).' },
        offset: { type: 'integer', minimum: 0, description: 'Fiches à sauter, pour la page suivante.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'creer_client',
    acces: 'ecriture',
    title: 'Créer un client',
    description:
      "Crée un client dans la boutique. Un nom déjà présent rend la fiche existante avec existant = true : réessayer ne crée pas de doublon.",
    inputSchema: {
      type: 'object',
      properties: {
        nom: { type: 'string', minLength: 1, maxLength: 160, description: 'Nom du client ; un nom déjà présent rend la fiche existante.' },
        adresse: { type: 'string', description: 'Adresse postale (facultatif).' },
        ice: { type: 'string', description: 'Identifiant commun de l’entreprise, 15 chiffres (facultatif).' },
        if_fiscal: { type: 'string', description: 'Identifiant fiscal (facultatif).' },
        rc: { type: 'string', description: 'Numéro du registre de commerce (facultatif).' },
        patente: { type: 'string', description: 'Numéro de patente (facultatif).' },
        cnss: { type: 'string', description: 'Numéro CNSS (facultatif).' },
        telephone: { type: 'string', description: 'Téléphone (facultatif).' },
        email: { type: 'string', description: 'Adresse électronique (facultatif).' },
        exonere_tva: { type: 'boolean', description: 'Client exonéré de TVA (facultatif).' },
        plafond_credit: { type: ['number', 'null'], minimum: 0, maximum: 100000000, description: 'Plafond de crédit en dirhams (facultatif ; null pour aucun plafond).' },
      },
      required: ['nom'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'etat_stock',
    acces: 'lecture',
    title: 'État du stock',
    description:
      "Stock par article, articles sous leur seuil de réapprovisionnement, et valeur du stock. Répond à « qu'est-ce qui manque ? » sans sortir le catalogue entier.",
    inputSchema: {
      type: 'object',
      properties: {
        alerte: { type: 'boolean', description: 'Ne garder que les articles sous leur seuil.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'modifier_brouillon',
    acces: 'ecriture',
    title: 'Modifier un brouillon',
    description:
      "Remplace les lignes et l'en-tête d'un brouillon avec le même calcul que la création. Refusé dès que le document est émis : un document émis se corrige par un avoir.",
    inputSchema: {
      type: 'object',
      properties: {
        document_id: { type: 'string', description: 'Identifiant du brouillon à modifier.' },
        entete: {
          type: 'object',
          description: 'Champs à changer seulement : ceux qui manquent gardent leur valeur actuelle.',
          properties: {
            type: { type: 'string', enum: ['facture', 'devis', 'bon_commande', 'ticket', 'proforma'], description: 'Type du document.' },
            client_id: { type: 'string', description: 'Client existant de la boutique ; vide = sans client.' },
            reference: { type: 'string', description: 'Référence de la commande côté commerçant.' },
            note_client: { type: 'string', description: 'Note imprimée sur le document.' },
            date_emission: { type: 'string', description: 'jj/mm/aaaa ; vide = aujourd’hui.' },
            conditions_paiement: { type: 'string', description: 'Par exemple « 30j » ou « comptant ».' },
          },
          additionalProperties: false,
        },
        lignes: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          description: 'Remplace toutes les lignes du brouillon ; les prix sont relus au catalogue.',
          items: {
            type: 'object',
            properties: {
              article_id: { type: 'string', description: "Identifiant de l'article, venu de l'outil catalogue." },
              quantite: { type: 'number', exclusiveMinimum: 0, description: 'Quantité vendue, strictement positive.' },
            },
            required: ['article_id', 'quantite'],
            additionalProperties: false,
          },
        },
        idempotence: { type: 'string', maxLength: 120, description: 'Clé stable pour cette commande ; sans elle, le serveur en dérive une.' },
      },
      required: ['document_id', 'entete', 'lignes'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'supprimer_brouillon',
    acces: 'ecriture',
    title: 'Supprimer un brouillon',
    description:
      "Supprime un brouillon, jamais un document émis. Un second appel rend supprime = false sans erreur.",
    inputSchema: {
      type: 'object',
      properties: { document_id: { type: 'string', description: 'Identifiant du brouillon à supprimer.' } },
      required: ['document_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: 'dupliquer_document',
    acces: 'ecriture',
    title: 'Dupliquer un document',
    description:
      "Crée un brouillon identique à un document existant — pratique pour refaire la même facture à un autre client. La copie est toujours un brouillon.",
    inputSchema: {
      type: 'object',
      properties: {
        document_id: { type: 'string', description: 'Document à copier, brouillon ou émis.' },
        idempotence: { type: 'string', maxLength: 120, description: 'Clé stable pour cette commande ; sans elle, le serveur en dérive une.' },
      },
      required: ['document_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'creer_avoir',
    acces: 'ecriture',
    title: 'Créer un avoir',
    description:
      "Crée le brouillon d'avoir d'une facture, d'un ticket, d'une simplifiée ou d'un export émis. La référence au numéro d'origine est posée automatiquement. L'avoir reste un brouillon à confirmer.",
    inputSchema: {
      type: 'object',
      properties: {
        document_id: { type: 'string', description: 'Facture, ticket, simplifiée ou export émis à créditer.' },
        motif: { type: 'string', maxLength: 300, description: 'Raison du crédit, imprimée sur l’avoir (facultatif).' },
        idempotence: { type: 'string', maxLength: 120, description: 'Clé stable pour cette commande ; sans elle, le serveur en dérive une.' },
      },
      required: ['document_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'encaisser',
    acces: 'ecriture',
    title: 'Encaisser un règlement',
    description:
      "Enregistre un paiement, total ou partiel, sur une facture, un ticket, un simplifié ou un export émis. Refusé sur un brouillon, sur un devis et au-delà du reste dû. N'émet jamais de document et ne touche à aucun compte bancaire.",
    inputSchema: {
      type: 'object',
      properties: {
        document_id: { type: 'string', description: "Identifiant du document, venu de lister_documents." },
        montant: { type: 'number', exclusiveMinimum: 0, description: 'Montant encaissé, en dirhams, jamais supérieur au reste dû.' },
        date_paiement: { type: 'string', description: 'jj/mm/aaaa ; vide = aujourd’hui.' },
        moyen: {
          type: 'string',
          enum: ['cash', 'check', 'transfer', 'card'],
          description: 'Espèces, chèque, virement ou carte.',
        },
        reference: { type: 'string', description: 'Numéro de chèque ou de virement (facultatif).' },
        idempotence: { type: 'string', maxLength: 120, description: 'Clé stable pour cette commande ; sans elle, le serveur en dérive une.' },
      },
      required: ['document_id', 'montant'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'solde_client',
    acces: 'lecture',
    title: 'Solde d’un client',
    description:
      "Encours d'un client : total facturé, total payé, total annulé par des avoirs, reste à payer, documents ouverts, retards et plus ancienne échéance, avec son plafond de crédit, le crédit disponible et le dépassement. Répond à « combien me doit-il ? ».",
    inputSchema: {
      type: 'object',
      properties: {
        client_id: { type: 'string', description: "Identifiant du client, venu de lister_clients." },
      },
      required: ['client_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'credit_client',
    acces: 'lecture',
    title: 'Lire le crédit d’un client',
    description:
      "Plafond de crédit d'un client, encours (facturé − payé − avoiré), crédit disponible et dépassement éventuel. Sans plafond, le disponible vaut null et le dépassement 0.",
    inputSchema: {
      type: 'object',
      properties: {
        client_id: { type: 'string', description: "Identifiant du client, venu de lister_clients." },
      },
      required: ['client_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'definir_credit_client',
    acces: 'ecriture',
    title: 'Régler le plafond de crédit',
    description:
      "Fixe le plafond de crédit d'un client (0 à 100 000 000 DH) ou l'efface avec null. Un jeton en lecture seule est refusé.",
    inputSchema: {
      type: 'object',
      properties: {
        client_id: { type: 'string', description: "Identifiant du client, venu de lister_clients." },
        plafond_credit: { type: ['number', 'null'], minimum: 0, maximum: 100000000, description: 'Plafond en dirhams, ou null pour retirer le plafond.' },
        idempotence: { type: 'string', maxLength: 120, description: 'Clé stable pour cette commande ; sans elle, le serveur en dérive une.' },
      },
      required: ['client_id', 'plafond_credit'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'lister_factures_fournisseur',
    acces: 'lecture',
    title: 'Lister les factures fournisseurs',
    description:
      "Factures fournisseurs de la boutique, de la plus récente à la plus ancienne : fournisseur, numéro, dates, HT, TVA (taux et montant), TTC et annulation. Sert à la TVA déductible.",
    inputSchema: {
      type: 'object',
      properties: {
        fournisseur: { type: 'string', description: 'Nom du fournisseur, numéro ou ICE (facultatif).' },
        du: { type: 'string', description: 'Date de facture minimale, AAAA-MM-JJ (facultatif).' },
        au: { type: 'string', description: 'Date de facture maximale, AAAA-MM-JJ (facultatif).' },
        inclure_annulees: { type: 'boolean', description: 'Inclure les factures annulées (faux par défaut).' },
        limite: { type: 'integer', minimum: 1, maximum: 200, description: 'Factures par page (50 par défaut).' },
        offset: { type: 'integer', minimum: 0, description: 'Factures à sauter, pour la page suivante.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'creer_facture_fournisseur',
    acces: 'ecriture',
    title: 'Créer une facture fournisseur',
    description:
      "Enregistre une facture fournisseur (plans Essentiel et Pro). La TVA 20, 10 ou 0 % et le TTC sont calculés côté serveur. Un bon de réception n'est pas une facture ; la facture fournisseur alimente la TVA déductible.",
    inputSchema: {
      type: 'object',
      properties: {
        fournisseur: { type: 'string', minLength: 1, maxLength: 120, description: 'Nom du fournisseur.' },
        fournisseur_id: { type: 'string', description: 'Identifiant de la fiche fournisseur (facultatif).' },
        ice_fournisseur: { type: 'string', description: 'ICE du fournisseur, 15 chiffres (facultatif).' },
        numero_facture: { type: 'string', minLength: 1, maxLength: 80, description: 'Numéro de la facture fournisseur.' },
        date_facture: { type: 'string', description: 'AAAA-MM-JJ ; vide = aujourd’hui.' },
        date_echeance: { type: 'string', description: 'AAAA-MM-JJ (facultatif).' },
        total_ht: { type: 'number', minimum: 0, maximum: 10000000, description: 'Total hors taxes en dirhams.' },
        tva_taux: { type: 'number', enum: [0, 10, 20], description: 'Taux de TVA (20 par défaut).' },
        achat_id: { type: 'string', description: 'Bon de réception lié (facultatif).' },
        note: { type: 'string', description: 'Note libre (facultatif).' },
        idempotence: { type: 'string', maxLength: 120, description: 'Clé stable pour cette commande ; sans elle, le serveur en dérive une.' },
      },
      required: ['fournisseur', 'numero_facture', 'total_ht'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'annuler_facture_fournisseur',
    acces: 'ecriture',
    title: 'Annuler une facture fournisseur',
    description:
      "Annule une facture fournisseur sans l'effacer : elle sort de la TVA déductible et reste dans l'historique avec sa date d'annulation.",
    inputSchema: {
      type: 'object',
      properties: {
        facture_id: { type: 'string', description: "Identifiant de la facture fournisseur, venu de lister_factures_fournisseur ou creer_facture_fournisseur." },
        idempotence: { type: 'string', maxLength: 120, description: 'Clé stable pour cette commande ; sans elle, le serveur en dérive une.' },
      },
      required: ['facture_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'resume_tva',
    acces: 'lecture',
    title: 'Résumé TVA d’une période',
    description:
      "TVA collectée sur les documents émis (avoirs en négatif), TVA déductible des factures fournisseurs non annulées, solde, TVA à payer ou crédit de TVA. Par défaut le mois en cours. Palier Pro requis.",
    inputSchema: {
      type: 'object',
      properties: {
        du: { type: 'string', description: 'Début de période AAAA-MM-JJ (facultatif).' },
        au: { type: 'string', description: 'Fin de période AAAA-MM-JJ (facultatif).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'lire_document',
    acces: 'lecture',
    title: 'Relire un document',
    description:
      "En-tête, lignes et paiements d'un document de la boutique du jeton. Lecture seule ; un document d'une autre boutique est refusé.",
    inputSchema: {
      type: 'object',
      properties: { document_id: { type: 'string', description: "Identifiant du document, venu de lister_documents." } },
      required: ['document_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'emettre',
    acces: 'confirmation',
    title: 'Émettre un brouillon',
    description:
      "Émet un brouillon que ce jeton a préparé : numéro attribué, PDF archivé, stock sorti. Sans code, l'appel ouvre une demande d'approbation et le commerçant lit un code à six chiffres dans Paramètres → Accès API ; rappelez avec ce code. Irréversible : un document émis ne se supprime pas, il se corrige par un avoir.",
    inputSchema: {
      type: 'object',
      properties: {
        document_id: { type: 'string', description: 'Identifiant du brouillon, venu de creer_brouillon.' },
        code: {
          type: 'string',
          pattern: '^[0-9]{6}$',
          description: "Six chiffres lus par le commerçant. À omettre lors de la première demande.",
        },
      },
      required: ['document_id'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  },
]

/** Les outils tels qu'un client les reçoit. La classe d'accès est écrite en
 *  tête de description — un client MCP n'affiche que le titre et le texte — et
 *  répétée dans `_meta`, avec sa portée en clair. */
function surface() {
  return OUTILS.map(({ acces, ...outil }) => ({
    ...outil,
    description: `${ACCES[acces].libelle} — ${outil.description}`,
    _meta: {
      'factureapp/acces': { classe: acces, libelle: ACCES[acces].libelle, detail: ACCES[acces].detail },
    },
  }))
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  'access-control-max-age': '86400',
}

const LIEN =
  '</.well-known/mcp/server-card.json>; rel="describedby", ' +
  '<https://factureapp.ma/.well-known/api-catalog>; rel="api-catalog"'

const enTete = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  // Découverte : la carte du serveur sur ce domaine, et le catalogue d'API du
  // site (RFC 9727), tous deux lisibles sans connaître l'adresse.
  link: LIEN,
  ...CORS,
}

const reponse = (corps, statut = 200) => new Response(JSON.stringify(corps), { status: statut, headers: enTete })

// Carte du serveur MCP (SEP-1649), publiée ici et sur le site. Elle doit rester
// la même que `docs/.well-known/mcp/server-card.json` : `check-site.mjs`
// compare la version des deux.
function carte() {
  return {
    serverInfo: {
      name: 'factureapp',
      title: 'FactureApp — facturation et stock',
      version: VERSION,
    },
    description:
      "Serveur MCP de FactureApp, logiciel de facturation et de gestion de stock pour le Maroc. Vingt-deux outils : catalogue, brouillons, stock, clients, crédit client, documents, factures fournisseurs, TVA, encaissements et émission — l'émission exige une autorisation sur le jeton et un code à six chiffres lu par le commerçant dans l'application.",
    url: 'https://mcp.factureapp.ma/mcp',
    transport: { type: 'streamable-http', endpoint: 'https://mcp.factureapp.ma/mcp' },
    capabilities: { tools: true, resources: false, prompts: false },
    authentication: {
      type: 'bearer',
      header: 'Authorization',
      tokenPrefix: 'fb_',
      documentation: 'https://factureapp.ma/mcp',
    },
  }
}

// Ce domaine n'a pas de pages à explorer : il répond du JSON-RPC sur /mcp.
// Rien n'est interdit, entraînement compris — c'est un service public.
const ROBOTS = `# FactureApp — serveur MCP (JSON-RPC sur /mcp). Aucune page à explorer :
# la carte du serveur est à /.well-known/mcp/server-card.json et la
# documentation à https://factureapp.ma/mcp. Tout est autorisé.
User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=yes
Allow: /

User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: ClaudeBot
User-agent: Claude-User
User-agent: PerplexityBot
User-agent: CCBot
Allow: /
`

// Représentation Markdown du serveur, pour un agent qui demande
// `Accept: text/markdown`. Construite depuis OUTILS : pas de liste à tenir à
// jour à la main quand un outil s'ajoute.
function markdown() {
  const outils = OUTILS.map(
    ({ name, title, acces }) => `- \`${name}\` — ${title} _(${ACCES[acces].libelle})_`,
  ).join('\n')
  return `# FactureApp — serveur MCP

> Serveur MCP (Model Context Protocol) du logiciel de facturation et de gestion
> de stock marocain FactureApp. Transport Streamable HTTP, JSON-RPC 2.0, sans
> session. Il relaie l'API de boutique : aucun prix, aucune TVA et aucun stock
> ne sont calculés ici.

- **Adresse** : https://mcp.factureapp.ma/mcp (POST)
- **Authentification** : \`Authorization: Bearer fb_…\`, jeton créé dans
  l'application, Paramètres → Accès API (https://factureapp.ma/app/parametres/api)
- **Carte du serveur** : /.well-known/mcp/server-card.json
- **Documentation** : https://factureapp.ma/mcp
- **API sous-jacente** : https://api.factureapp.ma/v1 (OpenAPI à
  https://api.factureapp.ma/v1/openapi.json)

## Ce que le serveur refuse

- **Émettre sans le commerçant** : \`emettre\` exige un jeton autorisé à le faire
  (faux par défaut) et un code à six chiffres lu dans l'application. Sans code,
  l'appel ouvre une demande et rien n'est émis.
- Les prix viennent du catalogue ; un article et une quantité suffisent.
- Un jeton ne voit qu'une boutique.
- Un document émis se corrige par un avoir, jamais par une réécriture.

## Classes d’accès

- **Lecture seule** — ne modifie rien.
- **Écriture** — crée ou modifie des données réversibles ; jamais un document
  émis.
- **Confirmation du commerçant** — n'aboutit qu'avec un code à six chiffres lu
  par le commerçant dans Paramètres → Accès API.

## Outils (${OUTILS.length})

${outils}
`
}

const protocole = (demande) =>
  PROTOCOLES.includes(demande) ? demande : DEFAUT

function resultat(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function faute(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

async function empreinte(texte) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texte))
  return [...new Uint8Array(digest)].map((o) => o.toString(16).padStart(2, '0')).join('')
}

async function cle(args) {
  if (args.idempotence) return String(args.idempotence).slice(0, 120)
  const jour = new Date().toISOString().slice(0, 10)
  return 'mcp-' + (await empreinte(JSON.stringify(args) + jour)).slice(0, 40)
}

async function appelerApi(chemin, options) {
  const entetes = { authorization: `Bearer ${options.jeton}` }
  if (options.corps !== undefined) entetes['content-type'] = 'application/json'
  if (options.idempotence) entetes['idempotency-key'] = options.idempotence
  const r = await fetch(API + chemin, {
    method: options.methode ?? 'GET',
    headers: entetes,
    body: options.corps === undefined ? undefined : JSON.stringify(options.corps),
  })
  const brut = await r.text()
  let donnees
  try {
    donnees = JSON.parse(brut)
  } catch {
    donnees = brut
  }
  return { statut: r.status, donnees, entetes: r.headers }
}

const texte = (valeur) => ({ type: 'text', text: typeof valeur === 'string' ? valeur : JSON.stringify(valeur, null, 2) })
const echec = (valeur) => ({ content: [texte(valeur)], isError: true })

/** Le refus d'un jeton absent est un résultat d'outil : le client MCP le montre
 *  au modèle, qui peut demander le jeton au lieu d'échouer en protocole. */
const SANS_JETON =
  "Jeton de boutique absent. Dans FactureApp : Paramètres → Accès API → Créer un jeton (portée lecture ou écriture), puis ajoutez « Authorization: Bearer fb_… » à la configuration de ce serveur MCP. Un jeton ne voit qu'une boutique."

async function executer(nom, args, jeton) {
  if (!jeton || !/^fb_/.test(jeton)) return echec(SANS_JETON)

  if (nom === 'catalogue') {
    const r = await appelerApi('/v1/catalogue', { jeton })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'rechercher_article') {
    if (typeof args.texte !== 'string' || !args.texte.trim()) {
      return echec({ erreur: 'Le champ « texte » est obligatoire.' })
    }
    const r = await appelerApi('/v1/recherche', {
      methode: 'POST',
      jeton,
      corps: { texte: args.texte.trim() },
    })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'creer_brouillon') {
    const types = ['facture', 'devis', 'bon_commande', 'ticket', 'proforma']
    if (!types.includes(args.type)) return echec({ erreur: `Type invalide : ${args.type}.` })
    if (!Array.isArray(args.lignes) || args.lignes.length < 1 || args.lignes.length > 100) {
      return echec({ erreur: '« lignes » doit contenir 1 à 100 articles.' })
    }
    for (const ligne of args.lignes) {
      if (!ligne || typeof ligne.article_id !== 'string' || !(ligne.quantite > 0)) {
        return echec({ erreur: 'Chaque ligne demande article_id et quantite > 0, sans prix.' })
      }
    }
    const entete = { type: args.type }
    if (args.client_id) entete.client_id = args.client_id
    if (args.reference) entete.reference = args.reference
    if (args.date) entete.date = args.date
    const r = await appelerApi('/v1/brouillons', {
      methode: 'POST',
      jeton,
      idempotence: await cle(args),
      corps: { entete, lignes: args.lignes.map(({ article_id, quantite }) => ({ article_id, quantite })) },
    })
    if (r.statut !== 201 && r.statut !== 200) return echec(r.donnees)
    const total = r.donnees?.total_ttc
    const resume =
      `Brouillon ${r.donnees?.statut ?? 'créé'} — ${r.donnees?.lignes ?? args.lignes.length} ligne(s), ` +
      `total TTC ${total ?? '?'} DH. Il n'est pas émis : le commerçant le confirme dans l'application, ` +
      "c'est là que le numéro et le PDF sont attribués."
    return { content: [texte(`${resume}\n\n${JSON.stringify(r.donnees, null, 2)}`)] }
  }

  if (nom === 'mouvement_stock') {
    const motifs = ['purchase', 'stocktake', 'adjustment']
    if (!args.article_id) return echec({ erreur: '« article_id » est obligatoire.' })
    if (!motifs.includes(args.motif)) return echec({ erreur: `Motif invalide : ${args.motif}.` })
    if (!Number.isFinite(args.delta) || args.delta === 0) {
      return echec({ erreur: '« delta » doit être un nombre non nul.' })
    }
    const corps = { article_id: args.article_id, delta: args.delta, motif: args.motif }
    if (args.note) corps.note = args.note
    if (args.cout !== undefined) corps.cout = args.cout
    const r = await appelerApi('/v1/stock/mouvements', {
      methode: 'POST',
      jeton,
      idempotence: await cle(args),
      corps,
    })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'lister_documents') {
    const q = new URLSearchParams()
    for (const k of ['type', 'statut', 'client', 'depuis', 'jusqua', 'recherche']) {
      if (args[k] !== undefined && args[k] !== '') q.set(k, String(args[k]))
    }
    if (args.limite) q.set('limite', String(args.limite))
    if (args.offset) q.set('offset', String(args.offset))
    const r = await appelerApi(`/v1/documents${q.size ? `?${q}` : ''}`, { jeton })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'lister_clients') {
    const q = new URLSearchParams()
    for (const k of ['recherche', 'role']) {
      if (args[k] !== undefined && args[k] !== '') q.set(k, String(args[k]))
    }
    if (args.limite) q.set('limite', String(args.limite))
    if (args.offset) q.set('offset', String(args.offset))
    const r = await appelerApi(`/v1/clients${q.size ? `?${q}` : ''}`, { jeton })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'creer_client') {
    if (typeof args.nom !== 'string' || !args.nom.trim()) return echec({ erreur: '« nom » est obligatoire.' })
    const r = await appelerApi('/v1/clients', { methode: 'POST', jeton, corps: args })
    return r.statut === 200 || r.statut === 201 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'etat_stock') {
    const r = await appelerApi(`/v1/stock${args.alerte ? '?alerte=true' : ''}`, { jeton })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'credit_client') {
    if (!args.client_id) return echec({ erreur: '« client_id » est obligatoire.' })
    const r = await appelerApi(`/v1/clients/${encodeURIComponent(args.client_id)}/credit`, { jeton })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'definir_credit_client') {
    if (!args.client_id) return echec({ erreur: '« client_id » est obligatoire.' })
    if (!Object.hasOwn(args, 'plafond_credit')) {
      return echec({ erreur: '« plafond_credit » est obligatoire (nombre ou null).' })
    }
    const plafond = args.plafond_credit
    if (plafond !== null && (typeof plafond !== 'number' || !Number.isFinite(plafond))) {
      return echec({ erreur: '« plafond_credit » doit être un nombre ou null.' })
    }
    const r = await appelerApi(`/v1/clients/${encodeURIComponent(args.client_id)}/credit`, {
      methode: 'POST',
      jeton,
      idempotence: await cle(args),
      corps: { plafond_credit: plafond },
    })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'lister_factures_fournisseur') {
    const q = new URLSearchParams()
    for (const k of ['fournisseur', 'du', 'au']) {
      if (args[k] !== undefined && args[k] !== '') q.set(k, String(args[k]))
    }
    if (args.inclure_annulees) q.set('inclure_annulees', 'true')
    if (args.limite) q.set('limite', String(args.limite))
    if (args.offset) q.set('offset', String(args.offset))
    const r = await appelerApi(`/v1/factures-fournisseurs${q.size ? `?${q}` : ''}`, { jeton })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'creer_facture_fournisseur') {
    if (typeof args.fournisseur !== 'string' || !args.fournisseur.trim()) {
      return echec({ erreur: '« fournisseur » est obligatoire.' })
    }
    if (typeof args.numero_facture !== 'string' || !args.numero_facture.trim()) {
      return echec({ erreur: '« numero_facture » est obligatoire.' })
    }
    if (typeof args.total_ht !== 'number' || !Number.isFinite(args.total_ht) || args.total_ht < 0) {
      return echec({ erreur: '« total_ht » doit être un nombre positif ou nul.' })
    }
    const corps = {}
    for (const k of ['fournisseur', 'fournisseur_id', 'ice_fournisseur', 'numero_facture', 'date_facture', 'date_echeance', 'total_ht', 'tva_taux', 'achat_id', 'note']) {
      if (args[k] !== undefined && args[k] !== '') corps[k] = args[k]
    }
    const r = await appelerApi('/v1/factures-fournisseurs', {
      methode: 'POST',
      jeton,
      idempotence: await cle(args),
      corps,
    })
    return r.statut === 200 || r.statut === 201 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'annuler_facture_fournisseur') {
    if (!args.facture_id) return echec({ erreur: '« facture_id » est obligatoire.' })
    const r = await appelerApi(`/v1/factures-fournisseurs/${encodeURIComponent(args.facture_id)}/annuler`, {
      methode: 'POST',
      jeton,
      idempotence: await cle(args),
      corps: {},
    })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'resume_tva') {
    const q = new URLSearchParams()
    for (const k of ['du', 'au']) {
      if (args[k] !== undefined && args[k] !== '') q.set(k, String(args[k]))
    }
    const r = await appelerApi(`/v1/tva${q.size ? `?${q}` : ''}`, { jeton })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'modifier_brouillon') {
    if (!args.document_id) return echec({ erreur: '« document_id » est obligatoire.' })
    if (!args.entete || typeof args.entete !== 'object') return echec({ erreur: '« entete » doit être un objet.' })
    if (!Array.isArray(args.lignes) || args.lignes.length < 1 || args.lignes.length > 100) {
      return echec({ erreur: '« lignes » doit contenir 1 à 100 articles.' })
    }
    const r = await appelerApi(`/v1/brouillons/${encodeURIComponent(args.document_id)}`, {
      methode: 'PATCH',
      jeton,
      idempotence: await cle(args),
      corps: { entete: args.entete, lignes: args.lignes.map(({ article_id, quantite }) => ({ article_id, quantite })) },
    })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'supprimer_brouillon') {
    if (!args.document_id) return echec({ erreur: '« document_id » est obligatoire.' })
    const r = await appelerApi(`/v1/brouillons/${encodeURIComponent(args.document_id)}`, {
      methode: 'DELETE',
      jeton,
    })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'dupliquer_document') {
    if (!args.document_id) return echec({ erreur: '« document_id » est obligatoire.' })
    const r = await appelerApi(`/v1/documents/${encodeURIComponent(args.document_id)}/dupliquer`, {
      methode: 'POST',
      jeton,
      idempotence: await cle(args),
      corps: {},
    })
    return r.statut === 200 || r.statut === 201 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'encaisser') {
    if (!args.document_id) return echec({ erreur: '« document_id » est obligatoire.' })
    if (typeof args.montant !== 'number' || !(args.montant > 0)) {
      return echec({ erreur: '« montant » doit être un nombre strictement positif.' })
    }
    const r = await appelerApi(`/v1/documents/${encodeURIComponent(args.document_id)}/paiements`, {
      methode: 'POST',
      jeton,
      idempotence: await cle(args),
      corps: {
        montant: args.montant,
        date_paiement: args.date_paiement ?? null,
        moyen: args.moyen ?? null,
        reference: args.reference ?? null,
      },
    })
    return r.statut === 200 || r.statut === 201 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'solde_client') {
    if (!args.client_id) return echec({ erreur: '« client_id » est obligatoire.' })
    const r = await appelerApi(`/v1/clients/${encodeURIComponent(args.client_id)}/solde`, { jeton })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'creer_avoir') {
    if (!args.document_id) return echec({ erreur: '« document_id » est obligatoire.' })
    const r = await appelerApi(`/v1/documents/${encodeURIComponent(args.document_id)}/avoir`, {
      methode: 'POST',
      jeton,
      idempotence: await cle(args),
      corps: { motif: args.motif ?? '' },
    })
    return r.statut === 200 || r.statut === 201 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'lire_document') {
    if (!args.document_id) return echec({ erreur: '« document_id » est obligatoire.' })
    const r = await appelerApi(`/v1/documents/${encodeURIComponent(args.document_id)}`, { jeton })
    return r.statut === 200 ? { content: [texte(r.donnees)] } : echec(r.donnees)
  }

  if (nom === 'emettre') {
    if (!args.document_id) return echec({ erreur: '« document_id » est obligatoire.' })
    const code = typeof args.code === 'string' ? args.code.trim() : ''
    if (code && !/^[0-9]{6}$/.test(code)) {
      return echec({ erreur: 'Le code du commerçant est fait de six chiffres.' })
    }
    const r = await appelerApi(`/v1/documents/${encodeURIComponent(args.document_id)}/emission`, {
      methode: 'POST',
      jeton,
      corps: code ? { code } : {},
    })
    // 202 = demande d'approbation ouverte, le code attend dans l'application.
    return r.statut === 200 || r.statut === 202
      ? { content: [texte(r.donnees)] }
      : echec(r.donnees)
  }

  return echec({ erreur: `Outil inconnu : ${nom}.` })
}

async function traiter(message, jeton) {
  const { id = null, method, params } = message ?? {}
  if (method === undefined) return faute(id, -32600, 'Requête JSON-RPC invalide.')

  // Une notification n'a pas d'id et ne reçoit pas de réponse.
  const notification = id === null || id === undefined
  if (method.startsWith('notifications/')) return null

  if (method === 'initialize') {
    return resultat(id, {
      protocolVersion: protocole(params?.protocolVersion),
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'factureapp', title: 'FactureApp', version: VERSION },
      instructions: INSTRUCTIONS,
    })
  }

  if (method === 'ping') return notification ? null : resultat(id, {})

  if (method === 'tools/list') return resultat(id, { tools: surface() })

  if (method === 'tools/call') {
    if (notification) return null
    const nom = params?.name
    const args = params?.arguments ?? {}
    const outil = OUTILS.find((o) => o.name === nom)
    if (!outil) return faute(id, -32602, `Outil inconnu : ${nom}.`)
    return resultat(id, await executer(nom, args, jeton))
  }

  if (method === 'resources/list') return resultat(id, { resources: [] })
  if (method === 'prompts/list') return resultat(id, { prompts: [] })

  return notification ? null : faute(id, -32601, `Méthode inconnue : ${method}.`)
}

function jetonDe(request) {
  const brut = request.headers.get('authorization') ?? ''
  const trouve = /^Bearer\s+(.+)$/i.exec(brut.trim())
  return trouve ? trouve[1].trim() : null
}

export default {
  async fetch(request) {
    const url = new URL(request.url)

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS })
    }

    // Preuve de propriété demandée par Glama (revendication de la fiche).
    // Ce jeton est public par nature : il ne fait que prouver que le Worker
    // qui sert l'endpoint est bien celui de la fiche. Il doit rester en ligne.
    const GLAMA = {
      $schema: 'https://glama.ai/mcp/schemas/connector.json',
      claim: 'glama_claim_zzVc20_cLM0i597SgGqynmVUNOdxXjpR',
    }
    if (url.pathname === '/mcp/.well-known/glama.json' || url.pathname === '/.well-known/glama.json') {
      return reponse(GLAMA)
    }

    if (url.pathname === '/robots.txt') {
      return new Response(ROBOTS, {
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'public, max-age=3600',
          'x-content-type-options': 'nosniff',
          link: LIEN,
          ...CORS,
        },
      })
    }

    if (url.pathname === '/.well-known/mcp/server-card.json' || url.pathname === '/.well-known/mcp.json') {
      return new Response(JSON.stringify(carte()), {
        headers: { ...enTete, 'cache-control': 'public, max-age=3600' },
      })
    }

    if (url.pathname === '/' || url.pathname === '/health') {
      if (/\btext\/markdown\b/i.test(request.headers.get('accept') ?? '')) {
        return new Response(markdown(), {
          headers: {
            'content-type': 'text/markdown; charset=utf-8',
            'cache-control': 'public, max-age=3600',
            vary: 'Accept',
            'x-content-type-options': 'nosniff',
            link: LIEN,
            ...CORS,
          },
        })
      }
      return reponse({
        nom: 'FactureApp — serveur MCP',
        version: VERSION,
        transport: 'Streamable HTTP (JSON-RPC 2.0), sans session',
        adresse: 'https://mcp.factureapp.ma/mcp',
        authentification: 'Authorization: Bearer fb_… (Paramètres → Accès API)',
        outils: OUTILS.map(({ name, title, acces }) => ({ name, title, acces })),
        acces: ACCES,
        documentation: 'https://factureapp.ma/api',
        openapi: 'https://api.factureapp.ma/v1/openapi.json',
        regles:
          'Les prix viennent du catalogue. L’émission exige un jeton autorisé et un code à six chiffres lu par le commerçant dans l’application.',
      })
    }

    if (url.pathname !== '/mcp') {
      return reponse({ erreur: { code: 'INTROUVABLE', message: 'Le serveur MCP répond sur /mcp.' } }, 404)
    }

    if (request.method === 'GET') {
      // Pas de flux SSE serveur → client : le protocole demande alors un 405.
      return new Response(null, { status: 405, headers: { allow: 'POST', ...CORS } })
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { allow: 'POST', ...CORS } })
    }

    let corps
    try {
      corps = await request.json()
    } catch {
      return reponse(faute(null, -32700, 'Corps JSON invalide.'), 400)
    }

    const jeton = jetonDe(request)

    if (Array.isArray(corps)) {
      const reponses = []
      for (const message of corps) {
        const r = await traiter(message, jeton)
        if (r) reponses.push(r)
      }
      return reponses.length ? reponse(reponses) : new Response(null, { status: 202, headers: CORS })
    }

    const r = await traiter(corps, jeton)
    if (!r) return new Response(null, { status: 202, headers: CORS })
    return reponse(r)
  },
}
