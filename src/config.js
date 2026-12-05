// Central configuration. All secrets come from .env (never committed).
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
// MANDATI_DATA_DIR lets the self-test run on its own database next to a running demo.
export const DATA_DIR = process.env.MANDATI_DATA_DIR ? path.resolve(process.env.MANDATI_DATA_DIR) : path.join(ROOT, 'data');

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  model: process.env.CLAUDE_MODEL || 'claude-opus-5-5',
  ports: {
    shield: num(process.env.SHIELD_PORT, 4000),
    agent: num(process.env.AGENT_PORT, 4001),
    tbcMock: num(process.env.TBC_MOCK_PORT, 4010),
  },
  tbc: {
    mode: process.env.TBC_MODE || 'mock', // 'mock' | 'sandbox'
    baseUrl:
      (process.env.TBC_MODE || 'mock') === 'mock'
        ? `http://localhost:${num(process.env.TBC_MOCK_PORT, 4010)}`
        : process.env.TBC_BASE_URL || 'https://api.tbcbank.ge',
    apiKey: process.env.TBC_API_KEY || 'mock-api-key',
    clientId: process.env.TBC_CLIENT_ID || 'mock-client',
    clientSecret: process.env.TBC_CLIENT_SECRET || 'mock-secret',
    perTransactionLimit: 1500, // GEL, TBC e-commerce limit per transaction
  },
  shieldPublicUrl: process.env.SHIELD_PUBLIC_URL || `http://localhost:${num(process.env.SHIELD_PORT, 4000)}`,
  // PIN for the human user (dashboard). The agent process never receives it, so it cannot create
  // mandates or approve HOLDs on its own. scripts/run-all.js generates one if it is not set.
  dashboardPin: process.env.DASHBOARD_PIN || '',
  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
  },
};

export const shieldUrl = `http://localhost:${config.ports.shield}`;
export const agentUrl = `http://localhost:${config.ports.agent}`;

/** True when some Claude credential is likely available. */
export function hasClaudeCredentials() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE);
}
