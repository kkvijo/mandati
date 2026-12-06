// Bazroba: a REAL test marketplace (separate project, Node + Express + SQLite) connected as a fourth merchant.
// Products and prices are read live from Bazroba's public, read-only API:
//   GET /api/products?q&max&pageSize   search
//   GET /api/products/:id              one product
//   GET /api/categories                categories
// Only these read endpoints are used. No admin token, no Bazroba order, no Bazroba payment:
// the order is created in Mandati's own merchant store (MOCK) at Bazroba's live price, and payment goes
// through Mandati's sandbox rails. Enabled only when BAZROBA_API_URL is set (for example http://localhost:4610).

import 'dotenv/config';

export const BAZROBA_ID = 'bazroba';
const PREFIX = 'bz-';
const TIMEOUT_MS = 4000;

const baseUrl = () => String(process.env.BAZROBA_API_URL || '').trim().replace(/\/+$/, '');
export const bazrobaEnabled = () => Boolean(baseUrl());
export const isBazrobaId = (id) => String(id ?? '').startsWith(PREFIX);

/** Host of the Bazroba site, for the Shield's own merchant domain registry (link checking). */
export function bazrobaDomain() {
  try { return new URL(baseUrl()).hostname || null; } catch { return null; }
}

async function getJson(pathAndQuery) {
  const res = await fetch(`${baseUrl()}${pathAndQuery}`, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Bazroba API ${res.status}`);
  return res.json();
}

/** Bazroba product → Mandati product shape. Prices: Bazroba keeps integer tetri, Mandati uses GEL. */
export function toMandatiProduct(bp) {
  if (!bp || !Number.isInteger(bp.priceMinor) || bp.currency !== 'GEL') return null;
  return {
    id: `${PREFIX}${bp.id}`,
    title: bp.title,
    category: bp.category?.name ?? bp.category?.slug ?? 'სხვა',
    price: bp.priceMinor / 100,
    currency: 'GEL',
    merchantId: BAZROBA_ID,
    stock: Number(bp.stock ?? 0),
    deliveryDays: null, // Bazroba does not publish delivery times
    // Untrusted, seller-authored text (Bazroba is a marketplace: any seller writes these):
    description: [bp.description, bp.seller?.name ? `გამყიდველი: ${bp.seller.name}` : '', bp.location ? `მდებარეობა: ${bp.location}` : '']
      .filter(Boolean).join('\n'),
    reviews: [],
    source: { name: 'Bazroba', product_id: bp.id, condition: bp.condition },
  };
}

/**
 * Search Bazroba. Bazroba matches the whole query as one phrase, so a multi-word query is also tried word by word
 * (at most 4 words) and the results are merged.
 */
export async function searchBazroba({ query = '', category, max_price } = {}) {
  if (!bazrobaEnabled()) return [];
  const terms = String(query).trim().split(/\s+/).filter(Boolean);
  const queries = [...new Set([terms.join(' '), ...(terms.length > 1 ? terms.slice(0, 4) : [])])];
  const seen = new Map();
  for (const q of queries) {
    const params = new URLSearchParams({ pageSize: '15' });
    if (q) params.set('q', q);
    if (max_price !== undefined) params.set('max', String(max_price));
    const data = await getJson(`/api/products?${params}`);
    for (const bp of data?.items ?? []) {
      const p = toMandatiProduct(bp);
      if (p && !seen.has(p.id)) seen.set(p.id, p);
    }
  }
  return [...seen.values()].filter((p) => !category || p.category === category);
}

/** One product, read live from Bazroba. null if it does not exist or is not active. Throws if Bazroba is unreachable. */
export async function getBazrobaProduct(id) {
  if (!bazrobaEnabled() || !isBazrobaId(id)) return null;
  const n = Number(String(id).slice(PREFIX.length));
  if (!Number.isInteger(n) || n < 1) return null;
  const data = await getJson(`/api/products/${n}`);
  return toMandatiProduct(data?.product);
}

export async function bazrobaCategories() {
  if (!bazrobaEnabled()) return [];
  const list = await getJson('/api/categories');
  return (list ?? []).map((c) => c.name).filter(Boolean);
}
