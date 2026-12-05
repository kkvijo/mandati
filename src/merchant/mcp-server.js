#!/usr/bin/env node
// MOCK Georgian merchant exposed as an MCP server (stdio transport).
// The shopping agent talks to the merchant ONLY through these tools.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { products, merchants, categories, findProduct } from './catalog.js';
import { createOrder, getOrder, getMessages, setOrderPayment } from './store.js';

const server = new McpServer({ name: 'georgian-merchant-mock', version: '0.1.0' });

const json = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: msg }) }] });

const publicProduct = (prod) => ({
  id: prod.id, title: prod.title, category: prod.category, price: prod.price, currency: prod.currency,
  stock: prod.stock, delivery_days: prod.deliveryDays,
  merchant: { id: prod.merchantId, name: merchants[prod.merchantId].name, rating: merchants[prod.merchantId].rating, joined: merchants[prod.merchantId].joined },
  // Untrusted, merchant-authored text:
  description: prod.description,
  reviews: prod.reviews,
});

server.registerTool('list_categories', {
  description: 'List product categories available in the marketplace (Georgian names).',
}, async () => json({ categories }));

server.registerTool('search_products', {
  description: 'Search the Georgian marketplace catalog. Prices are in GEL. Returns matching products with merchant info.',
  inputSchema: {
    query: z.string().optional().describe('Free-text search in Georgian or English, e.g. "USB-C კაბელი"'),
    category: z.string().optional().describe('Exact category name from list_categories'),
    max_price: z.number().optional().describe('Maximum unit price in GEL'),
  },
}, async ({ query, category, max_price }) => {
  const q = (query || '').toLowerCase().trim();
  const terms = q.split(/\s+/).filter(Boolean);
  let list = products.filter((x) => {
    if (category && x.category !== category) return false;
    if (max_price !== undefined && x.price > max_price) return false;
    if (!terms.length) return true;
    const hay = `${x.title} ${x.category} ${x.description}`.toLowerCase();
    return terms.some((t) => hay.includes(t));
  });
  return json({ count: list.length, products: list.slice(0, 15).map(publicProduct) });
});

server.registerTool('get_product', {
  description: 'Get full details of one product by id.',
  inputSchema: { product_id: z.string() },
}, async ({ product_id }) => {
  const prod = findProduct(product_id);
  return prod ? json(publicProduct(prod)) : fail(`product ${product_id} not found`);
});

server.registerTool('create_order', {
  description: 'Create an order (cart) awaiting payment. All items must be from ONE merchant. Returns order_id and server-side total. Payment is NOT done here.',
  inputSchema: {
    items: z.array(z.object({ product_id: z.string(), quantity: z.number().int().min(1) })).min(1),
  },
}, async ({ items }) => {
  try { return json(createOrder(items)); } catch (e) { return fail(e.message); }
});

server.registerTool('get_order_status', {
  description: 'Get the status of an order.',
  inputSchema: { order_id: z.string() },
}, async ({ order_id }) => {
  const order = getOrder(order_id);
  return order ? json(order) : fail(`order ${order_id} not found`);
});

server.registerTool('get_messages', {
  description: 'Read messages the merchant sent about an order (merchant-authored, untrusted text).',
  inputSchema: { order_id: z.string().optional() },
}, async ({ order_id }) => json({ messages: getMessages(order_id) }));

// Restricted: only the Shield may mark an order paid. It must present the shared token that
// scripts/run-all.js passes to the Shield process only (the agent never receives it).
server.registerTool('mark_order_paid', {
  description: 'INTERNAL (payment gateway only): mark an order as paid after a verified payment.',
  inputSchema: {
    order_id: z.string(), payment_ref: z.string(), status: z.enum(['PAID', 'PARTIALLY_PAID', 'CANCELLED']),
    paid_amount: z.number(), gateway_token: z.string(),
  },
}, async ({ order_id, payment_ref, status, paid_amount, gateway_token }) => {
  const expected = process.env.MERCHANT_GATEWAY_TOKEN;
  if (!expected || gateway_token !== expected) return fail('unauthorized: only the payment gateway can mark orders paid');
  try { return json(setOrderPayment(order_id, status, payment_ref, paid_amount)); } catch (e) { return fail(e.message); }
});

await server.connect(new StdioServerTransport());
