// MCP client for the merchant server. Used by the agent (shopping) and, separately,
// by the Shield (independent verification of orders and prices).
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT } from '../config.js';

export async function connectMerchant({ name, env = {} } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--no-warnings', path.join(ROOT, 'src', 'merchant', 'mcp-server.js')],
    env: { ...getDefaultEnv(), ...env },
    stderr: 'inherit',
  });
  const client = new Client({ name: name || 'merchant-client', version: '0.1.0' });
  await client.connect(transport);

  /** Call a tool and parse its JSON text payload. */
  async function call(tool, args = {}) {
    const res = await client.callTool({ name: tool, arguments: args });
    const text = res.content?.find((c) => c.type === 'text')?.text ?? '{}';
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { isError: Boolean(res.isError), data };
  }

  return { client, call, listTools: () => client.listTools(), close: () => client.close() };
}

// Minimal env for the child: PATH etc., but never our secrets unless passed explicitly.
function getDefaultEnv() {
  const keep = ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'MANDATI_DATA_DIR', 'BAZROBA_API_URL'];
  return Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
}
