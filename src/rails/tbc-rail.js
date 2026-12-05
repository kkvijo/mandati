// TBC E-Commerce (TPay) rail. Written against the real API shape
// (https://developers.tbcbank.ge — /v1/tpay/access-token, /v1/tpay/payments, /completion, /cancel).
// TBC_MODE=mock points the SAME client at the local mock server; TBC_MODE=sandbox at TBC with sandbox keys.
import { config } from '../config.js';
import { normalizeTbcStatus } from './rail.js';

export class TBCRail {
  name = 'tbc';
  #token = null;
  #tokenExp = 0;

  constructor({ baseUrl, apiKey, clientId, clientSecret, callbackUrl, returnUrl } = {}) {
    this.baseUrl = baseUrl ?? config.tbc.baseUrl;
    this.apiKey = apiKey ?? config.tbc.apiKey;
    this.clientId = clientId ?? config.tbc.clientId;
    this.clientSecret = clientSecret ?? config.tbc.clientSecret;
    this.callbackUrl = callbackUrl ?? `${config.shieldPublicUrl}/api/tbc/callback`;
    this.returnUrl = returnUrl ?? `${config.shieldPublicUrl}/payment-return`;
  }

  async #accessToken() {
    if (this.#token && Date.now() < this.#tokenExp) return this.#token;
    const res = await fetch(`${this.baseUrl}/v1/tpay/access-token`, {
      method: 'POST',
      headers: { apikey: this.apiKey, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret }),
    });
    if (!res.ok) throw new TBCError(`access-token failed: HTTP ${res.status}`, res.status, await safeJson(res));
    const data = await res.json();
    this.#token = data.access_token;
    this.#tokenExp = Date.now() + (Number(data.expires_in) || 86400) * 1000 - 60_000; // valid 1 day; refresh 1 min early
    return this.#token;
  }

  async #request(method, path, body) {
    const token = await this.#accessToken();
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { apikey: this.apiKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await safeJson(res);
    if (!res.ok) throw new TBCError(`${method} ${path} failed: HTTP ${res.status} ${data?.detail || data?.userMessage || ''}`.trim(), res.status, data);
    return data;
  }

  #toRailPayment(d) {
    return {
      railRef: d.payId,
      rawStatus: d.status,
      status: normalizeTbcStatus(d.status),
      amount: Number(d.amount ?? 0),
      capturedAmount: d.confirmedAmount !== undefined ? Number(d.confirmedAmount) : undefined,
      returnedAmount: d.returnedAmount !== undefined ? Number(d.returnedAmount) : undefined,
      approvalUrl: d.links?.find((l) => l.rel === 'approval_url')?.uri,
      raw: d,
    };
  }

  async #create({ amount, reference, description, preAuth }) {
    const d = await this.#request('POST', '/v1/tpay/payments', {
      amount: { currency: 'GEL', total: amount, subtotal: amount, tax: 0, shipping: 0 },
      returnurl: this.returnUrl,
      callbackUrl: this.callbackUrl,
      preAuth,
      language: 'KA',
      merchantPaymentId: reference,
      description: (description || 'Mandati Shield').slice(0, 30), // TBC: max 30 chars
      expirationMinutes: 15,
      methods: [5], // 5 = card (PAN)
    });
    return this.#toRailPayment(d);
  }

  pay(p) { return this.#create({ ...p, preAuth: false }); }
  hold(p) { return this.#create({ ...p, preAuth: true }); }

  async status(payId) {
    return this.#toRailPayment(await this.#request('GET', `/v1/tpay/payments/${encodeURIComponent(payId)}`));
  }

  /** Complete a pre-authorization. A smaller amount captures part; TBC returns the rest to the customer. */
  async capture(payId, amount) {
    await this.#request('POST', `/v1/tpay/payments/${encodeURIComponent(payId)}/completion`, { amount });
    return this.status(payId);
  }

  /** Cancel / refund. On a captured payment a smaller amount is a partial refund. */
  async cancel(payId, amount) {
    await this.#request('POST', `/v1/tpay/payments/${encodeURIComponent(payId)}/cancel`, amount !== undefined ? { amount } : {});
    return this.status(payId);
  }

  /** Refund (part of) a captured payment. TBC uses the same /cancel endpoint with an amount. */
  refund(payId, amount) { return this.cancel(payId, amount); }

  // Names of the shared PaymentRail interface (see rail.js).
  createPayment(p) { return this.pay(p); }
  preAuthorize(p) { return this.hold(p); }
  getStatus(payId) { return this.status(payId); }

  /** Payout destination is the merchant's TBC merchant account: chosen by the Shield, never by the agent. */
  destinationFor(merchantId) { return `tbc-merchant:${merchantId}`; }

  /** Connectivity check: obtains an access token (mock or sandbox). Never logs secrets. */
  async testConnection() {
    this.#token = null;
    await this.#accessToken();
    return { ok: true, baseUrl: this.baseUrl };
  }

  info() {
    return { name: 'tbc', mode: config.tbc.mode, baseUrl: this.baseUrl, simulated: config.tbc.mode === 'mock', supports: { preAuth: true, partialCapture: true, partialCancelBeforeCapture: false, refund: true } };
  }
}

export class TBCError extends Error {
  constructor(message, httpStatus, body) { super(message); this.httpStatus = httpStatus; this.body = body; }
}

async function safeJson(res) {
  try { return await res.json(); } catch { return null; }
}
