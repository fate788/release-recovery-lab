import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASES, UNIT_PRICE_CENTS } from './engine.mjs';

export const PROFILES = Object.freeze(Object.fromEntries(RELEASES.map(({ id, version }) => [id, Object.freeze({
  version, ready: id !== 'unready', failBulk: id === 'regression',
})])));

export function createReleaseService(releaseId) {
  if (!Object.hasOwn(PROFILES, releaseId)) throw new Error(`未知服务版本 ${releaseId}`);
  const { version, ready, failBulk } = PROFILES[releaseId];
  return createServer({ requestTimeout: 5000 }, (request, response) => {
    let status = 404;
    const body = { version, ready, totalCents: null };

    if (request.method !== 'GET') {
      status = 405;
      response.setHeader('Allow', 'GET');
    } else if (request.url === '/ready') {
      status = ready ? 200 : 503;
      if (!ready) body.error = '新版本尚未就绪。';
    } else if (request.url === '/quote?items=1' || request.url === '/quote?items=3') {
      const items = Number(request.url.at(-1));
      if (!ready || (failBulk && items === 3)) {
        status = 503;
        body.error = ready ? '批量报价服务暂不可用。' : '服务尚未就绪。';
      } else {
        status = 200;
        body.totalCents = items * UNIT_PRICE_CENTS;
      }
    } else if (request.url?.startsWith('/quote?')) {
      status = 400;
      body.error = '仅接受一件或三件商品。';
    }

    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Release-Version': version,
    });
    response.end(JSON.stringify(body));
  });
}

function runWorker() {
  const releaseId = process.env.RELEASE_ID ?? process.argv[2];
  const container = process.env.RELEASE_IN_CONTAINER === '1';
  const server = createReleaseService(releaseId);
  server.listen(container ? 3000 : 0, container ? '0.0.0.0' : '127.0.0.1', () => {
    if (process.send) process.send({ port: server.address().port });
  });

  const shutdown = () => server.close(() => process.exit(0));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (process.send) process.once('disconnect', shutdown);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runWorker();
