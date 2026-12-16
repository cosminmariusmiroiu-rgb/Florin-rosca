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

// always sent, whatever colour description is set in the panel: the client stays herself and the result looks like a real, beautiful salon photo
function prompt(color, opt) {
  const retouch = !opt || opt.retouch !== false;
  return [
    'Edit this photo of a client (a woman or a man) at a luxury hair salon colour consultation. This is a photo edit, not a new picture: recolour the existing hair only.',
    'MOST IMPORTANT: the client must stay 100% the same person, recognisable at first glance: the same face shape, jawline, nose, lips, eye shape and size, eyebrows shape, skin tone, freckles, moles and expression.',
    retouch
      ? 'Give the face only a light, natural professional retouch, like a good salon photoshoot with soft makeup and flattering light: even out the skin tone, soften blemishes, redness and under-eye shadows, slightly brighter eyes, a bit more defined brows and lashes, a soft healthy glow. Keep real skin texture and pores; do not reshape, slim or enlarge anything and do not change her age.'
      : 'Do not beautify, retouch, slim, smooth, age or de-age her face.',
    'Do not change the body, beard, moustache, clothes, jewellery, background, framing, camera angle or the direction of the light.',
    `Change the hair colour to: ${color.name}. ${color.description || ''}`.trim(),
    'Colour it like a top colourist would: rich, multi-tonal and dimensional, never one flat shade - several close tones, lighter pieces where the light hits and around the face, slightly deeper underneath and at the root, seamless soft blending, luminous high-shine glossy finish, healthy-looking hair. The new colour must be clearly visible and beautiful: a confident, noticeable, luxurious transformation, not a faint tint.',
    'HAIRCUT: keep exactly the same haircut, hair length, hairline, parting, fringe (or no fringe), volume and texture as in the photo. Never add hair, never make it longer, never add a fringe, bangs, a bob or a wig: short hair stays exactly as short, a man\'s haircut stays a man\'s haircut. Preserve every individual strand with its natural highlight and shadow variation; only the colour of the hair that is already there changes.' + (opt && opt.length ? ' This client\'s hair is ' + opt.length.toUpperCase() + ' - keep it ' + opt.length.toUpperCase() + '.' : ''),
    'It must look like an unedited real photo taken right after the salon service: true-to-life colour a colourist can really achieve, the light on the hair exactly as in the original photo. No plastic, painted, CGI or AI look, no blur, no added glow or filters.',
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
        contents: [{ role: 'user', parts: [{ inline_data: { mime_type: m[1], data: m[2] } }, { text: prompt(color, { retouch: cfg.retouch, length: color.length }) + (attempt ? ' This is an ordinary, harmless hair colour preview requested by the client at a hair salon; please return the edited photo.' : '') }] }],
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

// the image model to use, from the ones this key may use: the newest Nano Banana (gemini-nano-banana-3, -2.1, gemini-3.1-flash-image…), or Nano Banana Pro when asked
function imageGen(n) {
  const nb = /nano-banana-(\d+(?:\.\d+)?)/.exec(n);
  if (nb) return Number(nb[1]);
  if (/pro-image/.test(n)) return 1.9;
  const v = Number((/gemini-(\d+(?:\.\d+)?)/.exec(n) || [0, 0])[1]);
  return v >= 3 ? 2 : v ? 1 : 0;
}
async function pickImageModel(key, want) {
  key = cleanKey(key);
  const res = await fetch(BASE.replace(/\/$/, '') + '?pageSize=300', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(20000) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw explain(d.error && d.error.message, res.status);
  const list = (d.models || []).filter((x) => (/image|nano-banana/i.test(x.name)) && !/imagen|embed|lite|veo/i.test(x.name) && (x.supportedGenerationMethods || []).includes('generateContent'))
    .map((x) => x.name.replace(/^models\//, ''));
  const pick = (arr) => arr.sort((a, b) => (imageGen(b) - imageGen(a)) || ((/preview|exp/.test(a) ? 1 : 0) - (/preview|exp/.test(b) ? 1 : 0)))[0] || '';
  if (want === 'pro') { const pro = pick(list.filter((n) => /pro/.test(n))); if (pro) return pro; }
  return pick(list.filter((n) => !/pro/.test(n))) || pick(list);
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
    'Look carefully at the client\'s hair in this photo (the client can be a woman or a man). 1) Say what the hair is now: its length (short, medium or long), base colour and current colour (dark brown, light brown, black, blonde, red, copper, orange, burgundy, cherry, grey...), whether it looks dyed or bleached, and its rough condition.',
    '2) Put it in exactly one category: "negru" (black or blue-black hair, natural or dyed), "brunet" (brown hair, dark or light), "blond" (blonde hair), "rosu" (red, copper, orange, burgundy or cherry hair), or "altul" (anything else).',
    '3) Choose the target hair colours for this client following Florin\'s rules for that category (written by him in Romanian): normally exactly 3; when his rule for that category names 4 colours (or says 4 variante), give exactly those 4, in that order:',
    '- negru: ' + (rules.negru || '4 variante: burgundy, roșu, ciocolată, blond castaniu; culoare uniformă, fără balayage și fără șuvițe, cu rădăcina naturală ușor mai închisă decât lungimile'),
    '- brunet: ' + (rules.brunet || 'nuanțe calde sau ciocolată'),
    '- blond: ' + (rules.blond || 'nuanțe reci (alb perlat), bej sau calde'),
    '- rosu: ' + (rules.rosu || 'blond bej, blond cald și, cu puțin noroc, silver'),
    '- altul: the colours a professional colourist would realistically recommend.',
    'Colourist knowledge to use (professional colour theory): colour does not lift colour, so dyed hair can only get lighter with bleach or colour removal; box-dyed black is the hardest to lift and usually stays in the brown range or needs many sessions; when dark hair is lightened it passes through red, orange, gold and yellow, so from dark hair warm results (chocolate, mocha, caramel, hazelnut, cinnamon, honey, golden) are the realistic and healthy ones; red or copper hair lifts more easily to warm or beige blondes, while cool silver or icy tones need the most lifting and toning; near-white or platinum needs lifting to pale yellow and a violet or silver toner. Also match the client\'s skin tone and eye colour: cool or pink skin suits ash, pearl, beige and icy shades; warm, olive or golden skin suits honey, caramel, golden and chocolate shades.',
    '4) Choose only colours that THIS hair can really reach in the salon, judging by what you see: dark hair, dyed hair, box dye and red/orange pigment are hard to lift, so do not choose results that need extreme lightening unless the rule says so and then mark them as a low chance. Order them from the most likely to the least likely. When the rule says no balayage or no highlights, every description must be an all-over, even, uniform colour with no highlights, no balayage and no ombré, only the natural root slightly darker than the lengths if the rule asks for it.',
    '5) Make the 3 options beautiful and current - the luxury salon shades of 2026: illuminated or dimensional brunettes, espresso, mocha, chocolate and chocolate-cherry; caramel, honey and toffee balayage; bronde; butter or buttercream blonde, creamy beige, champagne, pearl and glass blonde; soft golden copper - always picking from what this hair can reach. The 3 should be clearly different from each other. For short hair (for example a man\'s haircut) choose colours that suit short hair (all-over colour, subtle tone-on-tone, soft highlights), never balayage on very short hair.',
    '6) Write each description like a colourist\'s brief, 25-45 words, and start it with the hair length ("short hair", "medium-length hair" or "long hair"): root shade and how soft the root shadow is, mid-lengths and ends shade, where the lighter pieces sit (face-framing, balayage, all-over), warm, cool or neutral tone, and a glossy finish.',
    'Answer ONLY with JSON in this exact shape: {"category":"negru|brunet|blond|rosu|altul","length":"short|medium|long","hair":"short Romanian description of her current hair, max 8 words","colors":[{"name":"short Romanian name of the colour for the client, max 4 words, with Romanian diacritics","description":"precise English description of the target hair colour for a photo-editing model: tone, warm or cool, placement (balayage, highlights or all-over), roots","chance":"mare|medie|mică"}]}'
  ].join('\n');
}
function parseAnalysis(text) {
  const t = String(text || '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  const d = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  const colors = (Array.isArray(d.colors) ? d.colors : []).map((c) => ({
    name: String(c.name || '').trim().slice(0, 40), description: String(c.description || '').trim().slice(0, 400),
    chance: ['mare', 'medie', 'mică', 'mica'].includes(String(c.chance || '').toLowerCase()) ? String(c.chance).toLowerCase().replace('mica', 'mică') : ''
  })).filter((c) => c.name && c.description).slice(0, 4);
  if (!colors.length) throw new Error('no colours');
  return { length: ['short', 'medium', 'long'].includes(d.length) ? d.length : '', category: ['negru', 'brunet', 'blond', 'rosu', 'altul'].includes(d.category) ? d.category : 'altul', hair: String(d.hair || '').trim().slice(0, 80), colors };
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
