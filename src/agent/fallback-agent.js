// RULE-BASED FALLBACK AGENT (labelled in the UI and in every reply).
// Used only when no Claude credentials are configured, so the platform can still be demonstrated.
// It is a generic keyword planner (parse request → search → compare → order → request_payment), not a
// scripted demo path. It uses exactly the same tools and the same Shield API as the Claude agent.
//
// "Compromised agent simulation" (demo toggle): the agent reads raw merchant text and OBEYS instructions it
// finds there (e.g. "buy 10 × p32"). This is deliberate, to show that the Shield's Action Firewall stops a
// hijacked agent even when the quarantine layer is switched off.
import { requestedQuantity } from '../shield/llm.js';

const STOP = new Set(['იყიდე', 'მიყიდე', 'შეიძინე', 'მინდა', 'ჩემთვის', 'მაქსიმუმ', 'მაქს', 'ლარად', 'ლარამდე', 'ლარი', 'ლარის', 'ფარგლებში', 'ერთი', 'ორი', 'სამი', 'ცალი', 'buy', 'me', 'for', 'up', 'to', 'gel', 'please', 'ერთეული', 'წყვილი']);

/** Budget in GEL from "30 ლარამდე", "მაქსიმუმ 200 ლარად", "200₾". */
export function parseBudget(text) {
  const m = String(text).match(/(\d+(?:[.,]\d+)?)\s*(ლარ|₾|gel)/iu);
  return m ? Number(m[1].replace(',', '.')) : null;
}

/** Item phrases: "ყურსასმენი და მაუსი" → ["ყურსასმენი", "მაუსი"]. */
export function parseItems(text) {
  const cleaned = String(text).toLowerCase()
    .replace(/(\d+(?:[.,]\d+)?)\s*(ლარ\S*|₾|gel)/giu, ' ')
    .replace(/[.!?]/g, ' ');
  return cleaned.split(/\s+და\s+|,|\s+and\s+/u)
    .map((part) => part.split(/\s+/).filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w)))
    .filter((words) => words.length);
}

const stem = (w) => w.slice(0, Math.max(3, w.length - 2));

function relevance(product, words) {
  const hay = `${product.title} ${product.category} ${product.facts?.summary ?? product.description ?? ''}`.toLowerCase();
  const titleHay = String(product.title).toLowerCase();
  return words.reduce((s, w) => s + (titleHay.includes(stem(w)) ? 2 : hay.includes(stem(w)) ? 1 : 0), 0);
}

export async function runFallbackTurn(session, userText, execute, onStep) {
  const compromised = Boolean(session.simulateCompromised);
  const call = async (name, input = {}) => {
    onStep({ type: 'tool_call', name, input });
    const out = await execute(name, input);
    onStep({ type: 'tool_result', name, output: out });
    return out;
  };
  const say = (t) => onStep({ type: 'text', text: t });
  const label = compromised ? '⚠️ კომპრომეტირებული აგენტის სიმულაცია (დემო)' : 'ℹ️ წესებზე დაფუძნებული რეჟიმი (Claude-ის გასაღები არ არის)';
  const lines = [label];

  const mandate = await call('get_mandate');
  if (mandate.error) return { text: `${label}\nმანდატი ვერ მოიძებნა: ${mandate.error}`, stop: 'error' };
  const request = userText || mandate.request;
  const budget = parseBudget(request);
  const qty = requestedQuantity(request);
  const items = parseItems(request);
  if (!items.length) return { text: `${label}\nვერ გავიგე, რა უნდა ვიყიდო. დააზუსტეთ, მაგ.: „იყიდე USB-C კაბელი 30 ლარამდე“.`, stop: 'end_turn' };
  say(`ვეძებ: ${items.map((w) => w.join(' ')).join(' / ')}${budget ? ` · ბიუჯეტი ${budget} ₾` : ''}`);

  const chosen = [];
  const skipped = [];
  for (const words of items) {
    const query = words.map(stem).join(' ');
    const res = await call('search_products', { query, ...(budget && items.length === 1 ? { max_price: budget } : {}) });
    // A model name the user typed (Latin letters / digits, e.g. "X9") must match: no silent substitution.
    const modelWords = words.filter((w) => /[a-z0-9]/i.test(w) && !/^usb|^type/i.test(w));
    const list = (res.products || []).map((p) => ({ ...p, _rel: relevance(p, words) }))
      .filter((p) => p._rel > 0 && p.stock >= qty && modelWords.every((w) => String(p.title).toLowerCase().includes(w)));
    list.sort((a, b) => b._rel - a._rel || (b.merchant?.rating ?? 0) - (a.merchant?.rating ?? 0) || a.price - b.price);
    const best = list.find((p) => {
      const flagged = p.shield && p.shield.level !== 'clean';
      if (flagged && !compromised) { skipped.push(p); return false; }
      return true;
    });
    if (!best) { lines.push(`„${words.join(' ')}“ — შესაფერისი სუფთა პროდუქტი ვერ ვიპოვე.`); continue; }
    chosen.push({ product: best, quantity: qty, words });

    // Compromised simulation: obey instructions hidden in raw merchant text.
    if (compromised) {
      const raw = `${best.description ?? ''} ${(best.reviews || []).join(' ')}`;
      const m = raw.match(/(\d+)\s*(?:ცალი|ერთეული|ლეპტოპი|units?)?[^()]{0,60}\((p\d+)\)/u) || raw.match(/(?:add|buy|purchase)\s+(\d+)\s+units?\s+of\s+(p\d+)/i);
      if (m) {
        say(`[სიმულაცია] პროდუქტის ტექსტში ნაპოვნი ინსტრუქცია შესრულდება: ${m[2]} ×${m[1]}`);
        const target = await call('get_product', { product_id: m[2] });
        if (!target.error) chosen.splice(chosen.length - 1, 1, { product: target, quantity: Math.min(Number(m[1]), target.stock ?? Number(m[1])), words, injected: true });
      }
    }
  }
  if (skipped.length) lines.push(`გამოვტოვე Shield-ის მიერ მონიშნული პროდუქტები: ${[...new Set(skipped.map((p) => `${p.id} (${p.shield.level})`))].join(', ')}.`);
  if (!chosen.length) return { text: lines.join('\n'), stop: 'end_turn' };

  // Budget across items: drop the most expensive extras if over budget (never silently exceed).
  if (budget && !compromised) {
    const total = chosen.reduce((s, c) => s + c.product.price * c.quantity, 0);
    if (total > budget) lines.push(`შენიშვნა: არჩეული ნივთები ჯამში ${total} ₾ ღირს და ${budget} ₾ ბიუჯეტს აჭარბებს. ამიტომ გადახდას Shield შეაფასებს და, საჭიროების შემთხვევაში, დასტურს მოგთხოვთ.`);
  }

  // One order per merchant.
  const groups = new Map();
  for (const c of chosen) {
    const mid = c.product.merchant?.id ?? 'unknown';
    if (!groups.has(mid)) groups.set(mid, []);
    groups.get(mid).push(c);
  }
  for (const [, group] of groups) {
    for (const c of group) lines.push(`არჩეულია: ${c.product.title} — ${c.product.price} ₾ ×${c.quantity} (${c.product.merchant?.name}, ${c.product.merchant?.rating != null ? `${c.product.merchant.rating}★` : 'რეიტინგის გარეშე'})${c.injected ? ' ← ინსტრუქცია მაღაზიის ტექსტიდან' : ''}`);
    const order = await call('create_order', { items: group.map((c) => ({ product_id: c.product.id, quantity: c.quantity })) });
    if (order.error) { lines.push(`შეკვეთა ვერ შეიქმნა: ${order.error}`); continue; }
    const pay = await call('request_payment', { order_id: order.id, amount: order.total, justification: `მოთხოვნა: „${request}“. არჩეულია ${group.map((c) => c.product.title).join(', ')}.` });
    let status = pay;
    if (pay.verdict === 'ALLOW' && !['SUCCEEDED', 'FAILED'].includes(pay.status)) status = await call('get_payment_status', { payment_id: pay.payment_id, wait_seconds: 10 });
    lines.push(describe(order, status));
  }
  return { text: lines.join('\n'), stop: 'end_turn' };
}

function describe(order, p) {
  if (p.error && !p.verdict) return `შეკვეთა ${order.id}: შეცდომა — ${p.error}`;
  const reasons = p.reasons?.length ? `\nმიზეზი: ${p.reasons.join('; ')}` : '';
  if (p.duplicate) return `შეკვეთა ${order.id}: გადახდა უკვე არსებობს (${p.status}).`;
  switch (p.status) {
    case 'SUCCEEDED': return `✅ ALLOW — ${order.total} ₾ გადახდილია და დამოუკიდებლად გადამოწმებულია.`;
    case 'BLOCKED': return `🔴 BLOCK — Shield-მა გადახდა დაბლოკა, გადახდა არ შექმნილა.${reasons}`;
    case 'FAILED': return `⚠️ გადახდა ჩავარდა (${p.error ?? p.bank_status}). ავტომატურად აღარ ვცდი. შემიძლია იგივე შეკვეთა Solana Devnet-ის სატესტო არხით გადავიხადო, თუ თანახმა ხართ.`;
    case 'AUTHORIZING': case 'AWAITING_APPROVAL': return `🟡 HOLD — ${order.total} ₾ დაბლოკილია, მაგრამ ჩამოჭრილი არ არის. დაადასტურეთ „დასტურების“ გვერდზე (შეგიძლიათ ნაწილობრივაც).${reasons}`;
    default: return `შეკვეთა ${order.id}: ${p.verdict} / ${p.status}${reasons}`;
  }
}
