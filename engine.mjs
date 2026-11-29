export const UNIT_PRICE_CENTS = 1250;

export const RELEASES = Object.freeze([
  { id: 'stable', version: '1.0.0', name: '稳定基线', description: '启动探针和计价功能均正常。' },
  { id: 'healthy', version: '1.1.0', name: '正常发布', description: '通过就绪和计价检查，切流后保留上一版本。' },
  { id: 'regression', version: '1.2.0-rc.1', name: '上线后回归', description: '就绪和单件计价正常，三件计价在切流后返回 503。' },
  { id: 'unready', version: '1.2.0-rc.2', name: '启动未就绪', description: '就绪探针持续返回 503，生产流量继续由当前版本处理。' },
].map(Object.freeze));

const BY_ID = new Map(RELEASES.map(release => [release.id, release]));
const READY = '/ready';
const SINGLE = '/quote?items=1';
const PUBLIC = '/quote?items=3';
const ATTEMPTS = 3;
const RETRY_DELAY = 180;
const HISTORY_LIMIT = 180;
const CHECKS = [
  ['readiness', '候选就绪'],
  ['candidate-smoke', '候选计价'],
  ['public-smoke', '切流后计价'],
  ['restore', '恢复验证'],
];

function invalid(code, message) {
  return Object.assign(new Error(message), { code });
}

function target(slot, release) {
  return Object.freeze({ slot, releaseId: release.id, version: release.version });
}

function spareFor({ slot }) {
  return slot === 'blue' ? 'green' : 'blue';
}

const errorText = failure => failure instanceof Error ? failure.message : String(failure);

export async function createEngine(adapter, { mode = 'runtime' } = {}) {
  const time = adapter.now ? () => adapter.now() : () => Date.now();
  const wait = adapter.sleep ? ms => adapter.sleep(ms) : ms => new Promise(resolve => setTimeout(resolve, ms));
  const elapsed = (since) => Math.max(0, Math.round((time() - since) * 10) / 10);
  const initialChecks = () => CHECKS.map(([key, name]) => Object.freeze({ key, name, state: 'pending' }));

  let active = target('blue', RELEASES[0]);
  let previous = null;
  let candidate = null;
  let phase = 'ready';
  let busy = false;
  let runId = 0;
  let sequence = 0;
  let checks = initialChecks();
  let rollbackMs = null;
  const events = [];

  function snapshot() {
    return Object.freeze({
      mode, active, previous, candidate, phase, busy, runId, releases: RELEASES, rollbackMs,
      events: Object.freeze(events.slice()), checks: Object.freeze(checks.slice()),
    });
  }

  function record(stage, level, message, service, observation) {
    if (events.length === HISTORY_LIMIT) events.shift();
    const identity = service && { slot: service.slot, version: service.version, releaseId: service.releaseId };
    const evidence = observation && {
      path: observation.path, status: observation.status, totalCents: observation.totalCents,
      elapsedMs: observation.elapsedMs, version: observation.version, expectedVersion: observation.expectedVersion,
      via: observation.via,
      ...(observation.error ? { error: observation.error } : {}),
    };
    events.push(Object.freeze({ sequence: ++sequence, runId, time: time(), stage, level, message, ...identity, ...evidence }));
  }

  function checkState(key, state, detail) {
    checks = checks.map(check => check.key === key
      ? Object.freeze({ key, name: check.name, state, ...(detail ? { detail } : {}) }) : check);
  }

  async function inspect(service, path, expectedTotal, publicRoute = false) {
    const started = time();
    const throughGateway = publicRoute && typeof adapter.requestPublic === 'function';
    let response;
    let error;
    try {
      response = throughGateway ? await adapter.requestPublic(path) : await adapter.request(service.slot, path);
      if (response?.error) error = String(response.error);
    } catch (failure) {
      error = errorText(failure);
    }
    const status = Number.isInteger(response?.status) ? response.status : null;
    const version = typeof response?.version === 'string' && response.version ? response.version : null;
    const totalCents = Number.isSafeInteger(response?.totalCents) ? response.totalCents : null;
    const elapsedMs = Number.isFinite(response?.elapsedMs) && response.elapsedMs >= 0 ? response.elapsedMs : elapsed(started);
    const ok = !error && status === 200 && version === service.version
      && (expectedTotal === undefined || totalCents === expectedTotal);
    return Object.freeze({
      mode, slot: service.slot, releaseId: service.releaseId, path, status, version,
      expectedVersion: service.version, totalCents, elapsedMs, ok, time: time(),
      via: throughGateway ? 'gateway' : 'slot', ...(error ? { error } : {}),
    });
  }

  function describe(result) {
    const status = result.status === null ? '无响应' : `HTTP ${result.status}`;
    const version = result.version === null ? '未报告版本' : `v${result.version}`;
    const amount = result.totalCents === null ? '' : ` · ${result.totalCents} 分`;
    return `${status} · ${version}${amount} · ${result.elapsedMs} ms`;
  }

  async function verifyReadiness(service, stage) {
    let result;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
      result = await inspect(service, READY);
      record(stage, result.ok ? 'success' : 'warning',
        `第 ${attempt}/${ATTEMPTS} 次就绪探测：${describe(result)}`, service, result);
      if (result.ok) break;
      if (attempt < ATTEMPTS) await wait(RETRY_DELAY);
    }
    return result;
  }

  async function verifyQuote(service, path, items, stage, publicRoute = false) {
    const result = await inspect(service, path, items * UNIT_PRICE_CENTS, publicRoute);
    record(stage, result.ok ? 'success' : 'error', `${items} 件计价：${describe(result)}`, service, result);
    return result;
  }

  function settle(key, result) {
    checkState(key, result.ok ? 'passed' : 'failed', describe(result));
  }

  function clearPending(detail) {
    for (const check of checks) {
      if (check.state === 'pending' || check.state === 'running') checkState(check.key, 'skipped', detail);
    }
  }

  async function cleanup(service) {
    try {
      await adapter.stop(service.slot);
      record('cleanup', 'info', `槽位 ${service.slot} 已清理。`, service);
    } catch (error) {
      record('cleanup', 'warning', `停止备用槽位失败：${errorText(error)}`, service);
    }
  }

  function assertIdle() {
    if (busy) throw invalid('BUSY', '已有发布或回滚操作正在运行。');
  }

  async function command(operation) {
    busy = true;
    runId += 1;
    checks = initialChecks();
    rollbackMs = null;
    try {
      await operation();
    } catch (failure) {
      clearPending('操作中断');
      phase = 'error';
      record('error', 'error', `操作中断：${errorText(failure)}`, candidate ?? active);
    } finally {
      candidate = null;
      busy = false;
    }
    return snapshot();
  }

  async function deploy(id) {
    assertIdle();
    const release = BY_ID.get(id);
    if (!release) throw invalid('UNKNOWN_RELEASE', '发布版本不存在。');
    if (id === active.releaseId) throw invalid('ALREADY_ACTIVE', '该版本正在承接流量。');
    return command(async () => {
      const original = active;
      phase = 'deploying';
      candidate = target(spareFor(original), release);
      const attempt = candidate;
      // The previous warm version occupies the staging slot and is no longer available once reused.
      previous = null;
      record('candidate-start', 'info', `在 ${attempt.slot} 槽位准备 v${attempt.version}。`, attempt);
      try {
        await adapter.stop(attempt.slot);
        await adapter.start(attempt.slot, id);
        checkState('readiness', 'running');
        const readiness = await verifyReadiness(attempt, 'readiness');
        settle('readiness', readiness);
        if (readiness.ok) {
          checkState('candidate-smoke', 'running');
          settle('candidate-smoke', await verifyQuote(attempt, SINGLE, 1, 'candidate-smoke'));
        }
        if (checks.some(check => check.state === 'failed')) {
          clearPending('候选未通过，流量留在原版本');
          phase = 'rejected';
          record('reject', 'warning', `候选未通过，流量继续由 v${original.version} 提供。`, attempt);
          await cleanup(attempt);
          return;
        }

        active = attempt;
        previous = original;
        phase = 'verifying';
        checkState('public-smoke', 'running');
        record('switch', 'info', `公开流量已切到 ${attempt.slot}，v${original.version} 保持运行。`, attempt);
        const smoke = await verifyQuote(active, PUBLIC, 3, 'public-smoke', true);
        settle('public-smoke', smoke);
        if (smoke.ok) {
          checkState('restore', 'skipped', '发布正常，保留回滚槽位');
          phase = 'healthy';
          return;
        }

        const restoring = time();
        active = original;
        previous = null;
        record('restore-switch', 'warning', `三件计价检查失败，流量已切回 v${active.version}。`, active);
        checkState('restore', 'running');
        const restore = await verifyQuote(active, PUBLIC, 3, 'restore', true);
        settle('restore', restore);
        rollbackMs = elapsed(restoring);
        phase = restore.ok ? 'reverted' : 'error';
        await cleanup(attempt);
      } catch (failure) {
        if (active === attempt) {
          active = original;
          previous = null;
          record('restore-switch', 'warning', `操作异常，流量已切回 v${original.version}。`, original);
        }
        await cleanup(attempt);
        throw failure;
      }
    });
  }

  async function rollback() {
    assertIdle();
    if (!previous) throw invalid('NO_PREVIOUS', '当前没有可回滚的上一版本。');
    return command(async () => {
      const original = active;
      const warm = previous;
      candidate = warm;
      phase = 'deploying';
      checkState('readiness', 'running');
      record('rollback-start', 'info', `检查备用槽中的 v${warm.version}。`, warm);
      const readiness = await verifyReadiness(warm, 'readiness');
      settle('readiness', readiness);
      if (readiness.ok) {
        checkState('candidate-smoke', 'running');
        settle('candidate-smoke', await verifyQuote(warm, PUBLIC, 3, 'candidate-smoke'));
      }
      if (checks.some(check => check.state === 'failed')) {
        clearPending('备用版本未通过检查');
        phase = 'rejected';
        record('reject', 'warning', `回滚前检查失败，v${original.version} 继续承接流量。`, warm);
        return;
      }

      const started = time();
      active = warm;
      previous = original;
      phase = 'verifying';
      checkState('public-smoke', 'running');
      record('rollback-switch', 'info', `公开流量已切回 v${warm.version}。`, warm);
      const smoke = await verifyQuote(warm, PUBLIC, 3, 'public-smoke', true);
      settle('public-smoke', smoke);
      if (smoke.ok) {
        checkState('restore', 'skipped', '回滚版本已通过计价验证');
        rollbackMs = elapsed(started);
        phase = 'reverted';
        return;
      }

      active = original;
      previous = warm;
      record('restore-switch', 'warning', `回滚后检查失败，流量返回 v${original.version}。`, original);
      checkState('restore', 'running');
      settle('restore', await verifyQuote(original, PUBLIC, 3, 'restore', true));
      rollbackMs = elapsed(started);
      phase = 'error';
    });
  }

  async function reset() {
    assertIdle();
    return command(async () => {
      phase = 'deploying';
      const original = active;
      const wasStable = original.releaseId === 'stable';
      const stable = wasStable ? original : target(spareFor(original), RELEASES[0]);
      const warm = previous?.slot === stable.slot && previous.releaseId === 'stable';
      const oldSpare = wasStable ? previous : original;
      candidate = wasStable ? null : stable;
      record('reset-start', 'info', '准备恢复稳定基线。', stable);
      if (!wasStable && !warm) {
        previous = null;
        await adapter.stop(stable.slot);
        await adapter.start(stable.slot, 'stable');
      }
      const ready = await verifyReadiness(stable, 'baseline-readiness');
      const smoke = ready.ok ? await verifyQuote(stable, PUBLIC, 3, 'baseline-smoke') : ready;
      if (!smoke.ok) {
        if (!wasStable && !warm) await cleanup(stable);
        throw new Error('稳定基线未通过验证。');
      }
      active = stable;
      previous = null;
      events.length = 0;
      record('reset', 'success', '稳定基线已验证，演练状态已清空。', stable, smoke);
      phase = 'ready';
      await cleanup(oldSpare ?? { slot: spareFor(stable) });
    });
  }

  async function probe() {
    const observed = active;
    const observedRun = runId;
    const result = await inspect(observed, PUBLIC, 3 * UNIT_PRICE_CENTS, true);
    if (observedRun === runId) record('probe', result.ok ? 'success' : 'error', `公开探测：${describe(result)}`, observed, result);
    return result;
  }

  try {
    await adapter.start(active.slot, active.releaseId);
    const ready = await verifyReadiness(active, 'baseline-readiness');
    const smoke = ready.ok ? await verifyQuote(active, PUBLIC, 3, 'baseline-smoke') : ready;
    if (!smoke.ok) throw new Error('启动时稳定基线未通过验证。');
  } catch (failure) {
    await cleanup(active);
    throw failure;
  }
  record('baseline', 'success', '稳定基线正在承接流量。', active);
  return Object.freeze({ snapshot, deploy, rollback, reset, probe });
}
