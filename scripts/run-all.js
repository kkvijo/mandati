#!/usr/bin/env node
// Starts every component as its own process: TBC mock, Shield, Agent.
// The merchant MCP server is spawned over stdio by the agent and (separately) by the Shield.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT } from '../src/config.js';

// Shared secret that lets ONLY the Shield mark merchant orders as paid. The agent never receives it.
const gatewayToken = crypto.randomBytes(16).toString('hex');
// The human user's dashboard PIN. Only the Shield gets it; the agent process does not.
// PIN for the human user: from .env, else from DASHBOARD-PIN.txt (gitignored), else generated once and saved there
// so it stays the same between restarts and is easy to find.
const PIN_FILE = path.join(ROOT, 'DASHBOARD-PIN.txt');
const savedPin = (() => { try { return fs.readFileSync(PIN_FILE, 'utf8').match(/d{4,12}/)?.[0] ?? ''; } catch { return ''; } })();
const pin = config.dashboardPin || savedPin || String(crypto.randomInt(100000, 1000000));
if (!config.dashboardPin && !savedPin) fs.writeFileSync(PIN_FILE, `Mandati Shield dashboard PIN (local demo only): ${pin}
`);

const procs = [];
function start(name, file, extraEnv = {}, color = 37) {
  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, file)], { env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = `\x1b[${color}m[${name}]\x1b[0m `;
  const pipe = (stream, out) => stream.on('data', (d) => d.toString().split(/\r?\n/).filter(Boolean).forEach((l) => out.write(prefix + l + '\n')));
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => console.log(`${prefix}exited (${code})`));
  procs.push(child);
  return child;
}

const children = [];
if (config.tbc.mode === 'mock') children.push(['tbc-mock', 'src/rails/tbc-mock-server.js', {}, 33]);
children.push(['shield', 'src/shield/server.js', { MERCHANT_GATEWAY_TOKEN: gatewayToken, DASHBOARD_PIN: pin }, 36]);
// The agent gets none of the user's or the payment rails' secrets.
children.push(['agent', 'src/agent/server.js', { MERCHANT_GATEWAY_TOKEN: '', DASHBOARD_PIN: '', TELEGRAM_BOT_TOKEN: '', TBC_API_KEY: '', TBC_CLIENT_ID: '', TBC_CLIENT_SECRET: '' }, 35]);

for (const [n, f, e, c] of children) {
  start(n, f, e, c);
  await new Promise((r) => setTimeout(r, 700));
}
console.log(`\nDashboard: http://localhost:${config.ports.shield}\nDashboard PIN: ${pin}${config.dashboardPin ? ' (from .env)' : ' (saved in DASHBOARD-PIN.txt; set DASHBOARD_PIN in .env to choose your own)'}\n`);

const stop = () => { procs.forEach((p) => p.kill()); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
