// Deletes local demo state (SQLite files and demo keys) under data/.
import fs from 'node:fs';
import { DATA_DIR } from '../src/config.js';
fs.rmSync(DATA_DIR, { recursive: true, force: true });
console.log('demo data reset:', DATA_DIR);
