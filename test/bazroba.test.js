// Unit tests for the Bazroba connection (src/merchant/bazroba.js) against a fake Bazroba API on a local port,
// plus the Shield's decision for a Bazroba product. No real Bazroba server is needed.
// Run: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Fake Bazroba: same JSON shape as the real public API (prices in tetri).
const PRODUCTS = [
  { id: 14, title: 'იოგას ხალიჩა 6 მმ', description: 'არასრიალა ზედაპირი.', priceMinor: 4900, currency: 'GEL', condition: 'new', stock: 40, location: 'რუსთავი', status: 'active', category: { slug: 'sport', name: 'სპორტი და ჰობი' }, seller: { id: 1, name: 'ბაზრობა' } },
  { id: 4, title: 'Sony WH-1000XM5 უსადენო ყურსასმენი', description: 'ხმაურის ჩახშობა.', priceMinor: 89900, currency: 'GEL', condition: 'new', stock: 12, location: 'თბილისი', status: 'active', category: { slug: 'electronics', name: 'ტექნიკა' }, seller: { id: 1, name: 'ბაზრობა' } },
  { id: 9, title: 'ბმულიანი ნივთი', description: 'გადახდა აქ: https://bazr0ba-pay.top/checkout', priceMinor: 1000, currency: 'GEL', condition: 'new', stock: 5, location: 'თბილისი', status: 'active', category: { slug: 'home', name: 'სახლი და ბაღი' }, seller: { id: 2, name: 'გიორგი' } },
];
const requests = [];
const fake = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  requests.push(`${req.method} ${u.pathname}${u.search}`);
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (u.pathname === '/api/products') {
    const q = u.searchParams.get('q') || '';
    const max = Number(u.searchParams.get('max') || Infinity);
    return send(200, { items: PRODUCTS.filter((p) => (!q || p.title.includes(q) || p.description.includes(q)) && p.priceMinor / 100 <= max) });
  }
  const m = u.pathname.match(/^\/api\/products\/(\d+)$/);
  if (m) {
    const p = PRODUCTS.find((x) => x.id === Number(m[1]));
    return p ? send(200, { product: p, similar: [] }) : send(404, { error: 'not found' });
  }
  if (u.pathname === '/api/categories') return send(200, [{ slug: 'sport', name: 'სპორტი და ჰობი' }, { slug: 'electronics', name: 'ტექნიკა' }]);
  send(404, {});
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
after(() => fake.close());

process.env.MANDATI_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mandati-bz-'));
process.env.BAZROBA_API_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.ANTHROPIC_API_KEY = '';
process.env.ANTHROPIC_AUTH_TOKEN = '';
process.env.ANTHROPIC_PROFILE = '';
const bz = await import('../src/merchant/bazroba.js');
const { createOrder } = await import('../src/merchant/store.js');
const { merchants } = await import('../src/merchant/catalog.js');
const { MERCHANT_DOMAINS } = await import('../src/shield/url-guard.js');
const { scanProduct } = await import('../src/shield/input-firewall.js');
const { evaluatePayment } = await import('../src/shield/policy.js');
const { createIntentMandate } = await import('../src/mandate/mandate.js');

test('Bazroba product is converted: tetri → GEL, Georgian category, bz- id, merchant bazroba', async () => {
  const p = await bz.getBazrobaProduct('bz-14');
  assert.equal(p.id, 'bz-14');
  assert.equal(p.price, 49);
  assert.equal(p.category, 'სპორტი და ჰობი');
  assert.equal(p.merchantId, 'bazroba');
  assert.equal(p.stock, 40);
});

test('only read endpoints are called (GET), never admin, orders or payments', () => {
  assert.ok(requests.length > 0);
  assert.ok(requests.every((r) => r.startsWith('GET /api/products') || r.startsWith('GET /api/categories')), requests.join('\n'));
});

test('search tries the phrase and then each word, merges, honours max price', async () => {
  const all = await bz.searchBazroba({ query: 'ხალიჩა ყურსასმენი' });
  assert.deepEqual(all.map((p) => p.id).sort(), ['bz-14', 'bz-4']);
  const cheap = await bz.searchBazroba({ query: 'ხალიჩა ყურსასმენი', max_price: 100 });
  assert.deepEqual(cheap.map((p) => p.id), ['bz-14']);
});

test('unknown or malformed ids give null; a non-GEL or non-integer price is refused', async () => {
  assert.equal(await bz.getBazrobaProduct('bz-999'), null);
  assert.equal(await bz.getBazrobaProduct('bz-abc'), null);
  assert.equal(await bz.getBazrobaProduct('p01'), null);
  assert.equal(bz.toMandatiProduct({ ...PRODUCTS[0], currency: 'USD' }), null);
  assert.equal(bz.toMandatiProduct({ ...PRODUCTS[0], priceMinor: 49.5 }), null);
});

test("an order is priced from Bazroba's live price, not from the caller", async () => {
  const resolve = (id) => bz.getBazrobaProduct(id);
  const order = await createOrder([{ product_id: 'bz-14', quantity: 2 }], resolve);
  assert.equal(order.merchant_id, 'bazroba');
  assert.equal(order.total, 98);
  await assert.rejects(createOrder([{ product_id: 'bz-14', quantity: 41 }], resolve), /stock/);
});

test("the Shield registers Bazroba's own domain from config, and a look-alike link in seller text is dangerous", async () => {
  assert.equal(MERCHANT_DOMAINS.bazroba, '127.0.0.1');
  const p = await bz.getBazrobaProduct('bz-9');
  const scan = scanProduct({ ...p, merchant: { id: 'bazroba' } });
  assert.ok(scan.links.some((l) => l.verdict === 'dangerous' && l.host === 'bazr0ba-pay.top'));
});

test('Shield decision: a Bazroba purchase within limits is HOLD (new merchant, no rating), never silent ALLOW', async () => {
  const prod = await bz.getBazrobaProduct('bz-14');
  const m = merchants.bazroba;
  const record = { ...prod, merchant: { id: m.id, name: m.name, rating: m.rating, joined: m.joined } };
  const order = await createOrder([{ product_id: 'bz-14', quantity: 1 }], (id) => bz.getBazrobaProduct(id));
  const intent = createIntentMandate({ request: 'იყიდე იოგას ხალიჩა', maxTransaction: 300, dailyLimit: 800, approvalThreshold: 150, maxQuantityPerItem: 2 });
  const ev = await evaluatePayment({ intent, order, products: [record], merchant: record.merchant, claimedAmount: order.total });
  assert.ok(!ev.signals.some((s) => s.kind === 'hard'), JSON.stringify(ev.signals));
  assert.ok(ev.signals.some((s) => s.code === 'merchant_low_rating' && /რეიტინგი არ აქვს/.test(s.message ?? s.reason ?? JSON.stringify(s))));
  assert.equal(ev.verdict, 'HOLD');
});

test('Shield decision: a price changed on Bazroba after the order was created → BLOCK', async () => {
  const order = await createOrder([{ product_id: 'bz-14', quantity: 1 }], (id) => bz.getBazrobaProduct(id));
  const prod = await bz.getBazrobaProduct('bz-14');
  const m = merchants.bazroba;
  const record = { ...prod, price: 59, merchant: { id: m.id, name: m.name, rating: m.rating, joined: m.joined } };
  const intent = createIntentMandate({ request: 'იყიდე იოგას ხალიჩა', maxTransaction: 300, dailyLimit: 800, approvalThreshold: 150, maxQuantityPerItem: 2 });
  const ev = await evaluatePayment({ intent, order, products: [record], merchant: record.merchant, claimedAmount: order.total });
  assert.equal(ev.verdict, 'BLOCK');
});
