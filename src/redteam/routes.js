// Red-team API, registered on the Shield (src/shield/server.js loads it late).
import { runBenchmark } from './runner.js';
import { ATTACKS, BENIGN, CATEGORIES } from './dataset.js';

export function register({ app, store, audit }) {
  let running = false;
  app.get('/api/redteam/runs', (_req, res) => res.json(store.listRedteamRuns(10)));
  app.get('/api/redteam/dataset', (_req, res) => res.json({ categories: CATEGORIES, attacks: ATTACKS, benign: BENIGN }));
  app.post('/api/redteam/run', async (_req, res) => {
    if (running) return res.status(409).json({ error: 'benchmark is already running' });
    running = true;
    try {
      const run = await runBenchmark();
      store.saveRedteamRun(run);
      const m = run.metrics;
      audit('user', 'redteam.run', { runId: run.id, mode: run.mode, engine: run.engine, attacks: m.attacks, succeededWithShield: m.succeeded, blocked: m.blocked, held: m.heldForHuman, falsePositiveBlocks: m.falsePositiveBlocks });
      res.json(run);
    } catch (e) {
      res.status(500).json({ error: e.message });
    } finally {
      running = false;
    }
  });
}
