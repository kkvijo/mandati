#!/usr/bin/env node
// Starts every component as its own process: TBC mock, Shield, Agent.
// The merchant MCP server is spawned over stdio by the agent and (separately) by the Shield.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { config, ROOT } from '../src/config.js';

// Shared secret that lets ONLY the Shield mark merchant orders as paid. The agent never receives it.
const gatewayToken = crypto.randomBytes(16).toString('hex');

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
children.push(['shield', 'src/shield/server.js', { MERCHANT_GATEWAY_TOKEN: gatewayToken }, 36]);
children.push(['agent', 'src/agent/server.js', { MERCHANT_GATEWAY_TOKEN: '' }, 35]);

for (const [n, f, e, c] of children) {
  start(n, f, e, c);
  await new Promise((r) => setTimeout(r, 700));
}
console.log(`\nDashboard: http://localhost:${config.ports.shield}\n`);

const stop = () => { procs.forEach((p) => p.kill()); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
