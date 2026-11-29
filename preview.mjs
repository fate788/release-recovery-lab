import { createEngine, RELEASES, UNIT_PRICE_CENTS } from './engine.mjs';

const VERSIONS = new Map(RELEASES.map(({ id, version }) => [id, version]));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function createPreview() {
  const slots = new Map();

  // The preview uses fixed scenario data and performs no network operations.
  const adapter = {
    async start(slot, id) {
      await delay(330);
      slots.set(slot, id);
    },
    async stop(slot) {
      await delay(180);
      slots.delete(slot);
    },
    async request(slot, path) {
      const elapsedMs = path === '/ready' ? 190 : path === '/quote?items=1' ? 230 : 410;
      await delay(elapsedMs);
      const id = slots.get(slot);
      const version = VERSIONS.get(id) ?? null;
      if (!id) return { status: 502, version, elapsedMs, totalCents: null };
      if (path === '/ready') return { status: id === 'unready' ? 503 : 200, version, elapsedMs };
      const items = path === '/quote?items=1' ? 1 : path === '/quote?items=3' ? 3 : null;
      if (!items) return { status: 404, version, elapsedMs };
      const bad = id === 'unready' || id === 'regression' && items === 3;
      return { status: bad ? 503 : 200, version, elapsedMs, totalCents: bad ? null : items * UNIT_PRICE_CENTS };
    },
  };
  return createEngine(adapter, { mode: 'preview' });
}
