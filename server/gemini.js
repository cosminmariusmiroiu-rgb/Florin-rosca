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

async function editHair(cfg, key, photoDataUrl, color) {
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
        contents: [{ role: 'user', parts: [{ inline_data: { mime_type: m[1], data: m[2] } }, { text: prompt(color) }] }],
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
    const reason = ((d.candidates || [])[0] || {}).finishReason || (d.promptFeedback && d.promptFeedback.blockReason) || 'fără imagine în răspuns';
    throw new GeminiError('Gemini nu a returnat o imagine (' + reason + '). Încearcă altă poză, cu fața și părul bine luminate.', 'photo');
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

module.exports = { editHair, test, pickImageModel, cleanKey, GeminiError };
