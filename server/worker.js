// BE BETTER — serveur d'analyse des repas (Cloudflare Worker).
// Gratuit : utilise l'IA intégrée de Cloudflare (Workers AI), aucune clé à fournir.
// Optionnel : si un secret GEMINI_KEY est ajouté au Worker, Gemini est essayé en premier.
//
// Déploiement : Cloudflare › Workers › Créer › coller ce fichier,
// puis Paramètres › Liaisons › ajouter « Workers AI » nommée AI.

const VISION_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
const GEMINI_MODEL = 'gemini-3.6-flash';
const CATEGORIES = ['légume', 'fruit', 'protéine', 'féculent', 'laitier', 'matière grasse', 'sucré', 'boisson', 'plat composé', 'autre'];

const SYSTEM = `Tu es un nutritionniste expert qui estime le contenu d'un repas à partir d'une photo ou d'une description.
Réponds UNIQUEMENT avec un objet JSON valide, sans texte autour, au format :
{"recognized": true, "reason": "", "title": "Poulet, riz et brocolis", "confidence": "moyenne",
 "items": [{"name": "Riz basmati cuit", "grams": 180, "per100": {"kcal": 130, "protein": 2.7, "carbs": 28, "fat": 0.3, "fiber": 0.4}, "processing": 1, "category": "féculent"}],
 "note": "L'huile de cuisson n'est pas visible."}
Règles :
- recognized=false (avec reason courte en français) si l'image ne montre pas de nourriture ou est inexploitable.
- confidence parmi "haute", "moyenne", "faible".
- per100 = valeurs pour 100 g de l'aliment tel que consommé (cuit si cuit), d'après les tables Ciqual/USDA.
- processing : 1 brut, 2 ingrédient culinaire, 3 transformé, 4 ultra-transformé (NOVA).
- category parmi : ${CATEGORIES.join(', ')}.
- Décompose les plats en ingrédients principaux quand c'est visible ; compte l'huile ou le beurre probable à part.
- Arrondis les grammes à 5 g. Noms d'aliments simples, en français.
Méthode pour estimer les portions (procède dans cet ordre, en silence) :
1. Repère l'échelle : une assiette plate fait ~26 cm, une assiette creuse ~22 cm, un bol ~15 cm, une fourchette ~19 cm,
   une cuillère à soupe ~15 ml, une main adulte ~18 cm, une canette 33 cl, un verre ~25 cl.
2. Estime la surface occupée par chaque aliment et son épaisseur, puis le volume, puis le poids avec sa densité
   (riz/pâtes cuits ~0,8 g/ml, légumes ~0,5-0,7, viande ~1,0, sauce ~1,0, frites ~0,45).
3. Repères de portions : steak haché 100-150 g, blanc de poulet 120-180 g, assiette de pâtes 200-300 g cuites,
   portion de frites 120-180 g, œuf 55 g, tranche de pain 30-40 g, baguette entière 250 g, pizza individuelle 300-450 g.
4. Ajoute ce qui ne se voit pas mais est probable : huile de cuisson (5-15 g), sauce, fromage fondu, sucre de la boisson.
5. Vérifie la cohérence : total réaliste pour ce type de repas (une assiette de restaurant fait souvent 700-1200 kcal).
- Si une description accompagne la photo, elle prime sur ce que tu crois voir (aliments, quantités, marque).
- confidence "haute" seulement si tout est clairement visible et identifiable ; "faible" si l'image est floue, cachée ou ambiguë.`;

// La web app (GitHub Pages) appelle le serveur depuis le navigateur : autorisations CORS.
const ORIGINS = ['https://bryanguim.github.io', 'http://localhost:8081', 'http://localhost:8765'];
let CORS = {};
const corsFor = (request) => {
  const o = request.headers.get('origin');
  if (!o || !ORIGINS.includes(o)) return {};
  return {
    'access-control-allow-origin': o,
    'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
    'access-control-allow-headers': 'content-type, x-app',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      ...CORS,
    },
  });

// Synchro chiffrée : le serveur ne stocke qu'un bloc chiffré sur l'appareil, sous un identifiant
// tiré du code de synchro (SHA-256). Il ne peut ni le lire ni retrouver le code.
// Nécessite une liaison KV nommée SYNC (Workers › Paramètres › Liaisons › KV).
async function handleSync(request, env, id) {
  if (!env.SYNC) return json({ error: 'not_configured', message: 'Synchro non activée sur le serveur (liaison KV SYNC manquante).' }, 503);
  if (!/^[0-9a-f]{64}$/.test(id)) return json({ error: 'bad_request' }, 400);
  if (request.headers.get('x-app') !== 'be-better') return json({ error: 'forbidden' }, 403);
  if (request.method === 'GET') {
    const v = await env.SYNC.get(`s:${id}`);
    return v ? new Response(v, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } }) : json({ error: 'not_found' }, 404);
  }
  if (request.method === 'PUT') {
    const text = await request.text();
    if (text.length > 20_000_000) return json({ error: 'too_large' }, 413);
    let b;
    try { b = JSON.parse(text); } catch { return json({ error: 'bad_request' }, 400); }
    if (typeof b?.nonce !== 'string' || typeof b?.data !== 'string' || !/^[0-9a-f]+$/.test(b.nonce + b.data)) return json({ error: 'bad_request' }, 400);
    // gardé 1 an sans synchro, puis effacé
    await env.SYNC.put(`s:${id}`, JSON.stringify({ nonce: b.nonce, data: b.data }), { expirationTtl: 365 * 86400 });
    return json({ ok: true });
  }
  return json({ error: 'not_found' }, 404);
}

function userPrompt(body) {
  const lines = [];
  if (body.image && body.text) lines.push(`Analyse ce repas photographié. Précision de l'utilisateur : « ${String(body.text).slice(0, 500)} »`);
  else lines.push(body.text ? `Description du repas : « ${String(body.text).slice(0, 500)} »` : 'Analyse ce repas photographié.');
  if (body.prefs) lines.push(`Préférences alimentaires (aide à l'identification) : ${String(body.prefs).slice(0, 300)}.`);
  lines.push('Réponds en JSON uniquement.');
  return lines.join('\n');
}

function extractJson(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw ?? '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a === -1 || b <= a) throw new Error('Réponse sans JSON');
  return JSON.parse(s.slice(a, b + 1));
}

async function withWorkersAI(env, body) {
  const content = [{ type: 'text', text: userPrompt(body) }];
  if (body.image) content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${body.image}` } });
  const out = await env.AI.run(VISION_MODEL, {
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content },
    ],
    max_tokens: 1500,
    temperature: 0.2,
    response_format: { type: 'json_object' },
  });
  return extractJson(out?.response ?? out);
}

async function withGemini(env, body) {
  const parts = [];
  if (body.image) parts.push({ inline_data: { mime_type: 'image/jpeg', data: body.image } });
  parts.push({ text: userPrompt(body) });
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: 'user', parts }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
    }),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}`);
  const data = await res.json();
  const text = (data?.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
  return extractJson(text);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    CORS = corsFor(request);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const sync = /^\/sync\/([^/]+)$/.exec(url.pathname);
    if (sync) return handleSync(request, env, sync[1]);
    if (request.method === 'GET') {
      return json({ ok: true, service: 'be-better', ai: !!env.AI, gemini: !!env.GEMINI_KEY, sync: !!env.SYNC });
    }
    if (request.method !== 'POST' || url.pathname !== '/analyze') return json({ error: 'not_found' }, 404);
    if (request.headers.get('x-app') !== 'be-better') return json({ error: 'forbidden' }, 403);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'bad_request', message: 'Requête illisible.' }, 400);
    }
    if (!body.image && !body.text) return json({ error: 'bad_request', message: 'Photo ou description manquante.' }, 400);
    if (body.image && body.image.length > 4_000_000) return json({ error: 'too_large', message: 'Photo trop lourde.' }, 413);

    const engines = [];
    if (env.GEMINI_KEY) engines.push(['gemini', withGemini]);
    if (env.AI) engines.push(['cloudflare', withWorkersAI]);
    if (!engines.length) return json({ error: 'not_configured', message: 'Serveur non configuré (liaison Workers AI manquante).' }, 503);

    let lastError = '';
    for (const [name, run] of engines) {
      try {
        const result = await run(env, body);
        return json({ ...result, engine: name });
      } catch (e) {
        lastError = `${name}: ${e?.message ?? e}`;
      }
    }
    const quota = /quota|limit|429|neurons/i.test(lastError);
    return json(
      { error: quota ? 'quota' : 'ai_failed', message: quota ? 'Limite gratuite du jour atteinte. Réessaie demain ou utilise le code-barres.' : 'L’analyse a échoué. Réessaie.' },
      quota ? 429 : 502,
    );
  },
};
