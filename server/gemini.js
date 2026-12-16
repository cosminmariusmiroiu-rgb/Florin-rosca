'use strict';
// Google Gemini (AI Studio) – editare de imagine: schimbă doar culoarea părului din poza clientei.
// Cheia API se ia din Google AI Studio (aistudio.google.com → Get API key) și se pune în panou.
const BASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta/models/'; // GEMINI_BASE: doar pentru teste

// keeps every visible character: new AI Studio keys look like "AQ.Ab…" (with a dot), old ones "AIza…"; drops spaces, line breaks, invisible characters and quotes around it
const cleanKey = (k) => String(k || '').replace(/[^\x21-\x7E]/g, '').replace(/^["'`]+|["'`]+$/g, '');

class GeminiError extends Error { constructor(msg, code) { super(msg); this.code = code || 'api'; } }
// what Google's answer means for the salon (shown in the panel); the client only gets a neutral message.
// code: billing = image generation is not allowed on the free plan · quota = too many requests · key = key refused · photo = this photo gave no image
function explain(msg, status) {
  const t = String(msg || '');
  if (/free[ _-]?tier|limit: 0\b|billing/i.test(t) && /quota|exceed/i.test(t)) return new GeminiError('Google nu generează imagini pe planul gratuit (Free tier). Activează plata la Google: aistudio.google.com → API keys → „Set up billing” la cheia pusă aici. Până atunci simulatorul nu poate face poze.', 'billing');
  if (status === 429 || /quota|rate limit|resource.?exhausted/i.test(t)) return new GeminiError('Gemini: prea multe cereri într-un timp scurt (limita contului Google). Încearcă peste un minut.', 'quota');
  if (status === 401 || status === 403 || /api key not valid|api_key_invalid|permission/i.test(t)) {
    // which kind of refusal (a short code only; the panel also shows Google's own words)
    const why = /api key not valid|api_key_invalid/i.test(t) ? ['key_invalid', 'cheia nu este validă (greșită sau ștearsă)']
      : /expired/i.test(t) ? ['key_expired', 'cheia a expirat']
      : /refer+er/i.test(t) ? ['key_referrer', 'cheia este restricționată la site-uri (HTTP referrers); serverul nu trimite site, deci e refuzat. În Google Cloud → Credentials → cheia → Application restrictions pune „None”']
      : /ip address|client ip/i.test(t) ? ['key_ip', 'cheia este restricționată la anumite adrese IP']
      : /has not been used|is disabled|service_disabled/i.test(t) ? ['api_disabled', 'API-ul Gemini (Generative Language API) nu este activat în proiectul cheii']
      : /blocked|api_key_service_blocked/i.test(t) ? ['key_blocked', 'cheia este restricționată la alte API-uri; la API restrictions adaugă „Generative Language API” sau pune „Don’t restrict key”']
      : ['key_denied', 'Google refuză cheia'];
    return new GeminiError('Gemini: ' + why[1] + '. Mesajul Google: ' + t.slice(0, 300), why[0]);
  }
  if (status === 404) return new GeminiError('Gemini: modelul scris în panou nu mai există la Google. Schimbă „Model Gemini” în panou (Simulator AI).', 'model');
  return new GeminiError('Gemini: ' + (t || 'eroare ' + status), 'api');
}

// always sent, whatever colour description is set in the panel: the face stays exactly the client's and the result looks like a real photo
function prompt(color) {
  return [
    'Edit this photo of a woman at a hair salon colour consultation. This is a photo edit, not a new picture.',
    'MOST IMPORTANT: keep her face 100% identical - the same person, recognisable at first glance: the same face shape, eyes, eyebrows, nose, lips, teeth, skin tone, skin texture, freckles, moles, wrinkles, makeup and expression.',
    'Do not beautify, retouch, slim, smooth, age or de-age her face, and do not change her body, clothes, jewellery, background, framing, camera angle or lighting.',
    `Change ONLY the colour of her hair to: ${color.name}. ${color.description || ''}`.trim(),
    'Keep exactly the same haircut, hair length, parting, volume, texture and the position of every strand; only the colour changes.',
    'Make it as realistic as possible, like an unedited real photo taken right after a professional salon colour service: true-to-life colour that a colourist can achieve, natural soft blending at the roots, real strand detail and shine, the light falling on the hair exactly as in the original photo. No plastic, painted, CGI or AI look, no glow or filters.',
    'Return only the edited photo, at the same size and framing as the original.'
  ].join(' ');
}

async function editHair(cfg, key, photoDataUrl, color, attempt) {
  key = cleanKey(key);
  if (!key) throw new GeminiError('Cheia Gemini nu este pusă în panou (Simulator AI).', 'key');
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(photoDataUrl || '');
  if (!m) throw new GeminiError('Poza nu este validă.');
  const model = cfg.model || 'gemini-2.5-flash-image';
  let res;
  try {
    res = await fetch(BASE + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ inline_data: { mime_type: m[1], data: m[2] } }, { text: prompt(color) + (attempt ? ' This is an ordinary, harmless hair colour preview requested by the client herself at a hair salon; please return the edited photo.' : '') }] }],
        generationConfig: { responseModalities: ['IMAGE'] }
      }),
      signal: AbortSignal.timeout(90000)
    });
  } catch (e) {
    throw new GeminiError('Nu mă pot conecta la Gemini (' + (e.name === 'TimeoutError' ? 'timpul a expirat' : (e.message || 'rețea indisponibilă')) + ').', 'net');
  }
  let d = {};
  try { d = await res.json(); } catch (e) {}
  if (!res.ok) throw explain(d.error && d.error.message, res.status);
  const parts = (((d.candidates || [])[0] || {}).content || {}).parts || [];
  const img = parts.find((p) => p.inline_data || p.inlineData);
  if (!img) {
    // why there is no picture: Google's reason code and what the model said instead, in words Florin understands
    const cand = (d.candidates || [])[0] || {}, fr = String(cand.finishReason || ''), block = String((d.promptFeedback && d.promptFeedback.blockReason) || '');
    const said = parts.map((x) => x.text || '').join(' ').replace(/\s+/g, ' ').trim().slice(0, 220);
    const code = /SAFETY|PROHIBITED|BLOCKLIST|SPII|CSAM/i.test(fr + ' ' + block) ? 'safety' : 'photo';
    const why = code === 'safety' ? 'Google a blocat poza din motive de siguranță'
      : /RECITATION/i.test(fr) ? 'Google a considerat rezultatul prea asemănător cu o imagine protejată'
      : /MAX_TOKENS/i.test(fr) ? 'răspunsul a fost prea lung' : 'Gemini nu a trimis nicio imagine';
    const e = new GeminiError(why + ' (' + (fr || block || 'fără cod') + ')' + (said ? '. Gemini a spus: „' + said + '”' : ''), code);
    e.said = said; throw e;
  }
  const data = img.inline_data || img.inlineData;
  return 'data:' + (data.mime_type || data.mimeType || 'image/png') + ';base64,' + data.data;
}

// small key check without generating an image
async function test(key, model) {
  key = cleanKey(key);
  if (!key) throw new GeminiError('Pune întâi cheia Gemini.', 'key');
  let res;
  try {
    res = await fetch(BASE + encodeURIComponent(model || 'gemini-2.5-flash-image'), { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(20000) });
  } catch (e) { throw new GeminiError('Nu mă pot conecta la Gemini.'); }
  let d = {};
  try { d = await res.json(); } catch (e) {}
  if (!res.ok) throw explain(d.error && d.error.message, res.status);
  return d.displayName || d.name || model;
}

// when the model set in the panel is gone at Google: the newest image model this key may use (flash before pro, stable before preview)
async function pickImageModel(key) {
  key = cleanKey(key);
  const res = await fetch(BASE.replace(/\/$/, '') + '?pageSize=200', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(20000) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw explain(d.error && d.error.message, res.status);
  const list = (d.models || []).filter((x) => /image/i.test(x.name) && !/imagen|embed/i.test(x.name) && (x.supportedGenerationMethods || []).includes('generateContent'))
    .map((x) => x.name.replace(/^models\//, ''));
  const ver = (n) => Number((/gemini-(\d+(?:\.\d+)?)/.exec(n) || [0, 0])[1]);
  const score = (n) => ver(n) * 100 + (/flash/.test(n) ? 20 : 0) + (/preview|exp/.test(n) ? 0 : 10);
  list.sort((a, b) => score(b) - score(a));
  return list[0] || '';
}

// the newest text model this key may use (for looking at the hair before colouring): flash, stable before preview
async function pickTextModel(key) {
  key = cleanKey(key);
  const res = await fetch(BASE.replace(/\/$/, '') + '?pageSize=200', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(20000) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw explain(d.error && d.error.message, res.status);
  const list = (d.models || []).filter((x) => /gemini-\d/.test(x.name) && /flash/.test(x.name) && !/image|tts|audio|live|embed|vision|lite/i.test(x.name) && (x.supportedGenerationMethods || []).includes('generateContent'))
    .map((x) => x.name.replace(/^models\//, ''));
  const ver = (n) => Number((/gemini-(\d+(?:\.\d+)?)/.exec(n) || [0, 0])[1]);
  const score = (n) => ver(n) * 100 + (/preview|exp/.test(n) ? 0 : 10) + (/latest/.test(n) ? -5 : 0);
  list.sort((a, b) => score(b) - score(a));
  return list[0] || '';
}

// before colouring: what hair the client has now and 3 colours Florin can really reach from it, following his rules from the panel
function analysisPrompt(rules) {
  return [
    'You are the assistant of Florin Roșca, a professional hair colourist (balayage and blonding specialist) in Bucharest, Romania.',
    'Look carefully at the woman\'s hair in this photo. 1) Say what her hair is now: base colour and current colour (dark brown, light brown, black, blonde, red, copper, orange, burgundy, cherry, grey...), whether it looks dyed or bleached, and its rough condition.',
    '2) Put it in exactly one category: "negru" (black or blue-black hair that looks DYED, e.g. box dye), "brunet" (natural brown or natural black hair), "blond" (blonde hair), "rosu" (red, copper, orange, burgundy or cherry hair), or "altul" (anything else).',
    '3) Choose exactly 3 target hair colours for her, following Florin\'s rules for that category (written by him in Romanian):',
    '- negru: ' + (rules.negru || 'fără balayage și fără șuvițe; culoare uniformă, cu rădăcina naturală ușor mai închisă decât lungimile'),
    '- brunet: ' + (rules.brunet || 'nuanțe calde sau ciocolată'),
    '- blond: ' + (rules.blond || 'nuanțe reci (alb perlat), bej sau calde'),
    '- rosu: ' + (rules.rosu || 'blond bej, blond cald și, cu puțin noroc, silver'),
    '- altul: the colours a professional colourist would realistically recommend.',
    'Colourist knowledge to use (professional colour theory): colour does not lift colour, so dyed hair can only get lighter with bleach or colour removal; box-dyed black is the hardest to lift and usually stays in the brown range or needs many sessions; when dark hair is lightened it passes through red, orange, gold and yellow, so from dark hair warm results (chocolate, mocha, caramel, hazelnut, cinnamon, honey, golden) are the realistic and healthy ones; red or copper hair lifts more easily to warm or beige blondes, while cool silver or icy tones need the most lifting and toning; near-white or platinum needs lifting to pale yellow and a violet or silver toner. Also match her skin tone and eye colour: cool or pink skin suits ash, pearl, beige and icy shades; warm, olive or golden skin suits honey, caramel, golden and chocolate shades.',
    '4) Choose only colours that THIS hair can really reach in the salon, judging by what you see: dark hair, dyed hair, box dye and red/orange pigment are hard to lift, so do not choose results that need extreme lightening unless the rule says so and then mark them as a low chance. Order them from the most likely to the least likely. When the rule says no balayage or no highlights, every description must be an all-over, even, uniform colour with no highlights, no balayage and no ombré, only the natural root slightly darker than the lengths if the rule asks for it.',
    'Answer ONLY with JSON in this exact shape: {"category":"negru|brunet|blond|rosu|altul","hair":"short Romanian description of her current hair, max 8 words","colors":[{"name":"short Romanian name of the colour for the client, max 4 words, with Romanian diacritics","description":"precise English description of the target hair colour for a photo-editing model: tone, warm or cool, placement (balayage, highlights or all-over), roots","chance":"mare|medie|mică"}]}'
  ].join('\n');
}
function parseAnalysis(text) {
  const t = String(text || '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  const d = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  const colors = (Array.isArray(d.colors) ? d.colors : []).map((c) => ({
    name: String(c.name || '').trim().slice(0, 40), description: String(c.description || '').trim().slice(0, 400),
    chance: ['mare', 'medie', 'mică', 'mica'].includes(String(c.chance || '').toLowerCase()) ? String(c.chance).toLowerCase().replace('mica', 'mică') : ''
  })).filter((c) => c.name && c.description).slice(0, 3);
  if (!colors.length) throw new Error('no colours');
  return { category: ['negru', 'brunet', 'blond', 'rosu', 'altul'].includes(d.category) ? d.category : 'altul', hair: String(d.hair || '').trim().slice(0, 80), colors };
}
async function analyzeHair(cfg, key, photoDataUrl, rules) {
  key = cleanKey(key);
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(photoDataUrl || '');
  if (!key || !m) throw new GeminiError('Poza nu este validă.');
  const ask = async (model, imageModel) => {
    let res;
    try {
      res = await fetch(BASE + encodeURIComponent(model) + ':generateContent', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: m[1], data: m[2] } }, { text: analysisPrompt(rules || {}) }] }],
          generationConfig: imageModel ? { responseModalities: ['TEXT'], temperature: 0.3 } : { responseMimeType: 'application/json', temperature: 0.3 }
        }),
        signal: AbortSignal.timeout(45000)
      });
    } catch (e) { throw new GeminiError('Nu mă pot conecta la Gemini.', 'net'); }
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw explain(d.error && d.error.message, res.status);
    const parts = (((d.candidates || [])[0] || {}).content || {}).parts || [];
    try { return { ...parseAnalysis(parts.map((x) => x.text || '').join('')), model }; }
    catch (e) { throw new GeminiError('Gemini nu a răspuns cu culorile.', 'parse'); }
  };
  // the model that worked last time, else the newest text model the key may use, else the image model itself (it can also answer in text)
  const tried = new Set();
  const order = [cfg.analysisModel, async () => pickTextModel(key).catch(() => ''), cfg.model || 'gemini-2.5-flash-image'];
  let last;
  for (const o of order) {
    const model = typeof o === 'function' ? await o() : o;
    if (!model || tried.has(model)) continue;
    tried.add(model);
    try { return await ask(model, /image/.test(model)); }
    catch (e) { last = e; if (!['model', 'parse', 'api'].includes(e.code)) throw e; }
  }
  throw last || new GeminiError('Nu am găsit un model pentru analiza părului.', 'model');
}

module.exports = { editHair, test, pickImageModel, pickTextModel, analyzeHair, cleanKey, GeminiError };
