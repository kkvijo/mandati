#!/usr/bin/env node
// HTTP wrapper around the shopping agent (separate process from the Shield).
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { config, hasClaudeCredentials } from '../config.js';
import { connectMerchant } from '../common/merchant-client.js';
import { runTurn, agentEngine } from './agent.js';

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  // Dashboard (served by the Shield on another port) calls this API.
  const allowed = [`http://localhost:${config.ports.shield}`, `http://127.0.0.1:${config.ports.shield}`];
  if (allowed.includes(req.headers.origin)) res.set('Access-Control-Allow-Origin', req.headers.origin);
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// The agent's own MCP connection to the merchant: no gateway token, so it cannot mark orders paid.
const merchant = await connectMerchant({ name: 'shopping-agent' });
const sessions = new Map();

app.post('/api/chat', async (req, res) => {
  const { session_id, intent_id, message, raw_mode = false, simulate_compromised = false } = req.body || {};
  if (!session_id || !message) return res.status(400).json({ error: 'session_id and message are required' });
  let s = sessions.get(session_id);
  if (!s) {
    if (!intent_id) return res.status(400).json({ error: 'intent_id is required for a new session' });
    s = { intentId: intent_id, messages: [], rawMode: Boolean(raw_mode) };
    sessions.set(session_id, s);
  }
  s.simulateCompromised = Boolean(simulate_compromised);
  s.rawMode = Boolean(raw_mode) || s.simulateCompromised; // DEMO toggles: quarantine off / hijacked agent
  const steps = [];
  try {
    const result = await runTurn(s, message, merchant, (st) => steps.push(st));
    res.json({ reply: result.text, stop: result.stop, steps, engine: agentEngine(s) });
  } catch (e) {
    console.error('[agent] error', e);
    const noKey = !(e instanceof Anthropic.APIError) && !hasClaudeCredentials();
    const msg = noKey || e instanceof Anthropic.AuthenticationError ? 'Claude-ის გასაღები არ არის ან არასწორია. ჩაწერეთ ANTHROPIC_API_KEY ფაილში .env (ან გაუშვით ant auth login) და გადატვირთეთ npm run demo.'
      : e instanceof Anthropic.RateLimitError ? 'Claude API-ის ლიმიტი ამოიწურა, სცადეთ ცოტა ხანში.'
      : e instanceof Anthropic.APIError ? `Claude API შეცდომა: ${e.status}`
      : e.message;
    res.status(500).json({ error: msg, steps });
  }
});

app.get('/api/health', (_req, res) => res.json({ ok: true, model: config.model, engine: hasClaudeCredentials() ? 'llm' : 'rule-based' }));

app.listen(config.ports.agent, () => console.log(`[agent] Shopping agent on http://localhost:${config.ports.agent} (model ${config.model})`));
