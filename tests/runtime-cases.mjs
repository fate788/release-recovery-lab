import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startLab } from '../server.mjs';

export async function verifyRuntime(runtime, { adapter, beforeClose, afterClose } = {}) {
  const lab = await startLab({ runtime, adapter });
  const gatewayTrace = [];
  lab.server.on('request', (request, response) => {
    if (request.url !== '/live/quote?items=3') return;
    response.once('finish', () => gatewayTrace.push({
      slot: response.getHeader('X-Backend-Slot'), version: response.getHeader('X-Release-Version'), status: response.statusCode,
    }));
  });
  async function get(path, options, expected = 200) {
    const response = await fetch(lab.url + path, { ...options, signal: AbortSignal.timeout(180000) });
    assert.equal(response.status, expected, path);
    return response.json();
  }
  const send = (endpoint, body, status) => get(endpoint, {
    method: 'POST', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  }, status);

  try {
    const baseline = await get('/api/state');
    assert.equal(baseline.mode, runtime);
    assert.equal(baseline.active.version, '1.0.0');
    assert.equal(lab.server.address().address, '127.0.0.1');
    assert.equal((await get('/live/quote?items=3')).totalCents, 3750);

    const healthy = await send('/api/deploy', { releaseId: 'healthy' });
    assert.equal(healthy.phase, 'healthy');
    assert.equal(healthy.active.version, '1.1.0');
    assert.equal(healthy.previous.version, '1.0.0');
    const live = await get('/live/quote?items=1');
    assert.equal(live.version, '1.1.0');
    assert.equal(live.totalCents, 1250);

    const rollback = await send('/api/rollback');
    assert.equal(rollback.phase, 'reverted');
    assert.equal(rollback.active.version, '1.0.0');
    assert.equal((await get('/api/probe')).ok, true);

    const beforeRegression = gatewayTrace.length;
    const recovered = await send('/api/deploy', { releaseId: 'regression' });
    assert.equal(recovered.phase, 'reverted');
    assert.equal(recovered.active.version, '1.0.0');
    assert.ok(Number.isFinite(recovered.rollbackMs) && recovered.rollbackMs >= 0);
    const regressionEvents = recovered.events.filter(event => event.runId === recovered.runId);
    const fault = regressionEvents.find(event => event.stage === 'public-smoke');
    const restore = regressionEvents.find(event => event.stage === 'restore');
    assert.equal(fault.version, '1.2.0-rc.1');
    assert.equal(fault.status, 503);
    assert.equal(fault.via, 'gateway');
    assert.equal(restore.version, '1.0.0');
    assert.equal(restore.status, 200);
    assert.equal(restore.via, 'gateway');
    assert.deepEqual(gatewayTrace.slice(beforeRegression).map(({ version, status }) => [version, status]), [
      ['1.2.0-rc.1', 503], ['1.0.0', 200],
    ]);

    const beforeUnready = gatewayTrace.length;
    const waiting = send('/api/deploy', { releaseId: 'unready' });
    let during;
    for (let step = 0; step < 60; step += 1) {
      during = await get('/api/state');
      if (during.busy) break;
      await delay(10);
    }
    assert.equal(during.busy, true);
    assert.equal((await send('/api/deploy', { releaseId: 'healthy' }, 409)).error.length > 0, true);
    assert.equal((await get('/live/quote?items=3')).version, '1.0.0');
    const rejected = await waiting;
    assert.equal(rejected.phase, 'rejected');
    assert.equal(rejected.active.version, '1.0.0');
    const rejectionEvents = rejected.events.filter(event => event.runId === rejected.runId);
    assert.equal(rejectionEvents.filter(event => event.stage === 'readiness' && event.status === 503 && event.version === '1.2.0-rc.2').length, 3);
    assert.equal(gatewayTrace.slice(beforeUnready).some(event => event.version === '1.2.0-rc.2'), false);

    const reset = await send('/api/reset');
    assert.equal(reset.phase, 'ready');
    assert.equal(reset.previous, null);
    const final = await get('/live/quote?items=3');
    assert.equal(final.version, '1.0.0');
    assert.equal(final.totalCents, 3750);
    await beforeClose?.();

    return {
      runtime, healthy: { version: healthy.active.version, status: 200 },
      regression: { version: fault.version, status: fault.status },
      restore: { version: restore.version, status: restore.status, totalCents: restore.totalCents, rollbackMs: recovered.rollbackMs },
      unready: { version: '1.2.0-rc.2', attempts: 3, status: 503, activeVersion: rejected.active.version },
      regressionGateway: gatewayTrace.slice(beforeRegression, beforeUnready),
    };
  } finally {
    await lab.close();
    await afterClose?.();
  }
}
