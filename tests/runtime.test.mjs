import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startLab } from '../server.mjs';
import { verifyRuntime } from './runtime-cases.mjs';

test('real Node subprocesses switch traffic, show a gateway 503, recover, and reject unready releases', async () => {
  console.log(JSON.stringify(await verifyRuntime('process')));
});

test('loopback host, request origin, paths and bounded JSON are enforced before mutating state', async t => {
  const lab = await startLab();
  t.after(lab.close);
  async function status(path, options = {}) {
    const response = await fetch(lab.url + path, options);
    await response.text();
    return response.status;
  }
  const post = (body, headers = { 'Content-Type': 'application/json' }) => ({ method: 'POST', headers, body: JSON.stringify(body) });
  const healthy = { releaseId: 'healthy' };
  assert.equal(await status('/api/deploy'), 405);
  assert.equal(await status('/api/deploy', post(healthy, { Origin: 'https://outside.invalid', 'Content-Type': 'application/json' })), 403);
  assert.equal(await status('/api/deploy', post(healthy, { 'Content-Type': 'text/plain' })), 415);
  assert.equal(await status('/api/deploy', post(['healthy'])), 400);
  assert.equal(await status('/api/deploy', post({ releaseId: 'missing' })), 400);
  assert.equal(await status('/api/deploy', post({ ...healthy, extra: true })), 400);
  assert.equal(await status('/api/deploy', post({ releaseId: 'x'.repeat(1050) })), 413);
  assert.equal(await status('/live/quote?items=2'), 400);
  assert.equal(await status('/server.mjs'), 404);
  assert.equal(await status('/service.mjs'), 404);

  const wrongHost = await new Promise((resolve, reject) => {
    request(lab.url + '/api/state', { headers: { Host: 'outside.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject).end();
  });
  assert.equal(wrongHost, 403);
  const state = await (await fetch(lab.url + '/api/state')).json();
  assert.equal(state.active.version, '1.0.0');
  assert.equal(state.runId, 0);
});
