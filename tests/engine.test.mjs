import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, RELEASES } from '../engine.mjs';

const READY = '/ready';
const ONE = '/quote?items=1';
const THREE = '/quote?items=3';
const VERSION = Object.fromEntries(RELEASES.map(release => [release.id, release.version]));

async function harness() {
  const slots = new Map();
  const calls = [];
  let clock = 0;
  let engine;
  const control = {
    beforeStart: null,
    override: null,
    beforeGateway: null,
  };

  function receipt(slot, path, gateway) {
    clock += 35;
    const release = slots.get(slot);
    const result = { elapsedMs: 35, version: VERSION[release], status: release ? 200 : 502, totalCents: null };
    if (release === 'unready' || release === 'regression' && path === THREE) result.status = 503;
    if (result.status === 200 && path !== READY) result.totalCents = path === ONE ? 1250 : 3750;
    return { ...result, ...control.override?.({ slot, path, gateway, release }) };
  }

  const adapter = {
    now: () => clock,
    async sleep(ms) { clock += ms; },
    async start(slot, release) {
      calls.push(['start', slot, release]);
      await control.beforeStart?.(slot, release);
      slots.set(slot, release);
    },
    async stop(slot) {
      calls.push(['stop', slot]);
      slots.delete(slot);
    },
    async request(slot, path) {
      calls.push(['slot', slot, path]);
      return receipt(slot, path, false);
    },
    async requestPublic(path) {
      const { active } = engine.snapshot();
      calls.push(['gateway', active.slot, path]);
      await control.beforeGateway?.(active, path);
      return receipt(active.slot, path, true);
    },
  };
  engine = await createEngine(adapter, { mode: 'process' });
  return { engine, slots, calls, control };
}

function checks(snapshot) {
  return Object.fromEntries(snapshot.checks.map(({ key, state }) => [key, state]));
}

function stages(snapshot) {
  return snapshot.events.filter(event => event.runId === snapshot.runId).map(({ stage, status }) => [stage, status]);
}

test('baseline and healthy cutover check exact amounts and retain the warm old slot', async () => {
  const { engine, slots, calls } = await harness();
  assert.deepEqual(calls, [['start', 'blue', 'stable'], ['slot', 'blue', READY], ['slot', 'blue', THREE]]);
  const before = engine.snapshot();
  const result = await engine.deploy('healthy');
  assert.equal(result.phase, 'healthy');
  assert.equal(result.active.slot, 'green');
  assert.equal(result.active.version, '1.1.0');
  assert.deepEqual(result.previous, before.active);
  assert.deepEqual(calls.slice(3), [
    ['stop', 'green'], ['start', 'green', 'healthy'], ['slot', 'green', READY],
    ['slot', 'green', ONE], ['gateway', 'green', THREE],
  ]);
  assert.deepEqual([...slots], [['blue', 'stable'], ['green', 'healthy']]);
  assert.deepEqual(checks(result), { readiness: 'passed', 'candidate-smoke': 'passed', 'public-smoke': 'passed', restore: 'skipped' });
  assert.equal(result.events.at(-1).via, 'gateway');
  assert.equal(result.events.at(-1).totalCents, 3750);
  assert.equal(result.events.at(-1).elapsedMs, 35);
  assert.equal(before.phase, 'ready');
  assert.throws(() => before.events.push({}), TypeError);
  assert.throws(() => { result.active.slot = 'blue'; }, TypeError);
});

test('a three-item regression reaches the gateway then restores the original serving release', async () => {
  const { engine, slots, calls } = await harness();
  await engine.deploy('healthy');
  const result = await engine.deploy('regression');
  assert.equal(result.phase, 'reverted');
  assert.deepEqual(result.active, { slot: 'green', version: '1.1.0', releaseId: 'healthy' });
  assert.equal(result.previous, null);
  assert.equal(result.candidate, null);
  assert.equal(result.rollbackMs, 35);
  assert.deepEqual(calls.slice(-8), [
    ['gateway', 'green', THREE], ['stop', 'blue'], ['start', 'blue', 'regression'],
    ['slot', 'blue', READY], ['slot', 'blue', ONE], ['gateway', 'blue', THREE],
    ['gateway', 'green', THREE], ['stop', 'blue'],
  ]);
  assert.deepEqual(stages(result), [
    ['candidate-start', undefined], ['readiness', 200], ['candidate-smoke', 200], ['switch', undefined],
    ['public-smoke', 503], ['restore-switch', undefined], ['restore', 200], ['cleanup', undefined],
  ]);
  assert.deepEqual(checks(result), { readiness: 'passed', 'candidate-smoke': 'passed', 'public-smoke': 'failed', restore: 'passed' });
  assert.deepEqual([...slots], [['green', 'healthy']]);
  const probe = await engine.probe();
  assert.equal(probe.ok, true);
  assert.equal(probe.via, 'gateway');
  assert.equal(probe.status, 200);
  assert.equal(probe.totalCents, 3750);
});

test('unready candidate is probed exactly three times and never receives traffic', async () => {
  const { engine, calls } = await harness();
  const result = await engine.deploy('unready');
  assert.equal(result.phase, 'rejected');
  assert.equal(result.active.version, '1.0.0');
  assert.deepEqual(calls.slice(3), [
    ['stop', 'green'], ['start', 'green', 'unready'], ['slot', 'green', READY],
    ['slot', 'green', READY], ['slot', 'green', READY], ['stop', 'green'],
  ]);
  assert.deepEqual(stages(result), [
    ['candidate-start', undefined], ['readiness', 503], ['readiness', 503],
    ['readiness', 503], ['reject', undefined], ['cleanup', undefined],
  ]);
  assert.deepEqual(checks(result), { readiness: 'failed', 'candidate-smoke': 'skipped', 'public-smoke': 'skipped', restore: 'skipped' });
});

test('HTTP 200 still fails validation if the candidate returns a stale version or wrong quote', async () => {
  const { engine, control, calls } = await harness();
  control.override = ({ slot, path }) => slot === 'green' && path === READY ? { version: '1.0.0' } : {};
  const old = await engine.deploy('healthy');
  assert.equal(old.phase, 'rejected');
  assert.equal(checks(old).readiness, 'failed');
  control.override = ({ slot, path }) => slot === 'green' && path === ONE ? { totalCents: 999 } : {};
  const wrongAmount = await engine.deploy('healthy');
  assert.equal(wrongAmount.phase, 'rejected');
  assert.equal(checks(wrongAmount)['candidate-smoke'], 'failed');
  assert.equal(calls.some(([kind]) => kind === 'gateway'), false);
});

test('manual rollback verifies the retained version privately and through the gateway afterward', async () => {
  const { engine, slots, calls } = await harness();
  await assert.rejects(engine.rollback(), { code: 'NO_PREVIOUS' });
  await engine.deploy('healthy');
  const restored = await engine.rollback();
  assert.equal(restored.phase, 'reverted');
  assert.equal(restored.active.releaseId, 'stable');
  assert.equal(restored.previous.releaseId, 'healthy');
  assert.equal(restored.rollbackMs, 35);
  assert.deepEqual(calls.slice(-3), [['slot', 'blue', READY], ['slot', 'blue', THREE], ['gateway', 'blue', THREE]]);
  assert.equal(slots.size, 2);
  assert.equal(restored.events.at(-1).expectedVersion, '1.0.0');
  assert.equal(restored.events.at(-1).totalCents, 3750);
});

test('manual rollback restores the old route if the warm slot fails after cutover', async () => {
  const { engine, control } = await harness();
  await engine.deploy('healthy');
  control.override = ({ gateway, slot }) => gateway && slot === 'blue' ? { status: 502 } : {};
  const result = await engine.rollback();
  assert.equal(result.phase, 'error');
  assert.equal(result.active.releaseId, 'healthy');
  assert.equal(result.previous.releaseId, 'stable');
  assert.equal(checks(result)['public-smoke'], 'failed');
  assert.equal(checks(result).restore, 'passed');
  assert.deepEqual(stages(result).slice(-4), [
    ['rollback-switch', undefined], ['public-smoke', 502], ['restore-switch', undefined], ['restore', 200],
  ]);
});

test('the route becomes visible during verification and overlapping mutations reject', async () => {
  const { engine, control } = await harness();
  const entry = Promise.withResolvers();
  const resume = Promise.withResolvers();
  control.beforeGateway = async () => {
    control.beforeGateway = null;
    entry.resolve();
    await resume.promise;
  };
  const deployment = engine.deploy('regression');
  await entry.promise;
  try {
    const pending = engine.snapshot();
    assert.equal(pending.busy, true);
    assert.equal(pending.phase, 'verifying');
    assert.equal(pending.active.releaseId, 'regression');
    assert.equal((await engine.probe()).status, 503);
    await assert.rejects(engine.deploy('healthy'), { code: 'BUSY' });
    await assert.rejects(engine.rollback(), { code: 'BUSY' });
    await assert.rejects(engine.reset(), { code: 'BUSY' });
  } finally {
    resume.resolve();
  }
  const result = await deployment;
  assert.equal(result.busy, false);
  assert.equal(result.phase, 'reverted');
});

test('adapter failure retains the original serving slot, reset returns verified stable', async () => {
  const { engine, slots, control } = await harness();
  control.beforeStart = () => { throw new Error('worker startup failed'); };
  const failed = await engine.deploy('healthy');
  assert.equal(failed.phase, 'error');
  assert.equal(failed.busy, false);
  assert.equal(failed.candidate, null);
  assert.match(failed.events.at(-1).message, /worker startup failed/);
  assert.equal((await engine.probe()).ok, true);
  assert.equal(slots.get('blue'), 'stable');

  control.beforeStart = null;
  await engine.deploy('healthy');
  const reset = await engine.reset();
  assert.equal(reset.phase, 'ready');
  assert.equal(reset.active.releaseId, 'stable');
  assert.equal(reset.previous, null);
  assert.deepEqual([...slots], [['blue', 'stable']]);
  assert.deepEqual(reset.events.map(event => event.stage), ['reset', 'cleanup']);
});
