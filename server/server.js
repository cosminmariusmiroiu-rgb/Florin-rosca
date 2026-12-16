'use strict';
// Florin Roșca – site + panou de administrare + magazin + SmartBill.
// Pornire: node server/server.js   (variabile: PORT, ADMIN_PASSWORD, DATA_DIR, SESSION_SECRET)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const auth = require('./auth');
const sb = require('./smartbill');
const courier = require('./courier');
const ep = require('./euplatesc');
const mailer = require('./mailer');
const gemini = require('./gemini');
const addr = require('./address');
const push = require('./push');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = store.ROOT;
const UPLOADS = path.join(store.DATA_DIR, 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json'
};
// never served as static files
const BLOCKED = /^\/(server|data|\.git|node_modules)(\/|$)|\/\.[^/]|^\/[^/]+\.(md|ya?ml|py|json|lock)$|^\/Dockerfile$/i;

/* ---------- helpers ---------- */
function send(res, code, data, headers = {}) {
  const body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
const ok = (res, data) => send(res, 200, data);
const fail = (res, code, msg) => send(res, code, { error: msg });

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new Error('bad_json')); }
    });
    req.on('error', reject);
  });
}

// answers from the payment processor arrive as a classic form post
function readForm(req, limit = 1e5) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))));
    req.on('error', reject);
  });
}
const text = (res, code, body) => send(res, code, body, { 'Content-Type': 'text/plain; charset=utf-8' });
const redirect = (res, to) => { res.writeHead(303, { Location: to, 'Cache-Control': 'no-store' }); res.end(); };

// public address of the site, as the visitor sees it (used for payment return addresses and links in e-mails)
function siteOrigin(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) return (process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  return (proto === 'https' ? 'https' : 'http') + '://' + host;
}

const ip = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
const str = (v, max = 300) => String(v == null ? '' : v).trim().slice(0, max);
const num = (v) => { const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) ? n : null; };
const money = (n) => Math.round(n * 100) / 100;

// texts edited in the panel: plain text + <br>, <em>, <strong>
function cleanText(v) {
  const esc = String(v || '').slice(0, 2000).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return esc.replace(/&lt;(\/?)(br|em|strong)\s*\/?&gt;/gi, '<$1$2>').replace(/\n/g, '<br>');
}

/* ---------- products ---------- */
function publicProducts() {
  return store.products()
    .filter((p) => p.active)
    .sort((a, b) => (a.order || 0) - (b.order || 0))
    .map(({ smartbillCode, ...p }) => ({ ...p, inStock: p.stock == null ? true : p.stock > 0 }));
}

function cleanProduct(input, existing) {
  const p = { ...(existing || {}) };
  p.name = str(input.name, 160);
  if (!p.name) throw new Error('Numele produsului este obligatoriu.');
  p.size = str(input.size, 40);
  const cats = store.categories();
  p.category = cats.some((c) => c.id === input.category) ? input.category : (cats[0] || { id: 'repair' }).id;
  p.price = num(input.price);
  if (p.price == null || p.price <= 0) throw new Error('Prețul trebuie să fie un număr mai mare ca 0.');
  p.oldPrice = input.oldPrice === '' || input.oldPrice == null ? null : num(input.oldPrice);
  p.description = str(input.description, 2000);
  p.smartbillCode = str(input.smartbillCode, 60);
  p.image = /^(assets\/img\/|uploads\/)[\w\-./]+$/.test(input.image || '') ? input.image : (p.image || '');
  p.alt = p.name + (p.size ? ', ' + p.size : '');
  p.active = input.active !== false;
  p.salonOnly = !!input.salonOnly;
  if (input.service !== undefined) p.service = !!input.service;
  if (p.service) p.salonOnly = true;   // a service (labour) is sold only in the salon
  if (p.salonOnly) p.active = false; // not on the website
  if (input.stock !== undefined) p.stock = input.stock === '' || input.stock == null ? null : Math.max(0, Math.round(num(input.stock) || 0));
  if (p.service) p.stock = null;       // labour has no stock
  if (!p.id) p.id = (p.name + '-' + p.size).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) + '-' + crypto.randomBytes(2).toString('hex');
  return p;
}

/* ---------- SmartBill stock sync ---------- */
async function syncStock() {
  const settings = store.settings();
  const token = store.secrets().smartbillToken;
  try {
    const list = await sb.stocks(settings.smartbill, token);
    const byCode = new Map(), byName = new Map();
    for (const s of list) {
      if (s.code) byCode.set(s.code.toLowerCase(), (byCode.get(s.code.toLowerCase()) || 0) + s.quantity);
      byName.set(s.name.toLowerCase(), (byName.get(s.name.toLowerCase()) || 0) + s.quantity);
    }
    let matched = 0;
    const products = store.products().map((p) => {
      const q = p.smartbillCode ? byCode.get(p.smartbillCode.toLowerCase()) : byName.get((p.name + (p.size ? ' ' + p.size : '')).toLowerCase());
      if (q === undefined) return p;
      matched++;
      return { ...p, stock: Math.max(0, Math.floor(q)) };
    });
    store.write('products', products);
    settings.smartbill.lastSync = new Date().toISOString();
    settings.smartbill.lastSyncError = null;
    store.write('settings', settings);
    return { matched, total: products.length, smartbillProducts: list.length };
  } catch (e) {
    settings.smartbill.lastSyncError = e.message;
    store.write('settings', settings);
    throw e;
  }
}
setInterval(() => {
  const s = store.settings().smartbill;
  if (!s.syncMinutes || !store.secrets().smartbillToken) return;
  if (s.lastSync && Date.now() - Date.parse(s.lastSync) < s.syncMinutes * 60e3) return;
  syncStock().catch(() => {});
}, 60e3).unref();

/* ---------- e-mails (never block or break an order) ---------- */
const COURIER_NAMES = { sameday: 'Sameday', fan: 'FAN Courier', cargus: 'Cargus' };
// Pickup points of the courier account, remembered in settings so the panel asks „de unde pleacă?” at every AWB
const pickupList = (o) => ((o && o.pickupPoints) || []).map((x) => ({ id: String(x.id), name: str(x.name, 80) }));
async function courierPickups() {
  const c = store.settings().courier, sec = store.secrets().courier || {};
  if (Array.isArray(c.pickupPoints)) return c.pickupPoints;
  if (c.provider === 'manual' || !sec.user) return [];
  try {
    const api = courier.get(c.provider);
    if (!api.options) return [];
    const list = pickupList(await Promise.race([api.options(c, sec), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 8000).unref())]));
    const cur = store.settings(); cur.courier.pickupPoints = list; store.write('settings', cur);
    return list;
  } catch (e) { return []; }
}
const salonTo = (s) => s.orderEmail || s.mail.from;
function mail(build) {
  const s = store.settings(), pass = store.secrets().mailPass;
  if (!s.mail.enabled || !mailer.configured(s.mail, pass)) return;
  let msg;
  try { msg = build(s); } catch (e) { return; }
  if (!msg || !mailer.isEmail(msg.to)) return;
  mailer.send(s.mail, pass, msg).then(
    () => { const x = store.settings(); x.mail.lastOk = new Date().toISOString(); x.mail.lastError = null; store.write('settings', x); },
    (e) => { const x = store.settings(); x.mail.lastError = new Date().toISOString() + ' · ' + e.message; store.write('settings', x); console.error('e-mail:', e.message); }
  );
}
// order received (ramburs) or paid (card): confirmation for the customer + notice for the salon
function mailNewOrder(order) {
  mail((s) => (s.mail.customerConfirm && order.customer.email ? mailer.templates.orderCustomer(order) : null));
  mail((s) => (s.mail.salonNotify ? mailer.templates.orderSalon(order, salonTo(s), order.origin) : null));
  try {   // the notification on the phone; whatever happens to it, the order goes on
    const pieces = order.items.reduce((a, i) => a + i.qty, 0);
    push.notify({
      title: '🛍️ Comandă nouă #' + order.number + ' · ' + leiText(order.total),
      body: [order.customer.name, pieces + (pieces === 1 ? ' produs' : ' produse'), order.payment === 'card' ? 'plătită cu cardul' : 'ramburs', order.customer.city].filter(Boolean).join(' · '),
      url: './#comenzi', tag: 'order-' + order.number
    }, pushSubject()).catch(() => {});
  } catch (e) { console.error('notificare:', e.message); }
  setTimeout(() => watchAlerts().catch(() => {}), 20e3).unref();   // e.g. its invoice could not be issued
}
// the invoice for the customer, when it is issued later than the confirmation e-mail (which carries it otherwise); sent once
function mailInvoice(order) {
  if (order.invoiceMailAt || !order.invoice || !mailer.isEmail(order.customer.email)) return;
  const s = store.settings();
  if (!s.mail.enabled || !mailer.configured(s.mail, store.secrets().mailPass)) return;
  order.invoiceMailAt = new Date().toISOString();
  mail(() => mailer.templates.invoiceCustomer(order));
}
// parcel handed to the courier (sent once)
function mailShipped(order) {
  if (order.shippedMailAt || !order.customer.email) return;
  const s = store.settings();
  if (!s.mail.enabled || !s.mail.customerShipped || !mailer.configured(s.mail, store.secrets().mailPass)) return;
  order.shippedMailAt = new Date().toISOString();
  mail(() => mailer.templates.orderShipped(order, COURIER_NAMES[order.awbCourier || s.courier.provider] || ''));
}

/* ---------- card payments (EuPlatesc) ---------- */
const payReady = (s) => !!(s.pay.enabled && s.pay.mid && ep.validKey(store.secrets().payKey));
const awaitingPay = (o) => o.payment === 'card' && !o.paid;
const moveStock = (order, sign) => store.write('products', store.products().map((p) => {
  const it = order.items.find((i) => i.id === p.id);
  return it && p.stock != null ? { ...p, stock: Math.max(0, p.stock + sign * it.qty) } : p;
}));

function payRequest(order) {
  const base = order.origin;
  return ep.request(store.settings().pay, store.secrets().payKey, {
    amount: order.total, invoiceId: order.number, description: 'Comanda ' + order.number + ' Florin Rosca Luxury Hair', customer: order.customer,
    urls: base ? { silent: base + '/api/pay/euplatesc/ipn', back: base + '/api/pay/euplatesc/return', site: base + '/magazin.html' } : null
  });
}

// a signed answer from EuPlatesc (it can come twice: server-to-server and with the customer's browser)
async function applyPayment(r) {
  const now = new Date().toISOString();
  if (/^T\d+$/.test(r.invoiceId)) { // test payment started from the panel
    const s = store.settings();
    s.pay.lastTest = { at: now, approved: r.approved, message: r.message, channel: r.channel };
    store.write('settings', s);
    return { test: true };
  }
  const orders = store.read('orders', []), o = orders.find((x) => String(x.number) === r.invoiceId);
  if (!o) return { missing: true };
  if (o.paid) return { order: o };
  if (!r.approved) {
    o.pay = { status: 'esuata', message: r.message, epId: r.epId, at: now };
    store.write('orders', orders);
    return { order: o };
  }
  if (r.curr !== 'RON' || Math.abs(r.amount - o.total) > 0.009) {
    o.pay = { status: 'suma-diferita', message: `S-au plătit ${r.amount} ${r.curr}, iar comanda are ${o.total} RON.`, epId: r.epId, at: now };
    store.write('orders', orders);
    return { order: o };
  }
  o.paid = true; o.paidAt = now; o.payment = 'card';
  o.pay = { status: 'platita', epId: r.epId, approval: r.approval, channel: r.channel, cardType: r.cardType, at: now };
  if (o.status === 'anulata' && o.autoCancelled) { // paid after the automatic cancellation: bring it back
    o.status = 'noua'; o.autoCancelled = false; o.stockRestored = false;
    moveStock(o, -1);
  }
  store.write('orders', orders);
  const settings = store.settings();
  if (settings.smartbill.autoInvoice && store.secrets().smartbillToken && !o.invoice) {
    try { await issueInvoice(o); } catch (e) { o.invoiceError = e.message; }
    store.write('orders', store.read('orders', []).map((x) => (x.id === o.id ? o : x)));
  }
  mailNewOrder(o);
  return { order: o };
}

// card orders that were never paid are cancelled after a few hours, so the stock is free again
function cancelUnpaid() {
  const hours = Number(store.settings().pay.unpaidHours) || 3;
  const orders = store.read('orders', []); let changed = false;
  for (const o of orders) {
    if (!awaitingPay(o) || o.status !== 'noua' || Date.now() - Date.parse(o.createdAt) < hours * 3600e3) continue;
    if (!o.stockRestored) { moveStock(o, 1); o.stockRestored = true; }
    o.status = 'anulata'; o.autoCancelled = true;
    o.adminNote = (o.adminNote ? o.adminNote + '\n' : '') + 'Anulată automat: plata cu cardul nu a fost finalizată.';
    changed = true;
  }
  if (changed) store.write('orders', orders);
}
setInterval(cancelUnpaid, 10 * 60e3).unref();
setTimeout(cancelUnpaid, 5000).unref(); // also shortly after a restart

function publicOrder(number, token) {
  const o = store.read('orders', []).find((x) => String(x.number) === String(number));
  return o && o.payToken && token && o.payToken === token ? o : null;
}

/* ---------- virtual assistant ("Florin" on the site): what visitors ask + call-back requests ---------- */
const CHAT_KEEP_DAYS = 180, CHAT_MAX = 3000, CHAT_ID = /^[a-z0-9]{16,40}$/;
const chatHits = new Map();
function chatLimit(key, max, ms) { // true = too many
  const now = Date.now(), a = chatHits.get(key);
  if (!a || now - a.first > ms) { chatHits.set(key, { n: 1, first: now }); return false; }
  return ++a.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of chatHits) if (now - v.first > 3600e3) chatHits.delete(k); }, 600e3).unref();
function chatConv(list, sid, page) {
  let c = list.find((x) => x.id === sid);
  if (!c) { c = { id: sid, startedAt: new Date().toISOString(), lastAt: null, page: str(page, 60).replace(/[^\w.\-/]/g, ''), messages: [], contact: null }; list.push(c); }
  return c;
}
function saveChats(list) { // old conversations are dropped, except call-back requests nobody answered yet
  const min = Date.now() - CHAT_KEEP_DAYS * 864e5;
  store.write('chats', list.filter((c) => Date.parse(c.lastAt || c.startedAt) > min || (c.contact && c.contact.status === 'nou')).slice(-CHAT_MAX));
}
function chatStats(list) {
  const now = Date.now(), day = (d) => new Date(d).toISOString().slice(0, 10), today = day(now);
  const last = (c) => c.lastAt || c.startedAt, within = (n) => list.filter((c) => now - Date.parse(last(c)) < n * 864e5);
  let unanswered = 0;
  for (const c of within(7)) for (const m of c.messages) if (!m.topic && now - Date.parse(m.at) < 7 * 864e5) unanswered++;
  return { today: list.filter((c) => day(last(c)) === today).length, week: within(7).length, month: within(30).length,
    calls: list.filter((c) => c.contact && c.contact.status === 'nou').length, unanswered };
}

/* ---------- orders ---------- */
function nextOrderNumber(orders) {
  return orders.reduce((m, o) => Math.max(m, o.number || 0), 1000) + 1;
}

async function issueInvoice(order) {
  const settings = store.settings();
  const inv = await sb.invoice(settings.smartbill, store.secrets().smartbillToken, order);
  order.invoice = { ...inv, issuedAt: new Date().toISOString(), token: invToken() };
  order.invoiceError = null;
  return order;
}

/* ---------- the invoice as a link for the customer (WhatsApp, e-mail): a private address that opens the PDF ---------- */
function invToken() { return crypto.randomBytes(12).toString('hex'); }
// older invoices get their link the first time the panel lists them
function withInvoiceLinks(name) {
  const list = store.read(name, []); let changed = false;
  for (const x of list) if (x.invoice && !x.invoice.token) { x.invoice.token = invToken(); changed = true; }
  if (changed) store.write(name, list);
  return list;
}
async function publicInvoice(req, res, url) {
  const m = /^\/factura\/([a-f0-9]{24})\.pdf$/.exec(url.pathname);
  if (!m || chatLimit('f' + ip(req), 40, 600e3)) return notFound(res, '/factura');
  const hit = store.read('orders', []).concat(store.read('sales', [])).find((x) => x.invoice && x.invoice.token === m[1]);
  if (!hit) return notFound(res, '/factura');
  try {
    const pdf = await sb.invoicePdf(store.settings().smartbill, store.secrets().smartbillToken, hit.invoice.series, hit.invoice.number);
    return send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="factura-${hit.invoice.series}${hit.invoice.number}.pdf"`, 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' });
  } catch (e) {
    return send(res, 502, 'Factura nu poate fi deschisă acum. Te rugăm să încerci din nou sau să suni la 0732 937 622.', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
}
// invoice for a sale made in the salon. The client's address is not asked for at the counter, so the invoice carries the salon's own
// locality; for București that has to be the sector (the salon is in Sector 6), otherwise ANAF refuses the e-Factura.
const SALON_SECTOR = 'Sector 6';
async function issueSaleInvoice(sale) {
  const list = store.products();
  const inv = await sb.invoice(store.settings().smartbill, store.secrets().smartbillToken, {
    number: 'S' + sale.number, shipping: 0,
    customer: { name: sale.client || 'Client salon', address: '-', city: SALON_SECTOR, county: 'București', email: '', phone: '' },
    items: sale.items.map((it) => ({ ...it, smartbillCode: (list.find((x) => x.id === it.id) || {}).smartbillCode || '' }))
  });
  sale.invoice = { ...inv, issuedAt: new Date().toISOString(), token: invToken() };
  sale.invoiceError = null;
}

// ---- fiscal receipts for salon sales ----
let casaSeen = 0;                                            // last sign of life from the computer with the cash register
const casaOnline = () => Date.now() - casaSeen < 45e3;
const receiptsOn = () => { const c = store.settings().smartbill; return !!(c.receipts && c.cif && store.secrets().smartbillToken); };
const saleOut = (sale) => (sale.receipt ? { ...sale, receipt: { id: sale.receipt.id, at: sale.receipt.at, printedAt: sale.receipt.printedAt || null, sent: sale.receipt.sent || 0 } } : sale);
// Registers the receipt in SmartBill and returns the text for the cash register. It is issued only if something can print it right now,
// so that SmartBill never holds a receipt the cash register did not print.
async function issueSaleReceipt(sale, canPrint) {
  if (sale.payment === 'transfer') throw new Error('Bonul fiscal se emite doar pentru plata cu numerar sau cu cardul.');
  if (!canPrint && !casaOnline()) throw new Error('Bonul nu s-a emis: calculatorul legat la casa de marcat nu este conectat. Deschide panoul pe calculatorul din salon și apasă „Emite bon” la această vânzare.');
  const list = store.products();
  const r = await sb.receipt(store.settings().smartbill, store.secrets().smartbillToken, {
    ...sale, items: sale.items.map((it) => ({ ...it, smartbillCode: (list.find((x) => x.id === it.id) || {}).smartbillCode || '' }))
  });
  sale.receipt = { id: r.id, at: new Date().toISOString(), printedAt: null, sent: 0, text: r.text };
  sale.receiptError = null;
  return r.text;
}


/* ---------- "Atenție": what went wrong and somebody has to find out about ---------- */
const leiText = (n) => (Number(n) || 0).toFixed(2).replace('.', ',') + ' lei';
const pushSubject = () => { const from = store.settings().mail.from; return 'mailto:' + (mailer.isEmail(from) ? from : 'contact@florinrosca.ro'); };

// Live checks of the connections, a few times a day: a token or a password that no longer works shows up here, not at the next
// order. One failed try is not reported (the network may have blinked): only the second one in a row is.
const health = { smartbill: null, courier: null };
async function checkHealth() {
  const s = store.settings(), sec = store.secrets(), at = new Date().toISOString();
  const run = async (name, on, test) => {
    if (!on) { health[name] = null; return; }
    try { await test(); health[name] = { ok: true, fails: 0, at }; }
    catch (e) { health[name] = { ok: false, fails: ((health[name] || {}).fails || 0) + 1, err: e.message, at }; }
  };
  await run('smartbill', !!(s.smartbill.email && s.smartbill.cif && sec.smartbillToken), () => sb.test(s.smartbill, sec.smartbillToken));
  const c = s.courier || {}, cs = sec.courier || {};
  await run('courier', !!(c.provider && c.provider !== 'manual' && cs.user), () => courier.get(c.provider).test(c, cs));
  const failing = [health.smartbill, health.courier].some((h) => h && !h.ok);
  setTimeout(() => checkHealth().catch(() => {}), failing ? 10 * 60e3 : 6 * 3600e3).unref();
  if (failing) watchAlerts().catch(() => {});
}
setTimeout(() => checkHealth().catch(() => {}), 90e3).unref();
const down = (h) => !!(h && !h.ok && h.fails >= 2);

// The list shown in the panel under "Atenție". level: bad (something failed), warn (needs a look), info (good to know; not counted).
// Alerts about one order or sale can be put aside from the panel ("Am rezolvat"), e.g. when the invoice was made by hand in SmartBill.
function alerts() {
  const s = store.settings(), sec = store.secrets(), now = Date.now(), done = store.read('alerts-done', {}), out = [];
  const add = (a) => { if (!(a.dismiss && done[a.key])) out.push(a); };
  const age = (d) => now - Date.parse(d);
  const days = (d) => Math.max(1, Math.floor(age(d) / 864e5));
  const sbOn = !!(s.smartbill.email && s.smartbill.cif && sec.smartbillToken);

  for (const o of store.read('orders', [])) {
    if (o.status === 'anulata' || !(age(o.createdAt) < 60 * 864e5)) continue;
    if (o.pay && o.pay.status === 'suma-diferita') {   // money arrived, but not the order's total: the order stays unpaid until somebody looks
      add({ key: 'pay-sum-' + o.number, level: 'bad', icon: '💳', title: 'Plata comenzii #' + o.number + ' are altă sumă decât comanda', text: (o.pay.message || '') + ' Verifică plata în contul EuPlătesc înainte să trimiți coletul.', tab: 'comenzi', dismiss: true });
    }
    if (awaitingPay(o)) continue;
    const since = o.paidAt || o.createdAt;
    if (!o.invoice && o.invoiceError) {
      add({ key: 'inv-order-' + o.number, level: 'bad', icon: '🧾', title: 'Factura pentru comanda #' + o.number + ' nu s-a emis', text: o.invoiceError + ' — După ce rezolvi cauza, emite factura din Comenzi.', tab: 'comenzi', dismiss: true });
    } else if (!o.invoice && sbOn && (s.smartbill.autoInvoice ? age(since) > 15 * 60e3 : (o.status === 'expediata' || age(since) > 2 * 864e5))) {
      add({ key: 'noinv-order-' + o.number, level: 'warn', icon: '🧾', title: 'Comanda #' + o.number + ' nu are factură', text: (o.status === 'expediata' ? 'Coletul a plecat, dar factura nu a fost emisă.' : 'Comanda este din ' + new Date(since).toLocaleDateString('ro-RO', { timeZone: 'Europe/Bucharest' }) + ' și factura nu a fost emisă.') + ' Emite-o din Comenzi.', tab: 'comenzi', dismiss: true });
    }
    if ((o.status === 'noua' || o.status === 'confirmata') && !o.awb && age(since) > 864e5) {
      add({ key: 'awb-' + o.number, level: 'warn', icon: '🚚', title: 'Comanda #' + o.number + ' așteaptă de ' + days(since) + (days(since) === 1 ? ' zi' : ' zile') + ' fără AWB', text: 'Coletul nu are încă AWB, deci nu a plecat spre clientă.', tab: 'colete', dismiss: true });
    }
  }

  for (const c of store.read('consultations', [])) {
    if (c.status !== 'noua' || c.source === 'salon' || !(age(c.createdAt) > 2 * 3600e3) || !(age(c.createdAt) < 30 * 864e5)) continue;
    add({ key: 'consult-' + c.number, level: 'warn', icon: '📅', title: 'Programarea de la ' + c.name + ' nu a primit răspuns', text: 'A trimis-o ' + (days(c.createdAt) === 1 && age(c.createdAt) < 864e5 ? 'azi' : 'acum ' + days(c.createdAt) + (days(c.createdAt) === 1 ? ' zi' : ' zile')) + '. Confirm-o pe WhatsApp din Programări.', tab: 'programari', dismiss: true });
  }

  for (const x of store.read('sales', [])) {
    if (x.cancelled || !(age(x.createdAt) < 60 * 864e5)) continue;
    if (!x.invoice && x.invoiceError) {
      add({ key: 'inv-sale-' + x.number, level: 'bad', icon: '🧾', title: 'Factura pentru vânzarea din salon #' + x.number + ' nu s-a emis', text: x.invoiceError, tab: 'vanzare', dismiss: true });
    }
    if (!x.receipt && x.receiptError) {
      add({ key: 'rc-sale-' + x.number, level: 'bad', icon: '🧾', title: 'Bonul fiscal pentru vânzarea din salon #' + x.number + ' nu s-a emis', text: x.receiptError, tab: 'vanzare', dismiss: true });
    } else if (x.receipt && !x.receipt.printedAt && age(x.receipt.at) > 5 * 60e3) {
      add({ key: 'rc-print-' + x.number, level: 'bad', icon: '🖨️', title: 'Bonul pentru vânzarea din salon #' + x.number + ' nu a ieșit la casa de marcat', text: 'Bonul este înregistrat în SmartBill, dar casa de marcat nu l-a tipărit. Deschide panoul pe calculatorul din salon: bonul pleacă singur spre casa de marcat.', tab: 'vanzare', dismiss: true });
    }
  }

  for (const w of store.read('withdrawals', [])) {
    if (w.status === 'noua') add({ key: 'ret-' + w.id, level: 'warn', icon: '↩️', title: 'Cerere de retragere (retur) pentru comanda #' + w.order, text: 'Primită ' + new Date(w.at).toLocaleDateString('ro-RO', { timeZone: 'Europe/Bucharest' }) + ' de la ' + (w.name || w.email) + '. Banii se întorc în cel mult 14 zile de la cerere.', tab: 'comenzi' });
  }

  if (!sbOn) {
    add({ key: 'sb-off', level: 'bad', icon: '🔗', title: 'SmartBill nu este conectat', text: 'Fără această legătură nu se emit facturi și bonuri fiscale și stocul nu se actualizează.', tab: 'smartbill' });
  } else {
    if (down(health.smartbill)) add({ key: 'sb-down', level: 'bad', icon: '🔗', title: 'Legătura cu SmartBill nu mai merge', text: health.smartbill.err + ' — Verifică e-mailul, CIF-ul și token-ul API din pagina SmartBill.', tab: 'smartbill' });
    if (!s.smartbill.autoInvoice && s.smartbill.autoInvoiceHeld) add({ key: 'sb-held', level: 'warn', icon: '🧾', title: 'Facturile nu se mai emit automat', text: 'Emiterea automată a fost oprită la schimbarea TVA-ului. Până o pornești din pagina SmartBill, fiecare factură se emite de mână din Comenzi.', tab: 'smartbill' });
    if (s.smartbill.lastSyncError) add({ key: 'sb-sync', level: 'warn', icon: '📦', title: 'Stocul nu s-a putut actualiza din SmartBill', text: String(s.smartbill.lastSyncError), tab: 'smartbill' });
  }

  if (s.mail.enabled && !mailer.configured(s.mail, sec.mailPass)) add({ key: 'mail-off', level: 'bad', icon: '✉️', title: 'E-mailurile automate nu pot pleca', text: 'E-mailurile sunt pornite, dar datele contului de e-mail nu sunt complete. Clientele nu primesc confirmarea comenzii.', tab: 'plati' });
  else if (s.mail.lastError) add({ key: 'mail-err', level: 'bad', icon: '✉️', title: 'Ultimul e-mail nu a putut fi trimis', text: String(s.mail.lastError), tab: 'plati' });

  if (s.pay.enabled && !payReady(s)) add({ key: 'pay-off', level: 'bad', icon: '💶', title: 'Plata cu cardul nu funcționează', text: 'Plata cu cardul este pornită, dar datele EuPlătesc nu sunt complete. Clientele nu pot plăti cu cardul.', tab: 'plati' });
  if (!s.shopEnabled) add({ key: 'shop-off', level: 'warn', icon: '🛍️', title: 'Comenzile online sunt oprite', text: 'Magazinul arată produsele, dar nu primește comenzi. Le pornești din „Magazin & cont”.', tab: 'setari' });
  else if (!s.codEnabled && !payReady(s)) add({ key: 'shop-nopay', level: 'bad', icon: '🛍️', title: 'Magazinul nu are nicio metodă de plată', text: 'Rambursul este oprit și plata cu cardul nu este pornită, deci nimeni nu poate trimite o comandă.', tab: 'setari' });

  const c = s.courier || {}, cs = sec.courier || {};
  if (c.provider && c.provider !== 'manual') {
    if (!cs.user) add({ key: 'courier-off', level: 'warn', icon: '🚚', title: 'Curierul nu este conectat', text: 'Lipsesc datele de API ale firmei de curierat, deci AWB-urile nu se pot genera din panou.', tab: 'colete' });
    else if (down(health.courier)) add({ key: 'courier-down', level: 'bad', icon: '🚚', title: 'Legătura cu firma de curierat nu mai merge', text: health.courier.err, tab: 'colete' });
    else if (c.provider === 'sameday' && !c.pickupPoint) add({ key: 'courier-pickup', level: 'warn', icon: '🚚', title: 'Nu este ales punctul de ridicare Sameday', text: 'Fără el nu se poate genera niciun AWB. Îl alegi în Colete → Setări curier.', tab: 'colete' });
  }

  const empty = store.products().filter((x) => x.active && !x.service && x.stock != null && x.stock <= 0);
  if (empty.length) add({ key: 'stock0', level: 'warn', icon: '📦', title: empty.length === 1 ? 'Un produs are stocul epuizat' : empty.length + ' produse au stocul epuizat', text: empty.slice(0, 6).map((x) => x.name + (x.size ? ' ' + x.size : '')).join(', ') + (empty.length > 6 ? ' și altele' : '') + '. În magazin apar ca „Stoc epuizat”.', tab: 'stoc' });

  if (receiptsOn() && !casaOnline()) add({ key: 'casa-off', level: 'info', icon: '🖨️', title: 'Calculatorul cu casa de marcat nu este conectat acum', text: 'Bonurile fiscale se tipăresc doar cât panoul este deschis pe calculatorul din salon.', tab: 'vanzare' });

  const rank = { bad: 0, warn: 1, info: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}
const alertCount = (list) => list.filter((a) => a.level !== 'info').length;

// A problem that was not there at the last look goes to the phones as a notification (once; again only if it comes back later).
async function watchAlerts() {
  const list = alerts().filter((a) => a.level !== 'info'), seen = store.read('alerts-seen', {}), next = {}, fresh = [];
  for (const a of list) { next[a.key] = seen[a.key] || new Date().toISOString(); if (!seen[a.key]) fresh.push(a); }
  if (Object.keys(next).sort().join('|') !== Object.keys(seen).sort().join('|')) store.write('alerts-seen', next);
  if (!fresh.length || !push.count()) return;
  await push.notify(fresh.length === 1
    ? { title: '⚠️ ' + fresh[0].title, body: String(fresh[0].text || '').slice(0, 180), url: './#atentie', tag: 'alert-' + fresh[0].key }
    : { title: '⚠️ ' + fresh.length + ' probleme noi în panou', body: fresh.map((a) => a.title).join(' · ').slice(0, 220), url: './#atentie', tag: 'alerts' }, pushSubject());
}
setInterval(() => watchAlerts().catch(() => {}), 5 * 60e3).unref();
setTimeout(() => watchAlerts().catch(() => {}), 2 * 60e3).unref();

async function placeOrder(body, origin) {
  const settings = store.settings();
  if (!settings.shopEnabled) throw new Error('Comenzile online sunt momentan oprite. Te rugăm să suni la 0732 937 622.');
  const c = body.customer || {};
  const customer = {
    name: str(c.name, 120), phone: str(c.phone, 30), email: str(c.email, 120),
    address: str(c.address, 250), city: str(c.city, 80), county: str(c.county, 60),
    company: str(c.company, 160), cui: str(c.cui, 30), notes: str(c.notes, 600)
  };
  if (!customer.name || !customer.phone || !customer.address || !customer.city || !customer.county) throw new Error('Completează numele, telefonul și adresa de livrare.');
  // București: the locality of the order is the sector (needed on the invoice); it may also have been written in the address
  if (addr.isBucharest(customer.county)) {
    const sector = addr.sectorOf(customer);
    if (!sector) throw new Error('Pentru București avem nevoie de sector: alege sau scrie la localitate „Sector 1” … „Sector 6”.');
    customer.city = 'Sector ' + sector; customer.county = 'București';
  }
  if (!/^[+0-9 ()-]{9,20}$/.test(customer.phone)) throw new Error('Numărul de telefon nu pare corect.');
  if (customer.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customer.email)) throw new Error('Adresa de e-mail nu pare corectă.');
  if (!body.acceptTerms) throw new Error('Trebuie să accepți termenii și condițiile.');
  const card = body.payment === 'card' || (!settings.codEnabled && payReady(settings));
  if (card && !payReady(settings)) throw new Error('Plata cu cardul nu este disponibilă momentan. Alege plata ramburs.');
  if (!card && !settings.codEnabled) throw new Error('Plata ramburs nu este disponibilă momentan. Te rugăm să suni la 0732 937 622.');

  const products = store.products();
  const items = [];
  for (const line of Array.isArray(body.items) ? body.items.slice(0, 50) : []) {
    const p = products.find((x) => x.id === line.id && x.active);
    const qty = Math.min(50, Math.max(1, Math.round(num(line.qty) || 0)));
    if (!p) throw new Error('Un produs din coș nu mai este disponibil.');
    if (p.stock != null && p.stock < qty) throw new Error(`Stoc insuficient pentru „${p.name}” (disponibil: ${p.stock}).`);
    items.push({ id: p.id, name: p.name, size: p.size, price: p.price, qty, smartbillCode: p.smartbillCode || '' });
  }
  if (!items.length) throw new Error('Coșul este gol.');

  const subtotal = money(items.reduce((s, i) => s + i.price * i.qty, 0));
  const shipping = settings.freeShippingFrom && subtotal >= settings.freeShippingFrom ? 0 : money(settings.shippingCost || 0);
  const orders = store.read('orders', []);
  const order = {
    id: crypto.randomUUID(), number: nextOrderNumber(orders), createdAt: new Date().toISOString(),
    status: 'noua', payment: card ? 'card' : 'ramburs', paid: false, customer, items, subtotal, shipping, total: money(subtotal + shipping),
    invoice: null, invoiceError: null, payToken: crypto.randomBytes(16).toString('hex'), origin
  };
  // reserve stock locally until the next SmartBill sync
  store.write('products', products.map((p) => {
    const it = items.find((i) => i.id === p.id);
    return it && p.stock != null ? { ...p, stock: Math.max(0, p.stock - it.qty) } : p;
  }));
  orders.push(order);
  store.write('orders', orders);

  // card: the customer goes to the EuPlatesc page; invoice and e-mails follow after the payment
  if (card) return { number: order.number, total: order.total, token: order.payToken, pay: payRequest(order) };
  await confirmOrder(order);
  return { number: order.number, total: order.total, token: order.payToken };
}

// an order that will be prepared (ramburs): invoice (if automatic) + e-mails
async function confirmOrder(order) {
  if (store.settings().smartbill.autoInvoice && store.secrets().smartbillToken && !order.invoice) {
    try { await issueInvoice(order); } catch (e) { order.invoiceError = e.message; }
    store.write('orders', store.read('orders', []).map((o) => (o.id === order.id ? order : o)));
  }
  mailNewOrder(order);
}

/* ---------- sales statistics (online orders vs salon sales) ---------- */
function periodStats(list) {
  const day = (d) => new Date(d).toISOString().slice(0, 10);
  const today = day(Date.now());
  const sum = (arr) => money(arr.reduce((a, x) => a + (x.total || 0), 0));
  const pieces = (arr) => arr.reduce((a, x) => a + (x.items || []).reduce((b, i) => b + (i.qty || 0), 0), 0);
  const within = (n) => list.filter((x) => Date.now() - Date.parse(x.createdAt) < n * 864e5);
  const t = list.filter((x) => day(x.createdAt) === today), w = within(7), m = within(30);
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = day(Date.now() - i * 864e5);
    days.push({ day: d, total: sum(list.filter((x) => day(x.createdAt) === d)) });
  }
  return { today: sum(t), todayCount: t.length, week: sum(w), month: sum(m), monthCount: m.length, monthPieces: pieces(m), days,
    // kept for older panel code
    todayTotal: sum(t), monthTotal: sum(m) };
}

/* ---------- consultation form (fișa clientei) ---------- */
const PRIVATE = path.join(store.DATA_DIR, 'private', 'consult');
fs.mkdirSync(PRIVATE, { recursive: true });
const YN = (v) => (v === 'Da' ? 'Da' : v === 'Nu' ? 'Nu' : '');

// first, rule-based observations shown to the client (the final one is made in the salon)
function evaluate(c) {
  const out = [];
  if (c.homeBleach === 'Da') out.push('Decolorarea făcută acasă sensibilizează fibra: vom începe cu un tratament de reconstrucție, ca părul să rămână sănătos.');
  if (c.boxDye === 'Da') out.push('Vopseaua din comerț lasă pigmenți greu de scos: transformarea poate avea nevoie de mai mult timp sau de o ședință în plus.');
  if (c.keratin === 'Da') out.push('Keratina din păr influențează felul în care culoarea se prinde: Florin va verifica de cât timp este și cum procedăm în siguranță.');
  if (c.perm === 'Da') out.push('Permanentul face părul mai fragil la decolorare: vom lucra cu produse de protecție și reconstrucție.');
  if (c.lastColor === 'Sub o lună') out.push('Ultima colorare este recentă: ideal ar fi să lăsăm părul să se odihnească puțin; discutăm la consultație.');
  if (c.allergy === 'Da') out.push('Ai menționat o alergie: facem un test de sensibilitate înainte de orice tehnică chimică.');
  if (!out.length) out.push('Părul tău pare un punct de plecare foarte bun pentru ' + (c.service ? c.service.toLowerCase() : 'transformarea dorită') + '.');
  out.push('Toate serviciile de vopsit, decolorat și balayage includ tratamente de reconstrucție și hidratare Florin Roșca Luxury Hair.');
  return out;
}

// the answers of a client file; with `base`, only the fields that were sent change (editing from the panel)
const CONSULT_KEYS = ['name', 'phone', 'email', 'preferred', 'service', 'lastColor', 'boxDye', 'homeBleach', 'keratin', 'keratinSince', 'perm', 'permSince', 'allergy', 'allergyDetails', 'notes'];
const CONSULT_STATUS = ['noua', 'contactata', 'programata', 'finalizata'];
function consultFields(body, base) {
  const b = base || {};
  const s = (k, max) => (body[k] !== undefined ? str(body[k], max) : b[k] || '');
  const yn = (k) => (body[k] !== undefined ? YN(body[k]) : b[k] || '');
  return {
    name: s('name', 120), phone: s('phone', 30), email: s('email', 120), preferred: s('preferred', 80), service: s('service', 40),
    lastColor: s('lastColor', 40), boxDye: yn('boxDye'), homeBleach: yn('homeBleach'),
    keratin: yn('keratin'), keratinSince: s('keratinSince', 80), perm: yn('perm'), permSince: s('permSince', 80),
    allergy: yn('allergy'), allergyDetails: s('allergyDetails', 200), notes: s('notes', 1000)
  };
}
// the salon may leave answers empty (a client met in the salon); the name stays mandatory
function consultCheck(c) {
  if (!c.name) return 'Scrie numele clientei.';
  if (c.phone && !/^[+0-9 ()-]{9,20}$/.test(c.phone)) return 'Numărul de telefon nu pare corect.';
  if (c.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email)) return 'Adresa de e-mail nu pare corectă.';
  return '';
}
// photos arrive as data URLs; "" removes one. Returns the new { key: file name } map.
function consultPhotos(id, sent, current, required) {
  const files = { ...(current || {}) }, drop = (f) => { try { fs.unlinkSync(path.join(PRIVATE, f)); } catch (e) {} };
  for (const k of ['photoFront', 'photoBack', 'photoDeposit']) {
    const v = (sent || {})[k];
    if (v === undefined || v === null) { if (required) throw new Error('Adaugă toate cele 3 poze (față, spate și dovada avansului).'); continue; }
    if (v === '' && !required) { if (files[k]) drop(files[k]); delete files[k]; continue; }
    const mt = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(v);
    if (!mt) throw new Error(required ? 'Adaugă toate cele 3 poze (față, spate și dovada avansului).' : 'O poză nu a putut fi citită. Alege o imagine JPG, PNG sau WebP.');
    const buf = Buffer.from(mt[2], 'base64');
    if (buf.length > 6e6) throw new Error('O poză este prea mare.');
    // a replaced photo gets a new name, so the browser does not show the old one from its cache
    const name = id + '-' + k + (files[k] ? '-' + Date.now().toString(36) : '') + '.' + mt[1].replace('jpeg', 'jpg');
    fs.writeFileSync(path.join(PRIVATE, name), buf);
    if (files[k]) drop(files[k]);
    files[k] = name;
  }
  return files;
}

async function saveConsult(body, origin) {
  const c = consultFields(body);
  if (!c.name || !/^[+0-9 ()-]{9,20}$/.test(c.phone)) throw new Error('Completează numele și un număr de telefon corect.');
  if (c.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email)) throw new Error('Adresa de e-mail nu pare corectă.');
  if (!c.service || !c.lastColor || !c.boxDye || !c.homeBleach || !c.keratin || !c.perm || !c.allergy) throw new Error('Răspunde la toate întrebările marcate cu *.');
  if (!body.depositAck || !body.gdpr) throw new Error('Bifează acordurile de la final.');
  const id = crypto.randomUUID(), files = consultPhotos(id, body.photos, {}, true);
  const list = store.read('consultations', []);
  const rec = { id, number: list.reduce((m, x) => Math.max(m, x.number || 0), 0) + 1, createdAt: new Date().toISOString(), status: 'noua', ...c, photos: files, evaluation: evaluate(c), consent: { gdpr: true, depositNonRefundable: true, at: new Date().toISOString() } };
  list.push(rec);
  store.write('consultations', list);
  mail((s) => (s.mail.salonNotify ? mailer.templates.consultSalon(rec, salonTo(s), origin) : null));
  try {   // the notification on the phone; whatever happens to it, the booking is saved
    push.notify({
      title: '📅 Programare nouă · ' + rec.name,
      body: [rec.service, rec.preferred ? 'ar vrea: ' + rec.preferred : '', rec.phone].filter(Boolean).join(' · '),
      url: './#programari', tag: 'consult-' + rec.number
    }, pushSubject()).catch(() => {});
  } catch (e) { console.error('notificare:', e.message); }
  return { number: rec.number, evaluation: rec.evaluation };
}

/* ---------- AI hair simulator settings ---------- */
const SIM_DEFAULT = {
  enabled: false,
  model: '',              // empty = automatic: the newest Nano Banana this key may use (or Pro, see quality)
  quality: 'auto',        // 'auto' = newest Nano Banana · 'pro' = Nano Banana Pro (slower, dearer)
  retouch: true,          // light, natural retouch of the face (skin, light); face shape never changes
  accessCode: '',
  dailyLimit: 30,
  perClient: 2,           // simulations a day for each client (her phone / browser)
  autoColors: true,       // the AI looks at the client's hair first and picks 3 colours it can reach, by Florin's rules below; else the 3 fixed colours
  rules: {
    negru: 'Păr negru (natural sau vopsit): 4 variante – burgundy, roșu, ciocolată și blond castaniu. Culoare uniformă pe toată lungimea, fără balayage și fără șuvițe (nu recomand), cu rădăcina naturală ușor mai închisă decât lungimile.',
    brunet: 'Nuanțe calde sau ciocolată.',
    blond: 'Nuanțe reci (alb, alb perlat), bej sau calde.',
    rosu: 'Blond bej, blond cald și, cu puțin noroc, silver.'
  },
  colors: [
    { id: 'c1', name: 'Balayage bej perlat', description: 'Soft pearl beige balayage: light creamy beige and pearl blonde pieces, darker natural root melting into lighter mid-lengths and ends.' },
    { id: 'c2', name: 'Blond alb perlat', description: 'Icy white-pearl platinum blonde balayage with a soft natural shadow root, luminous pearly ends, cool tones only.' },
    { id: 'c3', name: 'Balayage caramel-miere', description: 'Warm caramel and honey blonde balayage on a natural brown base, sun-kissed and dimensional.' }
  ]
};
const simDay = { list: [] };
// each client (her phone or browser, remembered with a cookie) may make `perClient` simulations a day (Romanian day, from midnight);
// the same internet address gets at most 5 times that, so clearing the cookie does not give unlimited tries. Kept on disk, so a restart does not reset it.
const simToday = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Bucharest' });
function simQuota() { const q = store.read('simulator-quota', {}); return q.date === simToday() ? q : { date: simToday(), dev: {}, ip: {} }; }
function simDevice(req) { const m = /(?:^|;\s*)fr_sim=([a-f0-9]{32})(?:;|$)/.exec(req.headers.cookie || ''); return m ? m[1] : ''; }
const simCookie = (req, id) => `fr_sim=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : ''}`;
function simLeft(sim, q, dev, who) {
  const per = Math.max(1, Number(sim.perClient) || 2);
  return Math.max(0, Math.min(per - (q.dev[dev] || 0), per * 5 - (q.ip[who] || 0)));
}
function simCount(dev, who, by) {
  const q = simQuota();
  q.dev[dev] = Math.max(0, (q.dev[dev] || 0) + by); q.ip[who] = Math.max(0, (q.ip[who] || 0) + by);
  store.write('simulator-quota', q);
}
// every simulation is kept for the salon (the client's photo + the variants the AI gave), so Florin can check the results; deleted after 30 days
const SIM_DIR = path.join(store.DATA_DIR, 'private', 'simulari');
const SIM_KEEP_DAYS = 30, SIM_KEEP_MAX = 300;
const simPending = new Map();   // run id -> time: the page may send smaller JPEG copies of the variants once, right after the run
const SIM_IMG = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/;
function simDelDir(id) { if (/^[\w-]+$/.test(id)) { try { fs.rmSync(path.join(SIM_DIR, id), { recursive: true, force: true }); } catch (e) {} } }
function simPrune() {
  const runs = store.read('simulator-runs', []), cut = Date.now() - SIM_KEEP_DAYS * 864e5;
  const keep = runs.filter((r) => Date.parse(r.at) > cut).slice(-SIM_KEEP_MAX);
  if (keep.length === runs.length) return;
  for (const r of runs) if (!keep.includes(r)) simDelDir(r.id);
  store.write('simulator-runs', keep);
}
// why a variant did not come out, told to the client in plain words (the panel keeps Google's exact reason)
function simWhy(r) {
  const n = r.tries > 1 ? ' (am încercat de ' + r.tries + ' ori)' : '';
  if (r.code === 'safety') return 'Google nu a acceptat poza din motive de siguranță' + n + '. Se întâmplă când în poză sunt mai multe persoane, când persoana pare minoră sau seamănă cu cineva cunoscut. Încearcă o poză doar cu tine, cu fața și părul la vedere.';
  if (r.code === 'photo') return 'AI-ul nu a reușit să coloreze părul din această poză' + n + '. Încearcă o poză cu lumină bună, cu părul desfăcut și bine vizibil.';
  if (r.code === 'quota' || r.code === 'net') return 'Serviciul AI a fost aglomerat chiar atunci' + n + '. Încearcă din nou peste un minut.';
  return 'Varianta nu a ieșit de data aceasta' + n + '.';
}
function simSaveRun(photo, results, extra) {
  const id = new Date().toISOString().replace(/\D/g, '').slice(0, 14) + '-' + crypto.randomBytes(4).toString('hex');
  const dir = path.join(SIM_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const put = (name, dataUrl) => {
    const m = SIM_IMG.exec(dataUrl || ''); if (!m) return '';
    const f = name + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
    fs.writeFileSync(path.join(dir, f), Buffer.from(m[2], 'base64')); return f;
  };
  const run = { id, at: new Date().toISOString(), photo: put('poza', photo), ...(extra || {}),
    variants: results.map((r, i) => ({ name: r.name, chance: r.chance || '', description: r.description || '', tries: r.tries || 1, file: r.image ? put('v' + (i + 1), r.image) : '', error: r.image ? '' : String(r.error || '').slice(0, 400) })) };
  const runs = store.read('simulator-runs', []); runs.push(run); store.write('simulator-runs', runs);
  simPrune();
  simPending.set(id, Date.now());
  return id;
}
// the test simulation made on 16 Dec at 19:11 for the example on the simulator page (before photos were kept): put in the list once, from the example pictures
(function simSeedExample() {
  try {
    if (store.read('simulator-seeded', false)) return;
    const id = '20261216171100-exemplu', dir = path.join(SIM_DIR, id), src = (f) => path.join(ROOT, 'assets', 'img', f);
    const runs = store.read('simulator-runs', []);
    if (!runs.some((r) => r.id === id) && fs.existsSync(src('sim-demo-before.webp'))) {
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(src('sim-demo-before.webp'), path.join(dir, 'poza.webp'));
      for (const k of [1, 2, 3]) fs.copyFileSync(src('sim-demo-' + k + '.webp'), path.join(dir, 'v' + k + '.webp'));
      runs.unshift({ id, at: '2026-12-16T17:11:00.000Z', note: 'Simularea de test făcută pentru exemplul de pe pagina simulatorului', photo: 'poza.webp',
        variants: ['Balayage bej perlat', 'Blond alb perlat', 'Balayage caramel-miere'].map((name, i) => ({ name, file: 'v' + (i + 1) + '.webp', error: '' })) });
      store.write('simulator-runs', runs);
    }
    store.write('simulator-seeded', true);
  } catch (e) { console.error('simulator example:', e.message); }
})();
setInterval(() => {
  try { simPrune(); } catch (e) {}
  const now = Date.now(); for (const [k, t] of simPending) if (now - t > 15 * 60e3) simPending.delete(k);
}, 3600e3).unref();
function simSettings() {
  const s = store.read('simulator', {});
  const out = { ...SIM_DEFAULT, ...s };
  if (!out.accessCode) { out.accessCode = crypto.randomBytes(3).toString('hex').toUpperCase(); store.write('simulator', out); }
  if (!out.modelAuto) { if (out.model === 'gemini-2.5-flash-image') out.model = ''; out.modelAuto = true; store.write('simulator', out); }   // the old fixed default becomes automatic (newest model)
  if (!out.rulesNegru2) { out.rules = { ...SIM_DEFAULT.rules, ...(out.rules || {}), negru: SIM_DEFAULT.rules.negru }; out.rulesNegru2 = true; store.write('simulator', out); }   // Florin's new rule for black hair (16 Dec)
  if (!out.limit30) { out.dailyLimit = 30; out.limit30 = true; store.write('simulator', out); }   // asked by the salon: at most 30 simulations a day (once; the panel can change it later)
  return out;
}

// background simulations: id -> { dev, at, done, code, body }; finished ones are dropped a few minutes after the page got them
const simJobs = new Map();
setInterval(() => { const now = Date.now(); for (const [k, j] of simJobs) if ((j.seen && now - j.seen > 5 * 60e3) || now - j.at > 30 * 60e3) simJobs.delete(k); }, 60e3).unref();
// the image model for this simulation: the one typed in the panel, else the newest Nano Banana this key may use (or Pro), looked up at most every 6 hours
let simAuto = { at: 0, want: '', model: '' };
async function simImageModel(sim, key) {
  if (sim.model) return sim.model;
  const want = sim.quality === 'pro' ? 'pro' : 'auto';
  if (simAuto.model && simAuto.want === want && Date.now() - simAuto.at < 6 * 3600e3) return simAuto.model;
  try { const m = await gemini.pickImageModel(key, want); if (m) { simAuto = { at: Date.now(), want, model: m }; return m; } } catch (e) { console.error('simulator image model:', e.message); }
  return 'gemini-2.5-flash-image';
}
async function simWork(sim, key, photo, { dev, who, boss, per }) {
  sim.model = await simImageModel(sim, key);
  // first the AI looks at her hair and picks 3 colours it can reach (Florin's rules from the panel); if that does not work, the 3 fixed colours
  let colors = sim.colors.slice(0, 3), analysis = null, analysisError = '';
  if (sim.autoColors !== false) {
    try {
      analysis = await gemini.analyzeHair(sim, key, photo, { ...SIM_DEFAULT.rules, ...(sim.rules || {}) });
      colors = analysis.colors.map((c, i) => ({ id: 'a' + (i + 1), name: c.name, description: c.description, chance: c.chance, length: analysis.length }));
      if (analysis.model && analysis.model !== sim.analysisModel) { const s2 = simSettings(); s2.analysisModel = analysis.model; store.write('simulator', s2); }
    } catch (e) { analysisError = String(e.message || e).slice(0, 300); console.error('simulator analysis:', analysisError); }
  }
  if (!colors.length) { simDay.list.pop(); return { code: 400, body: { error: 'Simulatorul nu are culori setate încă. Încearcă mai târziu.' } }; }
  // each colour gets up to 3 tries (Gemini sometimes sends no picture); stops early for key / payment / model problems and after about 2 minutes
  const started = Date.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const one = async (c) => {
    const base = { id: c.id, name: c.name, chance: c.chance || '', description: c.description };
    let last, tries = 0;
    for (let i = 0; i < 3; i++) {
      if (i && Date.now() - started > 120e3) break;
      tries++;
      try { return { ...base, tries, image: await gemini.editHair(sim, key, photo, c, i) }; }
      catch (e) {
        last = e;
        if (['key', 'billing', 'model'].includes(e.code)) break;
        if (e.code === 'safety' && i >= 1) break;          // blocked twice for safety: a third try will not change it
        if (e.code === 'quota' || e.code === 'net') await wait(2500);
      }
    }
    return { ...base, tries, error: last ? last.message : 'eroare', code: (last && last.code) || 'api' };
  };
  const run = () => Promise.all(colors.map(one));
  let results = await run();
  // the model written in the panel no longer exists at Google: take the newest image model the key can use, remember it, try once more
  if (results.every((r) => r.code === 'model')) {
    try {
      const next = await gemini.pickImageModel(key);
      if (next && next !== sim.model) { if (simSettings().model) { const s2 = simSettings(); s2.model = next; store.write('simulator', s2); } else simAuto = { at: Date.now(), want: sim.quality === 'pro' ? 'pro' : 'auto', model: next }; sim.model = next; results = await run(); }
    } catch (e) { console.error('simulator model:', e.message); }
  }
  const bad = results.find((r) => r.error);
  const log = store.read('simulator-log', []);
  // the reason of a failure is kept for the panel (the salon has to see it); the client gets it in plain words
  log.push({ at: new Date().toISOString(), ok: results.filter((r) => r.image).length, failed: results.filter((r) => r.error).length, ...(bad ? { err: String(bad.error).slice(0, 400), code: bad.code } : {}) });
  store.write('simulator-log', log.slice(-500));
  // kept for the salon: the client's photo and what the AI gave (also when this photo gave nothing, so Florin sees why)
  let runId = '';
  const photoFault = (r) => r.code === 'photo' || r.code === 'safety';
  const counts = results.some((r) => r.image) || results.every(photoFault);
  if (counts) {
    const extra = analysis ? { auto: true, category: analysis.category, hair: analysis.hair } : { auto: false, ...(analysisError ? { analysisError } : {}) };
    try { runId = simSaveRun(photo, results, extra); } catch (e) { console.error('simulator save:', e.message); }
    if (!boss) simCount(dev, who, 1);   // counted only now, when she got an answer
  } else simDay.list.pop();             // not her fault: the attempt does not count
  const left = boss ? 99 : simLeft(sim, simQuota(), dev, who);
  if (!results.some((r) => r.image)) {
    if (results.every(photoFault)) return { code: 422, body: { error: 'Din această poză nu a ieșit nicio variantă. ' + simWhy(results[0]), left, admin: boss } };
    // only a short code goes out (billing / key / quota / model / net / api), never Google's text; the panel shows the full reason
    return { code: 503, body: { error: 'Simulatorul nu este disponibil în acest moment. Te rugăm să încerci puțin mai târziu; încercarea nu ți s-a socotit.', reason: (bad && bad.code) || 'api' } };
  }
  return { code: 200, body: { run: runId, left, admin: boss, perClient: per, hair: analysis ? analysis.hair : '',
    results: results.map((r) => (r.image ? { id: r.id, name: r.name, chance: r.chance, image: r.image } : { id: r.id, name: r.name, error: simWhy(r) })) } };
}

/* ---------- routes ---------- */
async function api(req, res, url) {
  const p = url.pathname, m = req.method;

  // public
  if (p === '/api/products' && m === 'GET') return ok(res, publicProducts());
  if (p === '/api/categories' && m === 'GET') return ok(res, store.categories());
  if (p === '/api/content' && m === 'GET') return ok(res, store.read('content', {}));
  if (p === '/api/shop' && m === 'GET') {
    const s = store.settings();
    return ok(res, { enabled: s.shopEnabled, shippingCost: s.shippingCost, freeShippingFrom: s.freeShippingFrom, cod: s.codEnabled, card: payReady(s), wallets: !!s.pay.wallets, chatCallback: !!s.chat.callback });
  }
  // withdrawal from the contract: the online form (the customer gets a confirmation of receipt by e-mail)
  if (p === '/api/withdrawal' && m === 'POST') {
    try {
      const b = await readBody(req, 8000);
      const orderNo = str(b.order, 20).replace(/^#/, ''), email = str(b.email, 120), name = str(b.name, 80), details = str(b.details, 600);
      if (!orderNo || !mailer.isEmail(email)) throw new Error('Completează numărul comenzii și o adresă de e-mail corectă.');
      if (chatLimit('w' + ip(req), 5, 3600e3)) throw new Error('Prea multe cereri. Te rugăm să ne scrii la florinroscasalon@yahoo.com.');
      const list = store.read('withdrawals', []), now = new Date().toISOString();
      const order = store.read('orders', []).find((o) => String(o.number) === orderNo);
      const rec = { id: crypto.randomUUID(), number: list.reduce((mx, w) => Math.max(mx, w.number || 0), 100) + 1, at: now, order: orderNo, email, name, details,
        matched: !!(order && String(order.customer.email || '').toLowerCase() === email.toLowerCase()), status: 'noua' };
      list.push(rec);
      store.write('withdrawals', list);
      const when = new Intl.DateTimeFormat('ro-RO', { timeZone: 'Europe/Bucharest', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(now));
      const origin = siteOrigin(req), s = store.settings();
      mail(() => mailer.templates.withdrawalCustomer(rec, when));
      mail((st) => mailer.templates.withdrawalSalon(rec, when, salonTo(st), origin));
      return ok(res, { number: rec.number, order: orderNo, when, mailed: !!(s.mail.enabled && mailer.configured(s.mail, store.secrets().mailPass)) });
    } catch (e) { return fail(res, 400, e.message); }
  }
  // the virtual assistant: every question is kept, so the salon sees what visitors ask
  if (p === '/api/chat' && m === 'POST') {
    const b = await readBody(req, 5000), text = str(b.text, 300);
    if (!CHAT_ID.test(b.sid || '') || !text || chatLimit('m' + ip(req), 80, 600e3)) return ok(res, { ok: false });
    const list = store.read('chats', []), c = chatConv(list, b.sid, b.page);
    if (c.messages.length >= 80) return ok(res, { ok: false });
    const now = new Date().toISOString();
    c.messages.push({ at: now, text, topic: /^[a-z-]{1,24}$/.test(b.topic || '') && b.topic !== 'apel' ? b.topic : null, quick: !!b.quick });
    c.lastAt = now;
    saveChats(list);
    return ok(res, { ok: true });
  }
  // a visitor leaves a name and a phone number to be called back
  if (p === '/api/chat/contact' && m === 'POST') {
    try {
      const b = await readBody(req, 5000);
      if (!store.settings().chat.callback) throw new Error('Momentan nu putem prelua cereri de apel. Te rugăm să suni la 0732 937 622.');
      if (!CHAT_ID.test(b.sid || '')) throw new Error('Reîncarcă pagina și încearcă din nou.');
      const name = str(b.name, 80), phone = str(b.phone, 30), note = str(b.note, 300);
      if (!name || !/^[+0-9 ()-]{9,20}$/.test(phone)) throw new Error('Scrie numele și un număr de telefon corect.');
      if (!b.consent) throw new Error('Bifează acordul, ca să te putem suna.');
      if (chatLimit('c' + ip(req), 5, 3600e3)) throw new Error('Prea multe cereri. Te rugăm să suni la 0732 937 622.');
      const list = store.read('chats', []), c = chatConv(list, b.sid, b.page), now = new Date().toISOString();
      c.contact = { name, phone, note, at: now, status: 'nou' };
      c.messages.push({ at: now, text: 'A cerut să fie sunat(ă)' + (note ? ': ' + note : ''), topic: 'apel', quick: true });
      c.lastAt = now;
      saveChats(list);
      const origin = siteOrigin(req);
      mail((s) => (s.mail.salonNotify ? mailer.templates.callbackSalon(c.contact, salonTo(s), origin) : null));
      return ok(res, { ok: true });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p === '/api/order' && m === 'POST') {
    try { return ok(res, await placeOrder(await readBody(req), siteOrigin(req))); }
    catch (e) { return fail(res, 400, e.message); }
  }
  // the customer comes back from the payment page: what happened with the order?
  if (p === '/api/order/status' && m === 'GET') {
    const o = publicOrder(url.searchParams.get('n'), url.searchParams.get('t')), s = store.settings();
    if (!o) return fail(res, 404, 'Comanda nu a fost găsită.');
    return ok(res, { number: o.number, total: o.total, payment: o.payment, paid: !!o.paid, cancelled: o.status === 'anulata',
      canPay: !o.paid && o.status !== 'anulata' && payReady(s), cod: !!s.codEnabled, message: (o.pay && o.pay.status === 'esuata' && o.pay.message) || '' });
  }
  // try the card payment again / switch an unpaid card order to ramburs
  if ((p === '/api/order/pay' || p === '/api/order/cod') && m === 'POST') {
    try {
      const b = await readBody(req), s = store.settings();
      const orders = store.read('orders', []), o = orders.find((x) => String(x.number) === String(b.number) && x.payToken && x.payToken === b.token);
      if (!o) return fail(res, 404, 'Comanda nu a fost găsită.');
      if (o.paid) return fail(res, 400, 'Comanda este deja plătită.');
      if (o.status === 'anulata') return fail(res, 400, 'Comanda a fost anulată. Te rugăm să o plasezi din nou.');
      if (p === '/api/order/pay') {
        if (!payReady(s)) return fail(res, 400, 'Plata cu cardul nu este disponibilă momentan.');
        o.payment = 'card'; o.origin = siteOrigin(req) || o.origin;
        store.write('orders', orders);
        return ok(res, { number: o.number, total: o.total, pay: payRequest(o) });
      }
      if (!s.codEnabled) return fail(res, 400, 'Plata ramburs nu este disponibilă.');
      if (o.payment === 'ramburs') return ok(res, { number: o.number, total: o.total });
      o.payment = 'ramburs';
      store.write('orders', orders);
      await confirmOrder(o);
      return ok(res, { number: o.number, total: o.total });
    } catch (e) { return fail(res, 400, e.message); }
  }
  // EuPlatesc → server (Silent URL): the trusted confirmation of a payment. The answer must be the plain text OK.
  if (p === '/api/pay/euplatesc/ipn' && m === 'POST') {
    let r;
    try { r = ep.verify(await readForm(req), store.settings().pay, store.secrets().payKey); }
    catch (e) { console.error('EuPlatesc IPN respins:', e.message); return text(res, 400, 'INVALID'); }
    await applyPayment(r);
    return text(res, 200, 'OK');
  }
  // EuPlatesc → the customer's browser, after the payment page
  if (p === '/api/pay/euplatesc/return' && (m === 'POST' || m === 'GET')) {
    let r;
    try { r = ep.verify(m === 'POST' ? await readForm(req) : Object.fromEntries(url.searchParams), store.settings().pay, store.secrets().payKey); }
    catch (e) { return redirect(res, '/magazin.html?plata=necunoscut'); }
    const out = await applyPayment(r);
    if (out.test) return redirect(res, '/admin/#plati');
    if (!out.order) return redirect(res, '/magazin.html?plata=necunoscut');
    return redirect(res, '/magazin.html?plata=' + (out.order.paid ? 'ok' : 'esuata') + '&comanda=' + out.order.number + '&t=' + out.order.payToken);
  }

  // AI hair simulator (simulator.html: works while switched on; linked from the site only when "on the site" is ticked too)
  if (p === '/api/simulator/info' && m === 'GET') {
    const sim = simSettings(), dev = simDevice(req) || crypto.randomBytes(16).toString('hex');
    return send(res, 200, { enabled: !!(sim.enabled && store.secrets().geminiKey), onSite: !!(sim.enabled && sim.onSite && store.secrets().geminiKey), colors: sim.colors.map((c) => ({ id: c.id, name: c.name })),
      perClient: Math.max(1, Number(sim.perClient) || 2), left: simLeft(sim, simQuota(), dev, ip(req)), admin: auth.isAdmin(req) }, { 'Set-Cookie': simCookie(req, dev) });
  }
  // the simulation runs in the background (it can take over a minute: Cloudflare cuts requests after 100 s); the page asks every few seconds
  if (p === '/api/simulator' && m === 'POST') {
    const sim = simSettings(), key = store.secrets().geminiKey;
    if (!sim.enabled || !key) return fail(res, 403, 'Simulatorul nu este pornit încă.');
    let b;
    try { b = await readBody(req, 12e6); } catch (e) { return fail(res, 413, 'Poza este prea mare. Încearcă altă poză.'); }
    if (!b.consent) return fail(res, 400, 'Bifează acordul pentru folosirea pozei.');
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(b.photo || '')) return fail(res, 400, 'Poza nu a putut fi citită. Încearcă altă poză.');
    // limit: `perClient` simulations a day for each client (counted only when she gets a result), `dailyLimit` a day in total (costs)
    const now = Date.now(), who = ip(req), dev = simDevice(req) || crypto.randomBytes(16).toString('hex'), per = Math.max(1, Number(sim.perClient) || 2);
    const cookie = { 'Set-Cookie': simCookie(req, dev) };
    simDay.list = simDay.list.filter((t) => now - t < 864e5);
    const boss = auth.isAdmin(req);   // Florin, logged in to the panel on this phone: no per-client limit, so he can test
    for (const [k, j] of simJobs) if (j.dev === dev && !j.done) return send(res, 429, { error: 'Ai deja o simulare în lucru. Așteaptă să se termine.' }, cookie);
    if (!boss && !simLeft(sim, simQuota(), dev, who)) return send(res, 429, { error: `Ai atins limita de ${per} ${per === 1 ? 'simulare' : 'simulări'} pe azi. Poți încerca din nou mâine.`, left: 0, limit: 'client' }, cookie);
    if (simDay.list.length >= (sim.dailyLimit || 60)) return send(res, 429, { error: 'Limita de simulări pe azi a salonului a fost atinsă. Încearcă mâine.', limit: 'day' }, cookie);
    simDay.list.push(now);
    const id = crypto.randomBytes(12).toString('hex'), job = { dev, at: now, done: false };
    simJobs.set(id, job);
    simWork(sim, key, b.photo, { dev, who, boss, per }).then((r) => Object.assign(job, r, { done: true }))
      .catch((e) => { console.error('simulator:', e.message); simDay.list.pop(); Object.assign(job, { done: true, code: 503, body: { error: 'Simulatorul nu este disponibil în acest moment. Te rugăm să încerci puțin mai târziu.' } }); });
    return send(res, 202, { job: id }, cookie);
  }
  const sj = p.match(/^\/api\/simulator\/job\/([a-f0-9]{24})$/);
  if (sj && m === 'GET') {
    const job = simJobs.get(sj[1]);
    // gone: the site restarted meanwhile (an update) – the attempt was not counted
    if (!job) return send(res, 404, { error: 'Simularea s-a întrerupt (site-ul tocmai se actualiza). Încearcă din nou; încercarea nu ți s-a socotit.', gone: true });
    if (!job.done) return ok(res, { pending: true });
    job.seen = job.seen || Date.now();
    return send(res, job.code, job.body);
  }
  // the page sends back smaller JPEG copies of the variants it just got (the AI's PNGs are large); once per run, within 15 minutes
  if (p === '/api/simulator/keep' && m === 'POST') {
    let b; try { b = await readBody(req, 8e6); } catch (e) { return fail(res, 413, 'Prea mare.'); }
    const id = String(b.run || ''), t = simPending.get(id);
    if (!t || Date.now() - t > 15 * 60e3 || !/^[\w-]+$/.test(id)) return fail(res, 404, 'Nu există.');
    simPending.delete(id);
    const runs = store.read('simulator-runs', []), run = runs.find((r) => r.id === id);
    if (!run) return fail(res, 404, 'Nu există.');
    for (const x of Array.isArray(b.images) ? b.images.slice(0, 4) : []) {
      const v = run.variants[Number(x && x.i)], mm = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec((x && x.image) || '');
      if (!v || !v.file || !mm || mm[1].length > 2.5e6) continue;
      const f = 'v' + (Number(x.i) + 1) + '.jpg', old = v.file;
      fs.writeFileSync(path.join(SIM_DIR, id, f), Buffer.from(mm[1], 'base64'));
      if (old !== f) { try { fs.unlinkSync(path.join(SIM_DIR, id, old)); } catch (e) {} }
      v.file = f;
    }
    store.write('simulator-runs', runs);
    return ok(res, { ok: true });
  }

  if (p === '/api/consult' && m === 'POST') {
    try { return ok(res, await saveConsult(await readBody(req, 20e6), siteOrigin(req))); }
    catch (e) { return fail(res, 400, e.message === 'too_large' ? 'Pozele sunt prea mari.' : e.message); }
  }

  // login
  if (p === '/api/admin/status' && m === 'GET') return ok(res, { loggedIn: auth.isAdmin(req), needsSetup: !auth.passwordHash() });
  if (p === '/api/admin/login' && m === 'POST') {
    if (auth.tooMany(ip(req))) return fail(res, 429, 'Prea multe încercări. Încearcă din nou peste 15 minute.');
    const b = await readBody(req);
    let hash = auth.passwordHash();
    if (!hash) {
      if (typeof b.password !== 'string' || b.password.length < 8) return fail(res, 400, 'Alege o parolă de minim 8 caractere.');
      auth.setPassword(b.password); hash = auth.passwordHash();
    }
    if (!auth.checkPassword(b.password, hash)) { auth.failed(ip(req)); return fail(res, 401, 'Parolă greșită.'); }
    auth.succeeded(ip(req));
    return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(req) });
  }
  if (p === '/api/admin/logout' && m === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });

  // everything below needs the admin session
  if (!p.startsWith('/api/admin/')) return fail(res, 404, 'Nu există.');
  if (!auth.isAdmin(req)) return fail(res, 401, 'Trebuie să te autentifici.');
  if (m !== 'GET' && req.headers['x-fr-admin'] !== '1') return fail(res, 403, 'Cerere respinsă.');

  if (p === '/api/admin/password' && m === 'POST') {
    const b = await readBody(req);
    if (!auth.checkPassword(b.current, auth.passwordHash())) return fail(res, 400, 'Parola actuală este greșită.');
    if (typeof b.next !== 'string' || b.next.length < 8) return fail(res, 400, 'Parola nouă trebuie să aibă minim 8 caractere.');
    auth.setPassword(b.next);
    return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(req) });
  }

  // dashboard
  if (p === '/api/admin/summary' && m === 'GET') {
    const orders = store.read('orders', []), products = store.products(), s = store.settings();
    const since = Date.now() - 30 * 864e5;
    const recent = orders.filter((o) => Date.parse(o.createdAt) > since && o.status !== 'anulata' && !awaitingPay(o));
    return ok(res, {
      newOrders: orders.filter((o) => o.status === 'noua' && !awaitingPay(o)).length,
      unpaidCard: orders.filter((o) => o.status === 'noua' && awaitingPay(o)).length,
      pay: { enabled: !!s.pay.enabled, ready: payReady(s) },
      chat: chatStats(store.read('chats', [])),
      withdrawals: store.read('withdrawals', []).filter((w) => w.status === 'noua').length,
      mail: { enabled: !!s.mail.enabled, ready: mailer.configured(s.mail, store.secrets().mailPass), lastError: s.mail.lastError },
      newConsults: store.read('consultations', []).filter((c) => c.status === 'noua').length,
      parcels: orders.filter((o) => (o.status === 'noua' || o.status === 'confirmata') && !awaitingPay(o)).length,
      orders30: recent.length,
      revenue30: money(recent.reduce((a, o) => a + o.total, 0)),
      salon: periodStats(store.read('sales', []).filter((x) => !x.cancelled)),
      online: periodStats(orders.filter((o) => o.status !== 'anulata' && !awaitingPay(o))),
      lowStock: products.filter((x) => x.active && x.stock != null && x.stock <= 3).map((x) => ({ name: x.name, size: x.size, stock: x.stock })),
      smartbill: { configured: !!(s.smartbill.email && s.smartbill.cif && store.secrets().smartbillToken), lastSync: s.smartbill.lastSync, lastSyncError: s.smartbill.lastSyncError },
      attention: alertCount(alerts())
    });
  }

  // "Atenție": the problems + putting one aside
  if (p === '/api/admin/alerts' && m === 'GET') { const items = alerts(); return ok(res, { items, count: alertCount(items) }); }
  if (p === '/api/admin/alerts/done' && m === 'POST') {
    const key = str((await readBody(req, 2000)).key, 80), hit = alerts().find((a) => a.key === key && a.dismiss);
    if (!hit) return fail(res, 404, 'Atenționarea nu mai există.');
    const done = store.read('alerts-done', {}); done[key] = new Date().toISOString();
    const keys = Object.keys(done); for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete done[k];
    store.write('alerts-done', done);
    const items = alerts(); return ok(res, { items, count: alertCount(items) });
  }
  // notifications on the phone (the panel's app)
  if (p === '/api/admin/push' && m === 'GET') return ok(res, { key: push.keys().publicKey, devices: push.count() });
  if (p === '/api/admin/push/subscribe' && m === 'POST') {
    try { const b = await readBody(req, 6000); push.subscribe(b.subscription, b.device); return ok(res, { ok: true, devices: push.count() }); }
    catch (e) { return fail(res, 400, e.message); }
  }
  if (p === '/api/admin/push/unsubscribe' && m === 'POST') { push.unsubscribe(str((await readBody(req, 3000)).endpoint, 1000)); return ok(res, { ok: true, devices: push.count() }); }
  if (p === '/api/admin/push/test' && m === 'POST') {
    const endpoint = str((await readBody(req, 3000)).endpoint, 1000);
    if (!push.has(endpoint)) return fail(res, 400, 'Acest telefon nu mai este abonat. Pornește din nou notificările.');
    const r = await push.notify({ title: '🔔 Notificările funcționează', body: 'Așa vei afla de comenzile noi și de problemele din panou.', url: './#atentie', tag: 'test' }, pushSubject(), endpoint);
    return r.sent ? ok(res, { ok: true }) : fail(res, 502, r.error ? 'Notificarea nu a putut fi trimisă: ' + r.error + '.' : 'Acest telefon nu mai primește notificări. Pornește-le din nou.');
  }

  // products
  if (p === '/api/admin/products' && m === 'GET') return ok(res, store.products().sort((a, b) => (a.order || 0) - (b.order || 0)));
  if (p === '/api/admin/products' && m === 'POST') {
    try {
      const b = await readBody(req), list = store.products();
      const prod = cleanProduct(b, null); prod.order = list.reduce((mx, x) => Math.max(mx, x.order || 0), 0) + 1;
      if (prod.stock === undefined) prod.stock = null;
      list.push(prod); store.write('products', list); return ok(res, prod);
    } catch (e) { return fail(res, 400, e.message); }
  }
  const pm = p.match(/^\/api\/admin\/products\/([\w-]+)$/);
  if (pm && m === 'PUT') {
    try {
      const list = store.products(), i = list.findIndex((x) => x.id === pm[1]);
      if (i < 0) return fail(res, 404, 'Produsul nu există.');
      list[i] = cleanProduct(await readBody(req), list[i]); store.write('products', list); return ok(res, list[i]);
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (pm && m === 'DELETE') {
    store.write('products', store.products().filter((x) => x.id !== pm[1])); return ok(res, { ok: true });
  }
  if (p === '/api/admin/products/order' && m === 'POST') {
    const ids = (await readBody(req)).ids || [];
    store.write('products', store.products().map((x) => ({ ...x, order: ids.indexOf(x.id) < 0 ? 999 : ids.indexOf(x.id) + 1 })));
    return ok(res, { ok: true });
  }

  // categories: add / rename / reorder / delete
  if (p === '/api/admin/categories' && m === 'GET') return ok(res, store.categories());
  if (p === '/api/admin/categories' && m === 'PUT') {
    const b = await readBody(req), list = Array.isArray(b.categories) ? b.categories.slice(0, 50) : [];
    const used = new Set(store.products().map((x) => x.category));
    const out = [], seen = new Set();
    list.forEach((c, i) => {
      const name = str(c.name, 60); if (!name) return;
      let id = /^[a-z0-9-]{1,40}$/.test(c.id || '') ? c.id : name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'cat';
      while (seen.has(id)) id += '-2';
      seen.add(id); out.push({ id, name, order: i + 1 });
    });
    if (!out.length) return fail(res, 400, 'Trebuie să existe cel puțin o categorie.');
    const missing = [...used].filter((id) => !seen.has(id));
    if (missing.length) {
      const old = store.categories().filter((c) => missing.includes(c.id)).map((c) => c.name).join(', ');
      return fail(res, 400, `Nu poți șterge o categorie care are produse (${old}). Mută întâi produsele în altă categorie.`);
    }
    store.write('categories', out); return ok(res, out);
  }
  const dup = p.match(/^\/api\/admin\/products\/([\w-]+)\/duplicate$/);
  if (dup && m === 'POST') {
    const list = store.products(), src = list.find((x) => x.id === dup[1]);
    if (!src) return fail(res, 404, 'Produsul nu există.');
    const copy = { ...src, id: src.id.replace(/-[0-9a-f]{4}$/, '') + '-' + crypto.randomBytes(2).toString('hex'), name: src.name + ' (copie)', stock: src.stock == null ? null : 0, active: false, order: list.reduce((mx, x) => Math.max(mx, x.order || 0), 0) + 1 };
    list.push(copy); store.write('products', list); return ok(res, copy);
  }

  // image upload (base64 from the browser)
  if (p === '/api/admin/upload' && m === 'POST') {
    try {
      const b = await readBody(req, 8e6);
      const mt = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/.exec(b.data || '');
      if (!mt) return fail(res, 400, 'Sunt acceptate doar imagini JPG, PNG sau WEBP.');
      const buf = Buffer.from(mt[2], 'base64');
      if (buf.length > 5e6) return fail(res, 400, 'Imaginea este prea mare (max. 5 MB).');
      const name = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + '.' + mt[1].replace('jpeg', 'jpg');
      fs.writeFileSync(path.join(UPLOADS, name), buf);
      return ok(res, { path: 'uploads/' + name });
    } catch (e) { return fail(res, 400, 'Încărcarea a eșuat.'); }
  }

  // stock movements (manual in / out)
  const sm = p.match(/^\/api\/admin\/products\/([\w-]+)\/stock$/);
  if (sm && m === 'POST') {
    const b = await readBody(req), list = store.products(), prod = list.find((x) => x.id === sm[1]);
    if (!prod) return fail(res, 404, 'Produsul nu există.');
    if (prod.service) return fail(res, 400, 'Serviciile nu au stoc.');
    const delta = Math.round(num(b.delta) || 0);
    if (!delta) return fail(res, 400, 'Scrie câte bucăți adaugi sau scazi.');
    const before = prod.stock == null ? 0 : prod.stock;
    prod.stock = Math.max(0, before + delta);
    store.write('products', list);
    const moves = store.read('stock-moves', []);
    moves.push({ at: new Date().toISOString(), productId: prod.id, name: prod.name + (prod.size ? ' ' + prod.size : ''), delta, before, after: prod.stock, reason: str(b.reason, 120) || (delta > 0 ? 'Intrare marfă' : 'Ieșire') });
    store.write('stock-moves', moves.slice(-2000));
    return ok(res, prod);
  }
  if (p === '/api/admin/stock-moves' && m === 'GET') return ok(res, store.read('stock-moves', []).slice(-200).reverse());

  // sales in the salon
  if (p === '/api/admin/sales' && m === 'GET') return ok(res, withInvoiceLinks('sales').slice().reverse().slice(0, 500).map(saleOut));
  // ---- fiscal receipts (bon fiscal) through SmartBill and the cash register ----
  // the salon's computer (the one with the cash register folder connected) says "I am here" and gets the receipts waiting to be printed
  if (p === '/api/admin/casa/ping' && m === 'POST') {
    casaSeen = Date.now();
    const since = Date.now() - 36 * 3600e3;
    return ok(res, { pending: store.read('sales', []).filter((x) => x.receipt && !x.receipt.printedAt && !x.cancelled && Date.parse(x.receipt.at) > since)
      .map((x) => ({ id: x.id, number: x.number, total: x.total })) });
  }
  if (p === '/api/admin/casa' && m === 'GET') return ok(res, { enabled: receiptsOn(), online: casaOnline(), file: store.settings().smartbill.receiptFile || 'bon.txt' });
  const rc = p.match(/^\/api\/admin\/sales\/([\w-]+)\/(receipt|receipt-text|receipt-printed|receipt-unprinted)$/);
  if (rc && (m === 'POST' || m === 'GET')) {
    const sales = store.read('sales', []), sale = sales.find((x) => x.id === rc[1]);
    if (!sale) return fail(res, 404, 'Vânzarea nu există.');
    const keep = () => store.write('sales', store.read('sales', []).map((x) => (x.id === sale.id ? sale : x)));
    if (rc[2] === 'receipt' && m === 'POST') {            // issue the receipt for a sale that has none yet
      if (!receiptsOn()) return fail(res, 400, 'Bonul fiscal din aplicație nu este pornit (panou → SmartBill).');
      if (sale.cancelled) return fail(res, 400, 'Vânzarea este anulată.');
      if (sale.receipt) return fail(res, 400, 'Vânzarea are deja bon fiscal.');
      const b = await readBody(req);
      try { const text = await issueSaleReceipt(sale, !!b.canPrint); keep(); return ok(res, { ...saleOut(sale), receiptText: text }); }
      catch (e) { sale.receiptError = e.message; keep(); return fail(res, 400, e.message); }
    }
    if (!sale.receipt) return fail(res, 400, 'Vânzarea nu are bon fiscal.');
    if (rc[2] === 'receipt-text' && m === 'GET') {        // the text for the cash register (kept from the moment the receipt was issued)
      if (sale.receipt.text) return ok(res, { text: sale.receipt.text });
      try { return ok(res, { text: await sb.receiptText(store.settings().smartbill, store.secrets().smartbillToken, sale.receipt.id) }); }
      catch (e) { return fail(res, 400, e.message); }
    }
    // The panel claims the receipt BEFORE writing the file for the cash register: a receipt goes to the cash register at most once
    // (a second device, or a retry after a lost answer, is refused). Sending it again is a deliberate action ("again").
    if (rc[2] === 'receipt-printed' && m === 'POST') {
      const b = await readBody(req);
      if (sale.cancelled) return fail(res, 400, 'Vânzarea este anulată.');
      if (sale.receipt.printedAt && !b.again) return fail(res, 409, 'Bonul a fost deja trimis la casa de marcat.');
      sale.receipt.printedAt = new Date().toISOString(); sale.receipt.sent = (sale.receipt.sent || 0) + 1; keep();
      return ok(res, saleOut(sale));
    }
    if (rc[2] === 'receipt-unprinted' && m === 'POST') {  // writing the file failed: the receipt waits again
      sale.receipt.printedAt = null; sale.receipt.sent = Math.max(0, (sale.receipt.sent || 1) - 1); keep();
      return ok(res, saleOut(sale));
    }
    return fail(res, 405, 'Metodă nepermisă.');
  }
  if (p === '/api/admin/sales' && m === 'POST') {
    const b = await readBody(req), list = store.products(), items = [];
    for (const line of Array.isArray(b.items) ? b.items.slice(0, 50) : []) {
      const prod = list.find((x) => x.id === line.id);
      const qty = Math.max(1, Math.min(500, Math.round(num(line.qty) || 0)));
      if (!prod) return fail(res, 400, 'Un produs nu mai există.');
      if (prod.stock != null && prod.stock < qty) return fail(res, 400, `Stoc insuficient pentru „${prod.name}” (în stoc: ${prod.stock}).`);
      const price = num(line.price); 
      items.push({ id: prod.id, name: prod.name, size: prod.size, qty, price: price != null && price >= 0 ? money(price) : prod.price, ...(prod.service ? { service: true } : {}) });
    }
    if (!items.length) return fail(res, 400, 'Alege cel puțin un produs sau un serviciu.');
    for (const it of items) { const prod = list.find((x) => x.id === it.id); if (prod.stock != null) prod.stock = Math.max(0, prod.stock - it.qty); }
    store.write('products', list);
    const sales = store.read('sales', []);
    const sale = { id: crypto.randomUUID(), number: sales.reduce((mx, x) => Math.max(mx, x.number || 0), 0) + 1, createdAt: new Date().toISOString(),
      items, total: money(items.reduce((a, i) => a + i.price * i.qty, 0)), payment: ['cash', 'card', 'transfer'].includes(b.payment) ? b.payment : 'cash',
      client: str(b.client, 120), phone: str(b.phone, 30), note: str(b.note, 300), cancelled: false };
    sales.push(sale); store.write('sales', sales);
    if (b.invoice && store.secrets().smartbillToken) {
      try { await issueSaleInvoice(sale); } catch (e) { sale.invoiceError = e.message; }
      store.write('sales', sales.map((x) => (x.id === sale.id ? sale : x)));
    }
    // fiscal receipt: only when a cash register can print it now (this device, or the salon's computer with the panel open)
    let receiptText = '';
    if (b.receipt && receiptsOn()) {
      try { receiptText = await issueSaleReceipt(sale, !!b.canPrint); } catch (e) { sale.receiptError = e.message; }
      store.write('sales', store.read('sales', []).map((x) => (x.id === sale.id ? sale : x)));
    }
    return ok(res, { ...saleOut(sale), receiptText });
  }
  // invoice for a sale that was saved without one
  const si = p.match(/^\/api\/admin\/sales\/([\w-]+)\/invoice$/);
  if (si && m === 'POST') {
    const sales = store.read('sales', []), sale = sales.find((x) => x.id === si[1]);
    if (!sale || sale.cancelled) return fail(res, 404, 'Vânzarea nu există sau este anulată.');
    if (sale.invoice) return fail(res, 400, 'Vânzarea are deja factură.');
    if (!store.secrets().smartbillToken) return fail(res, 400, 'SmartBill nu este conectat.');
    const b = await readBody(req);
    if (b.client !== undefined) sale.client = str(b.client, 120);
    if (b.phone !== undefined) sale.phone = str(b.phone, 30);
    try { await issueSaleInvoice(sale); store.write('sales', sales); return ok(res, saleOut(sale)); }
    catch (e) { sale.invoiceError = e.message; store.write('sales', sales); return fail(res, 400, e.message); }
  }
  const sl = p.match(/^\/api\/admin\/sales\/([\w-]+)\/cancel$/);
  if (sl && m === 'POST') {
    const sales = store.read('sales', []), sale = sales.find((x) => x.id === sl[1]);
    if (!sale || sale.cancelled) return fail(res, 400, 'Vânzarea nu există sau e deja anulată.');
    const list = store.products();
    for (const it of sale.items) { const prod = list.find((x) => x.id === it.id); if (prod && prod.stock != null) prod.stock += it.qty; }
    store.write('products', list);
    sale.cancelled = true; sale.cancelledAt = new Date().toISOString();
    store.write('sales', sales); return ok(res, saleOut(sale));
  }

  // site texts
  if (p === '/api/admin/content' && m === 'GET') return ok(res, store.read('content', {}));
  if (p === '/api/admin/content' && m === 'PUT') {
    const b = await readBody(req), out = {};
    for (const [k, v] of Object.entries(b || {})) if (/^[\w.-]{1,60}$/.test(k) && String(v).trim() !== '') out[k] = cleanText(v);
    store.write('content', out); return ok(res, out);
  }

  // orders
  if (p === '/api/admin/orders' && m === 'GET') return ok(res, withInvoiceLinks('orders').slice().reverse());
  const om = p.match(/^\/api\/admin\/orders\/([\w-]+)(\/invoice|\/invoice\.pdf|\/invoice-mail)?$/);
  if (om && !om[2] && m === 'PUT') {
    const b = await readBody(req), orders = store.read('orders', []), o = orders.find((x) => x.id === om[1]);
    if (!o) return fail(res, 404, 'Comanda nu există.');
    if (['noua', 'confirmata', 'expediata', 'livrata', 'anulata'].includes(b.status)) {
      if (b.status === 'anulata' && o.status !== 'anulata' && !o.stockRestored) {
        moveStock(o, 1);
        o.stockRestored = true;
      }
      if (b.status === 'expediata' && o.status !== 'expediata') { o.shippedAt = o.shippedAt || new Date().toISOString(); if (b.awb !== undefined) o.awb = str(b.awb, 60); mailShipped(o); }
      o.status = b.status;
    }
    // "plătită" set by hand (e.g. the money came by bank transfer)
    let paidNow = false;
    if (b.paid === true && !o.paid && o.payment === 'card' && o.status !== 'anulata') { o.paid = true; o.paidAt = new Date().toISOString(); o.pay = { ...(o.pay || {}), status: 'platita', manual: true, at: o.paidAt }; paidNow = true; }
    if (b.awb !== undefined) o.awb = str(b.awb, 60);
    if (b.adminNote !== undefined) o.adminNote = str(b.adminNote, 1000);
    store.write('orders', orders);
    if (paidNow) await confirmOrder(o);
    return ok(res, o);
  }
  if (om && om[2] === '/invoice' && m === 'POST') {
    const orders = store.read('orders', []), o = orders.find((x) => x.id === om[1]);
    if (!o) return fail(res, 404, 'Comanda nu există.');
    if (o.invoice) return fail(res, 400, 'Comanda are deja factură.');
    try { await issueInvoice(o); mailInvoice(o); store.write('orders', orders); return ok(res, o); }
    catch (e) { o.invoiceError = e.message; store.write('orders', orders); return fail(res, 400, e.message); }
  }
  // the invoice sent (again) to the customer's e-mail, from the panel
  if (om && om[2] === '/invoice-mail' && m === 'POST') {
    const orders = store.read('orders', []), o = orders.find((x) => x.id === om[1]);
    if (!o || !o.invoice) return fail(res, 404, 'Comanda nu are factură.');
    if (!mailer.isEmail(o.customer.email)) return fail(res, 400, 'Clientul nu a lăsat o adresă de e-mail.');
    const s = store.settings(), pass = store.secrets().mailPass, msg = mailer.templates.invoiceCustomer(o, siteOrigin(req));
    if (!s.mail.enabled || !mailer.configured(s.mail, pass)) return fail(res, 400, 'E-mailurile nu sunt pornite (Setări → E-mail).');
    if (!msg) return fail(res, 400, 'Factura nu are încă adresa pentru client. Reîncarcă lista de comenzi și încearcă din nou.');
    try { await mailer.send(s.mail, pass, msg); } catch (e) { return fail(res, 400, 'E-mailul nu a plecat: ' + e.message); }
    o.invoiceMailAt = new Date().toISOString(); store.write('orders', orders);
    return ok(res, o);
  }
  if (om && om[2] === '/invoice.pdf' && m === 'GET') {
    const o = store.read('orders', []).find((x) => x.id === om[1]);
    if (!o || !o.invoice) return fail(res, 404, 'Comanda nu are factură.');
    try {
      const pdf = await sb.invoicePdf(store.settings().smartbill, store.secrets().smartbillToken, o.invoice.series, o.invoice.number);
      return send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="factura-${o.invoice.series}${o.invoice.number}.pdf"` });
    } catch (e) { return fail(res, 400, e.message); }
  }

  // client files (consultations)
  if (p === '/api/admin/consults' && m === 'GET') return ok(res, store.read('consultations', []).slice().reverse());
  // the salon adds a client file itself (answers and photos are optional, the name is not)
  if (p === '/api/admin/consults' && m === 'POST') {
    let b; try { b = await readBody(req, 20e6); } catch (e) { return fail(res, 400, 'Pozele sunt prea mari.'); }
    const f = consultFields(b), bad = consultCheck(f);
    if (bad) return fail(res, 400, bad);
    const id = crypto.randomUUID(); let files;
    try { files = consultPhotos(id, b.photos, {}, false); } catch (e) { return fail(res, 400, e.message); }
    const list = store.read('consultations', []);
    const rec = { id, number: list.reduce((n, x) => Math.max(n, x.number || 0), 0) + 1, createdAt: new Date().toISOString(), source: 'salon',
      status: CONSULT_STATUS.includes(b.status) ? b.status : 'contactata', ...f, photos: files, evaluation: evaluate(f),
      adminNote: str(b.adminNote, 3000), appointment: str(b.appointment, 60) };
    list.push(rec); store.write('consultations', list);
    return ok(res, rec);
  }
  const cm = p.match(/^\/api\/admin\/consults\/([\w-]+)$/);
  if (cm && m === 'PUT') {
    let b; try { b = await readBody(req, 20e6); } catch (e) { return fail(res, 400, 'Pozele sunt prea mari.'); }
    const list = store.read('consultations', []), c = list.find((x) => x.id === cm[1]);
    if (!c) return fail(res, 404, 'Fișa nu există.');
    // any answer can be corrected from the panel, including the ones the client filled in herself
    if (CONSULT_KEYS.some((k) => b[k] !== undefined)) {
      const f = consultFields(b, c), bad = consultCheck(f);
      if (bad) return fail(res, 400, bad);
      Object.assign(c, f); c.evaluation = evaluate(c); c.editedAt = new Date().toISOString();
    }
    if (b.photos && typeof b.photos === 'object') {
      try { c.photos = consultPhotos(c.id, b.photos, c.photos, false); } catch (e) { return fail(res, 400, e.message); }
      c.editedAt = new Date().toISOString();
    }
    if (CONSULT_STATUS.includes(b.status)) c.status = b.status;
    if (b.adminNote !== undefined) c.adminNote = str(b.adminNote, 3000);
    if (b.appointment !== undefined) c.appointment = str(b.appointment, 60);
    // confirmation / reminder sent to the client on WhatsApp from the panel
    if (b.confirmed === true) { c.confirmedAt = new Date().toISOString(); if (c.status === 'noua' || c.status === 'contactata') c.status = 'programata'; }
    if (b.confirmed === false) delete c.confirmedAt;
    if (b.reminded === true) c.remindedAt = new Date().toISOString();
    store.write('consultations', list); return ok(res, c);
  }
  if (cm && m === 'DELETE') {
    const list = store.read('consultations', []), c = list.find((x) => x.id === cm[1]);
    if (c) for (const f of Object.values(c.photos || {})) { try { fs.unlinkSync(path.join(PRIVATE, f)); } catch (e) {} }
    store.write('consultations', list.filter((x) => x.id !== cm[1])); return ok(res, { ok: true });
  }
  const ph = p.match(/^\/api\/admin\/consult-photo\/([\w-]+\.(jpg|png|webp))$/);
  if (ph && m === 'GET') {
    const full = path.join(PRIVATE, ph[1]);
    if (!fs.existsSync(full)) return fail(res, 404, 'Poza nu există.');
    return send(res, 200, fs.readFileSync(full), { 'Content-Type': TYPES['.' + ph[2]], 'Cache-Control': 'private, max-age=3600' });
  }

  // parcels to prepare (courier)
  if (p === '/api/admin/parcels' && m === 'GET') {
    const s = store.settings(), orders = store.read('orders', []);
    const [ch, cm] = String(s.courier.cutoff || '14:00').split(':').map(Number);
    const nextWork = (d) => { const x = new Date(d); do { x.setDate(x.getDate() + 1); } while (x.getDay() === 0); return x; };
    const shipDay = (o) => {
      const d = new Date(o.createdAt), cut = new Date(d); cut.setHours(ch || 14, cm || 0, 0, 0);
      const day = d <= cut && d.getDay() !== 0 ? d : nextWork(d);
      return day.toISOString().slice(0, 10);
    };
    const open = orders.filter((o) => (o.status === 'noua' || o.status === 'confirmata') && !awaitingPay(o)).map((o) => ({ ...o, shipDay: shipDay(o) }));
    const today = new Date().toISOString().slice(0, 10);
    const shippedToday = orders.filter((o) => o.status === 'expediata' && (o.shippedAt || '').slice(0, 10) === today);
    return ok(res, { open, shippedToday, provider: s.courier.provider, configured: !!(store.secrets().courier || {}).user || s.courier.provider === 'manual',
      pickupPoints: await courierPickups(), pickupPoint: String(s.courier.pickupPoint || '') });
  }
  const aw = p.match(/^\/api\/admin\/orders\/([\w-]+)\/(awb|label\.pdf|shipped|track)$/);
  if (aw) {
    const orders = store.read('orders', []), o = orders.find((x) => x.id === aw[1]);
    if (!o) return fail(res, 404, 'Comanda nu există.');
    const s = store.settings(), sec = store.secrets().courier || {};
    try {
      if (aw[2] === 'awb' && m === 'POST') {
        if (o.awb) return fail(res, 400, 'Comanda are deja AWB: ' + o.awb);
        // the parcel leaves from the pickup point of the settings, unless another one is chosen for it in the panel
        const b = await readBody(req, 2000).catch(() => ({})), cfg = { ...s.courier }, want = str(b.pickupPoint, 40);
        const points = await courierPickups(), from = points.find((x) => x.id === String(want || cfg.pickupPoint));
        if (want && points.length && !from) return fail(res, 400, 'Punctul de ridicare ales nu mai este în contul de curier. Reîncarcă pagina.');
        if (want) cfg.pickupPoint = want;
        // The courier knows each order by its number and refuses a second AWB for it: that is what stops a double AWB when an
        // earlier try did reach the courier but its answer got lost. After the old AWB was cancelled, "fresh" asks for a new one.
        if (b.fresh) { o.awbTry = (o.awbTry || 1) + 1; store.write('orders', orders); }
        let r;
        try { r = await courier.get(s.courier.provider).createAwb(cfg, sec, { ...o, awbRef: o.awbTry ? o.number + '-' + o.awbTry : '' }); }
        catch (e) {
          if (!/client_?internal_?reference/i.test(e.message)) throw e;
          return send(res, 409, { awbExists: true, error: 'La Sameday există deja un AWB pentru comanda #' + o.number + ' (o încercare de mai devreme a ajuns la ei). Caută-l în eAWB: dacă e bun, scrie-l la colet; dacă l-ai anulat, generează altul.' });
        }
        o.awb = r.awb; o.awbCourier = s.courier.provider; o.awbAt = new Date().toISOString(); o.awbCost = r.cost || null;
        o.awbPickup = String(cfg.pickupPoint || ''); o.awbPickupName = from ? from.name : '';
        if (o.status === 'noua') o.status = 'confirmata';
        store.write('orders', orders); return ok(res, o);
      }
      if (aw[2] === 'label.pdf' && m === 'GET') {
        if (!o.awb) return fail(res, 400, 'Comanda nu are AWB.');
        const pdf = await courier.get(o.awbCourier || s.courier.provider).label(s.courier, sec, o.awb);
        return send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="AWB-${o.awb}.pdf"` });
      }
      if (aw[2] === 'track' && m === 'GET') {
        if (!o.awb) return fail(res, 400, 'Comanda nu are AWB.');
        return ok(res, { status: await courier.get(o.awbCourier || s.courier.provider).track(s.courier, sec, o.awb) });
      }
      if (aw[2] === 'shipped' && m === 'POST') {
        o.status = 'expediata'; o.shippedAt = new Date().toISOString();
        mailShipped(o);
        store.write('orders', orders); return ok(res, o);
      }
    } catch (e) { return fail(res, 400, e.message); }
    return fail(res, 405, 'Metodă nepermisă.');
  }
  if (p === '/api/admin/courier/test' && m === 'POST') {
    try { const s = store.settings(); return ok(res, { message: await courier.get(s.courier.provider).test(s.courier, store.secrets().courier || {}) }); }
    catch (e) { return fail(res, 400, e.message); }
  }
  if (p === '/api/admin/courier/options' && m === 'GET') {
    try {
      const s = store.settings(), c = courier.get(s.courier.provider);
      if (!c.options) return ok(res, { pickupPoints: [], services: [] });
      const o = await c.options(s.courier, store.secrets().courier || {});
      s.courier.pickupPoints = pickupList(o); store.write('settings', s);
      return ok(res, o);
    } catch (e) { return fail(res, 400, e.message); }
  }

  // withdrawal requests
  if (p === '/api/admin/withdrawals' && m === 'GET') return ok(res, store.read('withdrawals', []).slice().sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200));
  const wd = p.match(/^\/api\/admin\/withdrawals\/([\w-]+)$/);
  if (wd && m === 'PUT') {
    const b = await readBody(req), list = store.read('withdrawals', []), w = list.find((x) => x.id === wd[1]);
    if (!w) return fail(res, 404, 'Cererea nu există.');
    if (['noua', 'rezolvata'].includes(b.status)) w.status = b.status;
    store.write('withdrawals', list); return ok(res, w);
  }

  // virtual assistant: conversations, questions without an answer, call-back requests
  if (p === '/api/admin/chats' && m === 'GET') {
    const list = store.read('chats', []), now = Date.now(), last = (c) => c.lastAt || c.startedAt;
    const topics = {}, unanswered = [];
    for (const c of list) {
      if (now - Date.parse(last(c)) > 30 * 864e5) continue;
      for (const msg of c.messages) {
        if (msg.topic === 'apel') continue;
        if (msg.topic) topics[msg.topic] = (topics[msg.topic] || 0) + 1;
        else unanswered.push({ at: msg.at, text: msg.text });
      }
    }
    return ok(res, {
      stats: chatStats(list), topics, callback: !!store.settings().chat.callback,
      unanswered: unanswered.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 60),
      calls: list.filter((c) => c.contact).map((c) => ({ id: c.id, ...c.contact })).sort((a, b) => (a.status === 'nou' ? 0 : 1) - (b.status === 'nou' ? 0 : 1) || b.at.localeCompare(a.at)).slice(0, 100),
      chats: list.slice().sort((a, b) => last(b).localeCompare(last(a))).slice(0, 200)
    });
  }
  const ch = p.match(/^\/api\/admin\/chats\/([a-z0-9]{16,40})$/);
  if (ch && m === 'PUT') {
    const b = await readBody(req), list = store.read('chats', []), c = list.find((x) => x.id === ch[1]);
    if (!c) return fail(res, 404, 'Conversația nu există.');
    if (c.contact && ['nou', 'sunat', 'rezolvat'].includes(b.status)) c.contact.status = b.status;
    store.write('chats', list); return ok(res, c);
  }
  if (ch && m === 'DELETE') {
    store.write('chats', store.read('chats', []).filter((x) => x.id !== ch[1])); return ok(res, { ok: true });
  }

  // settings + SmartBill
  const settingsOut = (s) => {
    const sec = store.secrets();
    return { ...s, smartbillTokenSet: !!sec.smartbillToken, courierUserSet: !!(sec.courier || {}).user, payKeySet: ep.validKey(sec.payKey), payReady: payReady(s),
      mailPassSet: !!sec.mailPass, mailReady: mailer.configured(s.mail, sec.mailPass), siteUrl: siteOrigin(req) };
  };
  // AI hair simulator (admin)
  // which key is saved, shortened (start…end and length), so Florin can check it is the whole key from AI Studio
  const simKeyInfo = () => { const k = store.secrets().geminiKey || ''; return { keySet: !!k, keyHint: k ? k.slice(0, 4) + '…' + k.slice(-4) : '', keyLen: k.length, keyLooksOk: /^AIza[\w-]{35}$/.test(k) || /^AQ\.[\w.-]{30,}$/.test(k) }; };
  if (p === '/api/admin/simulator' && m === 'GET') {
    const sim = simSettings(), log = store.read('simulator-log', []);
    const today = new Date().toISOString().slice(0, 10);
    const made = log.filter((x) => x.ok > 0), last = log[log.length - 1];
    return ok(res, { ...sim, ...simKeyInfo(), modelInUse: sim.model || (simAuto.want === (sim.quality === 'pro' ? 'pro' : 'auto') ? simAuto.model : ''), today: made.filter((x) => x.at.slice(0, 10) === today).length, total: made.length,
      lastError: last && last.err && !last.ok ? { at: last.at, text: last.err, code: last.code || 'api' } : null });
  }
  if (p === '/api/admin/simulator' && m === 'PUT') {
    const b = await readBody(req), sim = simSettings();
    sim.enabled = !!b.enabled;
    sim.onSite = !!b.onSite;
    sim.model = str(b.model, 80);
    if (b.quality !== undefined) sim.quality = b.quality === 'pro' ? 'pro' : 'auto';
    if (b.retouch !== undefined) sim.retouch = !!b.retouch;
    if (b.accessCode !== undefined) sim.accessCode = str(b.accessCode, 30).toUpperCase().replace(/\s/g, '') || sim.accessCode;
    sim.dailyLimit = Math.max(1, Math.min(1000, Math.round(num(b.dailyLimit) || 30)));
    if (b.perClient !== undefined) sim.perClient = Math.max(1, Math.min(100, Math.round(num(b.perClient) || 2)));
    if (b.autoColors !== undefined) sim.autoColors = !!b.autoColors;
    if (b.rules && typeof b.rules === 'object') sim.rules = { negru: str(b.rules.negru, 400), brunet: str(b.rules.brunet, 400), blond: str(b.rules.blond, 400), rosu: str(b.rules.rosu, 400) };
    if (Array.isArray(b.colors)) {
      sim.colors = b.colors.slice(0, 3).map((c, i) => ({ id: 'c' + (i + 1), name: str(c.name, 60), description: str(c.description, 400) })).filter((c) => c.name);
    }
    store.write('simulator', sim);
    if (typeof b.geminiKey === 'string' && gemini.cleanKey(b.geminiKey)) { const sec = store.secrets(); sec.geminiKey = gemini.cleanKey(b.geminiKey).slice(0, 200); store.saveSecrets(sec); }
    return ok(res, { ...sim, ...simKeyInfo() });
  }
  // simulations kept for the salon: the client's photo and the variants, newest first
  if (p === '/api/admin/simulator/runs' && m === 'GET') {
    simPrune();
    return ok(res, { days: SIM_KEEP_DAYS, runs: store.read('simulator-runs', []).slice().reverse() });
  }
  const sr = p.match(/^\/api\/admin\/simulator\/runs\/([\w-]+)(?:\/((?:poza|v[1-4])\.(?:jpg|png|webp)))?$/);
  if (sr && sr[2] && m === 'GET') {
    const full = path.join(SIM_DIR, sr[1], sr[2]);
    if (!fs.existsSync(full)) return fail(res, 404, 'Poza nu există.');
    return send(res, 200, fs.readFileSync(full), { 'Content-Type': TYPES['.' + sr[2].split('.').pop()], 'Cache-Control': 'private, max-age=86400' });
  }
  if (sr && !sr[2] && m === 'DELETE') {
    simDelDir(sr[1]);
    store.write('simulator-runs', store.read('simulator-runs', []).filter((r) => r.id !== sr[1]));
    return ok(res, { ok: true });
  }
  if (p === '/api/admin/simulator/test' && m === 'POST') {
    try { const sim = simSettings(), key = store.secrets().geminiKey; return ok(res, { model: await gemini.test(key, await simImageModel(sim, key)) }); }
    catch (e) { return fail(res, 400, e.message); }
  }

  if (p === '/api/admin/settings' && m === 'GET') return ok(res, settingsOut(store.settings()));
  if (p === '/api/admin/settings' && m === 'PUT') {
    const b = await readBody(req), s = store.settings(), x = b.smartbill || {};
    // each form saves only its own part
    if ('shopEnabled' in b) {
      s.shopEnabled = !!b.shopEnabled; s.codEnabled = b.codEnabled !== false;
      s.shippingCost = Math.max(0, num(b.shippingCost) || 0); s.freeShippingFrom = Math.max(0, num(b.freeShippingFrom) || 0);
      s.orderEmail = str(b.orderEmail, 120);
    }
    if (b.smartbill) Object.assign(s.smartbill, {
      email: str(x.email, 120), cif: str(x.cif, 20).toUpperCase().replace(/\s/g, ''), seriesName: str(x.seriesName, 20),
      warehouseName: str(x.warehouseName, 80), vatName: str(x.vatName, 40) || 'Normala', vatPercent: num(x.vatPercent) ?? 21,
      vatPayer: 'vatPayer' in x ? !!x.vatPayer : s.smartbill.vatPayer !== false,
      useStock: !!x.useStock, autoInvoice: !!x.autoInvoice, sendEmail: !!x.sendEmail,
      autoInvoiceHeld: x.autoInvoice ? null : (s.smartbill.autoInvoiceHeld || null),
      receipts: 'receipts' in x ? !!x.receipts : !!s.smartbill.receipts,
      receiptFile: 'receiptFile' in x ? (/^[\w .-]{1,40}$/.test(String(x.receiptFile || '').trim()) ? String(x.receiptFile).trim() : 'bon.txt') : (s.smartbill.receiptFile || 'bon.txt'),
      syncMinutes: Math.max(0, Math.min(1440, Math.round(num(x.syncMinutes) || 0)))
    });
    if (b.courier) {
      const c = b.courier, was = s.courier.provider + '|' + !!s.courier.demo;
      s.courier = { ...s.courier,
        provider: ['sameday', 'fan', 'cargus', 'manual'].includes(c.provider) ? c.provider : s.courier.provider,
        demo: !!c.demo, pickupPoint: str(c.pickupPoint, 40), service: str(c.service, 40), clientId: str(c.clientId, 40),
        kgPerItem: Math.max(0.1, Math.min(30, num(c.kgPerItem) || 0.6)), cutoff: /^\d{1,2}:\d{2}$/.test(c.cutoff || '') ? c.cutoff : s.courier.cutoff };
      if (was !== s.courier.provider + '|' + !!s.courier.demo) delete s.courier.pickupPoints;
    }
    if (b.courierSecrets && (b.courierSecrets.user || b.courierSecrets.pass || b.courierSecrets.key)) {
      delete s.courier.pickupPoints;
      const sec = store.secrets(), old = sec.courier || {};
      sec.courier = { user: str(b.courierSecrets.user, 120) || old.user, pass: b.courierSecrets.pass ? String(b.courierSecrets.pass).slice(0, 200) : old.pass, key: b.courierSecrets.key ? String(b.courierSecrets.key).slice(0, 200) : old.key };
      store.saveSecrets(sec);
    }
    if (b.chat) s.chat.callback = !!b.chat.callback;
    if (b.pay) {
      const y = b.pay;
      if (typeof b.payKey === 'string' && b.payKey.trim()) {
        const key = b.payKey.trim().replace(/\s+/g, '');
        if (!ep.validKey(key)) return fail(res, 400, 'Cheia EuPlătesc nu pare corectă: trebuie să conțină doar cifre și literele A–F (de obicei 32 de caractere).');
        const sec = store.secrets(); sec.payKey = key; store.saveSecrets(sec);
      }
      Object.assign(s.pay, { enabled: !!y.enabled, mid: str(y.mid, 60).replace(/\s+/g, ''), wallets: !!y.wallets,
        unpaidHours: Math.max(1, Math.min(72, Math.round(num(y.unpaidHours) || 3))) });
    }
    if (b.mail) {
      const y = b.mail, from = str(y.from, 120), port = Math.round(num(y.port) || 465);
      if (from && !mailer.isEmail(from)) return fail(res, 400, 'Adresa expeditorului nu pare corectă.');
      if (![465, 587, 2525].includes(port)) return fail(res, 400, 'Portul trebuie să fie 465 sau 587.');
      Object.assign(s.mail, { enabled: !!y.enabled, host: str(y.host, 120).replace(/^\w+:\/\//, '').replace(/[^a-z0-9.-]/gi, ''), port, user: str(y.user, 120), from,
        fromName: str(y.fromName, 80) || 'Florin Roșca Luxury Hair', customerConfirm: !!y.customerConfirm, customerShipped: !!y.customerShipped, salonNotify: !!y.salonNotify });
      if (typeof b.mailPass === 'string' && b.mailPass) { const sec = store.secrets(); sec.mailPass = b.mailPass.slice(0, 200); store.saveSecrets(sec); }
      if ('orderEmail' in y) { const to = str(y.orderEmail, 120); if (to && !mailer.isEmail(to)) return fail(res, 400, 'Adresa pentru comenzi nu pare corectă.'); s.orderEmail = to; }
    }
    store.write('settings', s);
    if (typeof b.smartbillToken === 'string' && b.smartbillToken.trim()) {
      const sec = store.secrets(); sec.smartbillToken = b.smartbillToken.trim().slice(0, 200); store.saveSecrets(sec);
    }
    return ok(res, settingsOut(s));
  }
  // a 1 leu payment on the EuPlatesc page, to check the Merchant ID and the key
  if (p === '/api/admin/pay/test' && m === 'POST') {
    try {
      const base = siteOrigin(req);
      return ok(res, ep.request(store.settings().pay, store.secrets().payKey, {
        amount: 1, invoiceId: 'T' + Date.now(), description: 'Plata de test Florin Rosca', customer: { name: 'Test Panou' },
        urls: base ? { silent: base + '/api/pay/euplatesc/ipn', back: base + '/api/pay/euplatesc/return', site: base + '/admin/#plati' } : null
      }));
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p === '/api/admin/mail/test' && m === 'POST') {
    const s = store.settings(), to = str((await readBody(req)).to, 120) || salonTo(s);
    try {
      await mailer.send(s.mail, store.secrets().mailPass, mailer.templates.test(to));
      const x = store.settings(); x.mail.lastOk = new Date().toISOString(); x.mail.lastError = null; store.write('settings', x);
      return ok(res, { to });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p === '/api/admin/smartbill/test' && m === 'POST') {
    try { return ok(res, { series: await sb.test(store.settings().smartbill, store.secrets().smartbillToken) }); }
    catch (e) { return fail(res, 400, e.message); }
  }
  if (p === '/api/admin/smartbill/sync' && m === 'POST') {
    try { return ok(res, await syncStock()); } catch (e) { return fail(res, 400, e.message); }
  }

  return fail(res, 404, 'Nu există.');
}

/* ---------- static files ---------- */
// addresses of the old WordPress / WooCommerce site → the new pages (old links and Google results keep working)
const OLD_PAGES = {
  '/magazin': '/magazin.html', '/cos': '/magazin.html', '/finalizare': '/magazin.html', '/contul-meu': '/magazin.html', '/shop': '/magazin.html', '/cart': '/magazin.html', '/checkout': '/magazin.html',
  '/contact': '/#contact', '/despre-florin': '/#despre', '/consultatie': '/consultatie.html',
  '/termeni-si-conditii': '/termeni.html', '/politica-de-confidentialitate': '/confidentialitate.html', '/livrare-si-retur': '/livrare-retur.html',
  '/modalitati-de-plata': '/modalitati-de-plata.html', '/informatii-despre-retragere': '/informatii-retragere.html', '/formular-de-retragere': '/retragere.html'
};
const SITE_PAGES = ['/', '/magazin.html', '/consultatie.html', '/termeni.html', '/confidentialitate.html', '/livrare-retur.html', '/modalitati-de-plata.html', '/informatii-retragere.html', '/retragere.html'];
function oldAddress(pathname) {
  const p = pathname.replace(/\/+$/, '').toLowerCase();
  if (OLD_PAGES[p]) return OLD_PAGES[p];
  const prod = /^\/produs\/([a-z0-9-]+)$/.exec(p);
  if (prod) return '/magazin.html#produs-' + prod[1];
  if (/^\/(categorie-produs|eticheta-produs|product-category|product)\//.test(p)) return '/magazin.html';
  return null;
}
const NOT_FOUND = '<!doctype html><html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Pagina nu a fost găsită · Florin Roșca Luxury Hair</title><link rel="icon" href="/assets/img/favicon.png"><link rel="stylesheet" href="/css/style.css"></head>' +
  '<body class="page-shop page-legal"><main class="legal notfound"><p class="eyebrow">Florin Roșca Luxury Hair</p><h1>Pagina nu a fost găsită</h1><p>Adresa s-a schimbat odată cu noul site. Găsești totul de aici:</p>' +
  '<p><a class="btn btn--gold" href="/"><span>Pagina principală</span></a><a class="btn btn--ghost" href="/magazin.html"><span>Magazin</span></a></p></main></body></html>';
const notFound = (res, rel) => (/\.[a-z0-9]{2,5}$/i.test(rel) && !/\.html?$/i.test(rel)
  ? send(res, 404, 'Nu există.', { 'Content-Type': 'text/plain; charset=utf-8' })
  : send(res, 404, NOT_FOUND, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }));

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/admin') { res.writeHead(301, { Location: '/admin/' }); return res.end(); }
  // once the site has its own domain (PUBLIC_URL), the technical address sends visitors there
  const home = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
  if (home && /\.onrender\.com$/i.test(String(req.headers.host || '').split(':')[0]) && !home.includes(String(req.headers.host))) {
    res.writeHead(301, { Location: home + url.pathname + url.search }); return res.end();
  }
  if (rel === '/robots.txt') return send(res, 200, 'User-agent: *\nDisallow: /admin/\nDisallow: /api/\nDisallow: /factura/\n\nSitemap: ' + siteOrigin(req) + '/sitemap.xml\n', { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
  if (rel === '/sitemap.xml') {
    const o = siteOrigin(req);
    return send(res, 200, '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + SITE_PAGES.map((x) => '  <url><loc>' + o + x + '</loc></url>').join('\n') + '\n</urlset>\n',
      { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
  }
  const moved = oldAddress(rel);
  if (moved) { res.writeHead(301, { Location: moved, 'Cache-Control': 'public, max-age=3600' }); return res.end(); }
  if (rel.endsWith('/')) rel += 'index.html';
  if (BLOCKED.test(rel)) return notFound(res, rel);
  const base = rel.startsWith('/uploads/') ? store.DATA_DIR : ROOT;
  const full = path.normalize(path.join(base, rel));
  if (!full.startsWith(base + path.sep)) return send(res, 400, 'Cerere invalidă', { 'Content-Type': 'text/plain' });
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) return notFound(res, rel);
    const type = TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream';
    const headers = {
      'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Cache-Control': /\.(html)$/.test(full) || rel.startsWith('/admin/') ? 'no-cache' : 'public, max-age=86400'
    };
    if (rel.startsWith('/admin/')) { headers['X-Frame-Options'] = 'DENY'; headers['X-Robots-Tag'] = 'noindex'; }
    // video/audio need byte ranges for seeking on iOS
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (range && /^(video|audio)\//.test(type)) {
      const start = range[1] ? +range[1] : 0, end = range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
      res.writeHead(206, { ...headers, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      return fs.createReadStream(full, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(full).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Metodă nepermisă.');
    if (url.pathname.startsWith('/factura/')) return await publicInvoice(req, res, url);
    serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) fail(res, e.message === 'too_large' ? 413 : 500, e.message === 'bad_json' ? 'Date invalide.' : 'Eroare internă.');
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Florin Roșca: http://localhost:${PORT}  ·  admin: http://localhost:${PORT}/admin/`));
}
module.exports = { server };
