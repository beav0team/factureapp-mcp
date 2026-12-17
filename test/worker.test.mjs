import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import worker from '../src/worker.mjs'

const BASE = 'https://mcp.factureapp.ma'
const appels = []

// L'API est simulée : ces tests ne sortent pas du processus et n'ont besoin
// d'aucun jeton. Chaque appel réel est noté pour vérifier ce que le Worker
// transmet — jeton, clé d'idempotence, corps.
beforeEach(() => {
  appels.length = 0
  globalThis.fetch = async (url, options = {}) => {
    appels.push({ url: String(url), options })
    if (String(url).endsWith('/v1/catalogue')) {
      return new Response(
        JSON.stringify({ boutique: { nom: 'Atelier Atlas' }, articles: [{ article_id: 'a1', libelle: 'Batterie' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (String(url).endsWith('/v1/brouillons')) {
      return new Response(
        JSON.stringify({ document_id: 'd1', statut: 'brouillon', lignes: 1, total_ttc: 1560 }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )
    }
    if (String(url).endsWith('/emission')) {
      return new Response(
        JSON.stringify({ statut: 'approbation_requise', approbation_id: 'ap1' }),
        { status: 202, headers: { 'content-type': 'application/json' } },
      )
    }
    if (String(url).endsWith('/v1/stock/mouvements')) {
      return new Response(JSON.stringify({ delta: 12, quantite: 24 }), { status: 200 })
    }
    return new Response(JSON.stringify({ erreur: { code: 'INTROUVABLE', message: 'route inconnue' } }), { status: 404 })
  }
})

afterEach(() => {
  delete globalThis.fetch
})

const poster = (corps, entetes = {}) =>
  worker.fetch(
    new Request(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...entetes },
      body: JSON.stringify(corps),
    }),
  )

const AUTH = { authorization: 'Bearer fb_test' }

test('la racine décrit le serveur et ses vingt-deux outils', async () => {
  const r = await worker.fetch(new Request(`${BASE}/`))
  const fiche = await r.json()
  assert.equal(r.status, 200)
  assert.equal(fiche.adresse, 'https://mcp.factureapp.ma/mcp')
  assert.equal(fiche.outils.length, 22)
})

test('initialize négocie la version et porte les instructions', async () => {
  const r = await poster({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  const corps = await r.json()
  assert.equal(r.status, 200)
  assert.equal(corps.result.protocolVersion, '2025-06-18')
  assert.equal(corps.result.serverInfo.name, 'factureapp')
  assert.match(corps.result.instructions, /« emettre »/)
  assert.match(corps.result.instructions, /six chiffres/)
})

test('une notification reçoit 202 sans corps', async () => {
  const r = await poster({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(r.status, 202)
  assert.equal(await r.text(), '')
})

test('tools/list expose vingt-deux outils sans champ prix', async () => {
  const r = await poster({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const { result } = await r.json()
  const noms = result.tools.map((o) => o.name).sort()
  assert.deepEqual(noms, [
    'annuler_facture_fournisseur',
    'catalogue',
    'credit_client',
    'creer_avoir',
    'creer_brouillon',
    'creer_client',
    'creer_facture_fournisseur',
    'definir_credit_client',
    'dupliquer_document',
    'emettre',
    'encaisser',
    'etat_stock',
    'lire_document',
    'lister_clients',
    'lister_documents',
    'lister_factures_fournisseur',
    'modifier_brouillon',
    'mouvement_stock',
    'rechercher_article',
    'resume_tva',
    'solde_client',
    'supprimer_brouillon',
  ])
  assert.ok(!JSON.stringify(result.tools).includes('"prix"'))
})

test('chaque argument porte sa description', async () => {
  const r = await poster({ jsonrpc: '2.0', id: 20, method: 'tools/list' })
  const { result } = await r.json()
  const sans = []
  const visiter = (schema, chemin) => {
    for (const [nom, prop] of Object.entries(schema.properties ?? {})) {
      if (!prop.description) sans.push(`${chemin}.${nom}`)
      visiter(prop, `${chemin}.${nom}`)
      if (prop.items) visiter(prop.items, `${chemin}.${nom}[]`)
    }
  }
  for (const outil of result.tools) visiter(outil.inputSchema ?? {}, outil.name)
  assert.deepEqual(sans, [], 'arguments sans description')
})

test('sans jeton, l’outil refuse et explique la marche à suivre', async () => {
  const r = await poster({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'catalogue', arguments: {} } })
  const { result } = await r.json()
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /Accès API/)
  assert.equal(appels.length, 0, "aucun appel à l'API ne doit partir sans jeton")
})

test('catalogue transmet le jeton et rend la réponse de l’API', async () => {
  const r = await poster({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'catalogue', arguments: {} } }, AUTH)
  const { result } = await r.json()
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /Atelier Atlas/)
  assert.equal(appels[0].url, 'https://api.factureapp.ma/v1/catalogue')
  assert.equal(appels[0].options.headers.authorization, 'Bearer fb_test')
})

test('creer_brouillon envoie entete + lignes, sans prix, avec une clé dérivée', async () => {
  const args = {
    type: 'devis',
    reference: 'CMD-42',
    lignes: [{ article_id: 'a1', quantite: 2, prix: 999 }],
  }
  const r = await poster({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'creer_brouillon', arguments: args } }, AUTH)
  const { result } = await r.json()
  assert.match(result.content[0].text, /Brouillon/)
  const envoi = appels[0]
  assert.equal(envoi.url, 'https://api.factureapp.ma/v1/brouillons')
  assert.match(envoi.options.headers['idempotency-key'], /^mcp-[0-9a-f]{40}$/)
  const corps = JSON.parse(envoi.options.body)
  assert.deepEqual(corps.lignes, [{ article_id: 'a1', quantite: 2 }])
  assert.equal(corps.entete.type, 'devis')
  assert.equal(corps.entete.reference, 'CMD-42')
})

test('deux appels identiques le même jour dérivent la même clé', async () => {
  const args = { type: 'facture', lignes: [{ article_id: 'a1', quantite: 1 }] }
  await poster({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'creer_brouillon', arguments: args } }, AUTH)
  await poster({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'creer_brouillon', arguments: args } }, AUTH)
  assert.equal(appels[0].options.headers['idempotency-key'], appels[1].options.headers['idempotency-key'])
})

test('la clé fournie par l’appelant est respectée', async () => {
  await poster(
    {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'creer_brouillon', arguments: { type: 'facture', lignes: [{ article_id: 'a1', quantite: 1 }], idempotence: 'commande-42' } },
    },
    AUTH,
  )
  assert.equal(appels[0].options.headers['idempotency-key'], 'commande-42')
})

test('emettre sans code ouvre une demande et relaie le 202', async () => {
  const r = await poster({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'emettre', arguments: { document_id: 'd1' } } }, AUTH)
  const { result } = await r.json()
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /approbation_requise/)
  assert.equal(appels[0].url, 'https://api.factureapp.ma/v1/documents/d1/emission')
  assert.deepEqual(JSON.parse(appels[0].options.body), {})
})

test('emettre relaie le code et refuse un code qui n’a pas six chiffres', async () => {
  await poster({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'emettre', arguments: { document_id: 'd1', code: '123456' } } }, AUTH)
  assert.deepEqual(JSON.parse(appels[0].options.body), { code: '123456' })

  const r = await poster({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'emettre', arguments: { document_id: 'd1', code: '12ab' } } }, AUTH)
  const { result } = await r.json()
  assert.equal(result.isError, true)
  assert.equal(appels.length, 1, 'le code invalide ne doit pas partir à l’API')
})

test('un brouillon sans ligne est refusé sans appel réseau', async () => {
  const r = await poster(
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'creer_brouillon', arguments: { type: 'facture', lignes: [] } } },
    AUTH,
  )
  const { result } = await r.json()
  assert.equal(result.isError, true)
  assert.equal(appels.length, 0)
})

test('un mouvement de stock nul est refusé avant l’API', async () => {
  const r = await poster(
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'mouvement_stock', arguments: { article_id: 'a1', delta: 0, motif: 'adjustment' } } },
    AUTH,
  )
  const { result } = await r.json()
  assert.equal(result.isError, true)
  assert.equal(appels.length, 0)
})

test('une méthode inconnue rend -32601', async () => {
  const r = await poster({ jsonrpc: '2.0', id: 11, method: 'resources/subscribe' })
  const { error } = await r.json()
  assert.equal(error.code, -32601)
})

test('un JSON invalide rend 400 et GET /mcp rend 405', async () => {
  const mauvais = await worker.fetch(
    new Request(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' }),
  )
  assert.equal(mauvais.status, 400)
  const get = await worker.fetch(new Request(`${BASE}/mcp`))
  assert.equal(get.status, 405)
})

test('la carte du serveur est publiée aux deux adresses, avec la même version', async () => {
  const carte = await (await worker.fetch(new Request(`${BASE}/.well-known/mcp/server-card.json`))).json()
  const copie = await (await worker.fetch(new Request(`${BASE}/.well-known/mcp.json`))).json()
  assert.deepEqual(carte, copie)
  assert.match(carte.serverInfo.version, /^\d+\.\d+\.\d+$/)
  assert.equal(carte.transport.endpoint, `${BASE}/mcp`)
  assert.equal(carte.capabilities.tools, true)
})

test('robots.txt autorise tout et déclare les Content Signals', async () => {
  const r = await worker.fetch(new Request(`${BASE}/robots.txt`))
  const texte = await r.text()
  assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.match(texte, /^User-agent: \*$/m)
  assert.match(texte, /^Content-Signal: .*ai-train=yes/m)
})

test('une requête Accept: text/markdown reçoit la documentation, pas du JSON', async () => {
  const r = await worker.fetch(new Request(`${BASE}/`, { headers: { accept: 'text/markdown' } }))
  assert.match(r.headers.get('content-type'), /^text\/markdown/)
  assert.match(await r.text(), /^# FactureApp/)
  assert.equal(appels.length, 0)
})
