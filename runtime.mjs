import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PROFILES } from './service.mjs';

const worker = fileURLToPath(new URL('./service.mjs', import.meta.url));
const project = fileURLToPath(new URL('./', import.meta.url));
const execute = promisify(execFile);
const slots = new Set(['blue', 'green']);
const probes = new Set(['/ready', '/quote?items=1', '/quote?items=3']);

function validate(slot, releaseId) {
  if (!slots.has(slot)) throw new Error('槽位必须是 blue 或 green。');
  if (releaseId !== undefined && !Object.hasOwn(PROFILES, releaseId)) throw new Error('服务版本不在演练清单内。');
}

export async function requestRelease(port, path) {
  const started = performance.now();
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'error', signal: AbortSignal.timeout(2300) });
    const body = await response.json();
    return {
      status: response.status,
      version: typeof body.version === 'string' ? body.version : '',
      totalCents: Number.isInteger(body.totalCents) ? body.totalCents : null,
      ready: body.ready === true,
      error: typeof body.error === 'string' ? body.error : null,
      elapsedMs: Math.round((performance.now() - started) * 10) / 10,
    };
  } catch {
    return { status: 502, version: '', totalCents: null, ready: false, error: '无法连接到后端服务。', elapsedMs: Math.round(performance.now() - started) };
  }
}

function buildAdapter(mode, launch) {
  const running = new Map();
  let closing = false;
  let closePromise;

  async function stop(slot) {
    validate(slot);
    const entry = running.get(slot);
    if (!entry) return;
    entry.stopping ??= entry.started.then(handle => handle.stop(), () => {});
    await entry.stopping;
    if (running.get(slot) === entry) running.delete(slot);
  }

  return {
    mode,
    async start(slot, releaseId) {
      validate(slot, releaseId);
      if (closing) throw new Error('后端运行环境正在关闭。');
      if (running.has(slot)) throw new Error(`槽位 ${slot} 已使用。`);
      const entry = { started: launch(slot, releaseId) };
      running.set(slot, entry);
      try { await entry.started; }
      catch (error) {
        if (running.get(slot) === entry) running.delete(slot);
        throw error;
      }
    },
    stop,
    async request(slot, path) {
      validate(slot);
      if (!probes.has(path)) throw new Error('该探针不在允许的路径清单内。');
      const entry = running.get(slot);
      if (!entry || entry.stopping) return { status: 502, version: '', totalCents: null, ready: false, elapsedMs: 0, error: '后端槽位没有运行。' };
      const instance = await entry.started;
      return requestRelease(instance.port, path);
    },
    async close() {
      closing = true;
      closePromise ??= Promise.allSettled([...running.keys()].map(stop)).then(results => {
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      });
      await closePromise;
    },
  };
}

async function killChild(child) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  let onExit;
  const exited = new Promise(resolve => { onExit = resolve; child.once('exit', resolve); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 1800);
  timer.unref();
  try {
    if (child.connected) child.disconnect();
    else child.kill('SIGTERM');
    await exited;
  } finally {
    clearTimeout(timer);
    child.off('exit', onExit);
  }
}

async function launchProcess(_slot, releaseId) {
  const child = fork(worker, [], {
    env: { ...process.env, RELEASE_ID: releaseId, RELEASE_IN_CONTAINER: '0' },
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  try {
    const port = await new Promise((resolve, reject) => {
      const complete = (error, result) => {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('exit', onExit);
        if (error) reject(error);
        else resolve(result);
      };
      const onMessage = message => {
        if (Number.isInteger(message?.port) && message.port >= 1 && message.port <= 65535) complete(null, message.port);
      };
      const onExit = code => complete(new Error(`本地版本进程启动失败（退出码 ${code ?? '信号'}）。`));
      const timer = setTimeout(() => complete(new Error('本地版本进程启动超时。')), 5500);
      child.on('message', onMessage);
      child.once('exit', onExit);
      // Keep the error listener after startup so an asynchronous child error cannot crash the host.
      child.on('error', error => complete(error));
    });
    return { port, stop: () => killChild(child) };
  } catch (error) {
    await killChild(child);
    throw error;
  }
}

export function createProcessAdapter() {
  return buildAdapter('process', launchProcess);
}

async function docker(args, timeout = 18000) {
  try {
    const { stdout } = await execute('docker', args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024 });
    return stdout.trim();
  } catch (error) {
    const diagnostic = String(error.stderr ?? '').trim().split(/\r?\n/).at(-1) || error.message;
    const failure = new Error(`Docker ${args[0]} 操作失败：${diagnostic}`);
    failure.diagnostic = diagnostic;
    throw failure;
  }
}

async function localDocker() {
  let host = process.env.DOCKER_CONTEXT ? '' : process.env.DOCKER_HOST;
  if (!host) host = await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (!/^(?:unix|npipe):\/\//.test(host)) throw new Error('Docker 演练需要使用本机 Docker 引擎。');
  const platform = await docker(['info', '--format', '{{.OSType}}']);
  if (platform !== 'linux') throw new Error('Docker 演练使用 Linux 容器。');
}

async function removeContainer(name) {
  try { await docker(['rm', '-f', name]); }
  catch (error) {
    if (!error.diagnostic?.includes('No such container')) throw error;
  }
}

export async function createDockerAdapter() {
  await localDocker();
  const runId = randomUUID().replaceAll('-', '');
  const images = new Map();
  const releaseImage = releaseId => {
    if (!images.has(releaseId)) {
      const built = docker(['build', '--quiet', '--build-arg', `RELEASE_ID=${releaseId}`,
        '--tag', `release-recovery-lab:${releaseId}`, project], 180000).then(id => {
        if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error('Docker 未返回可验证的镜像 ID。');
        return id;
      }).catch(error => {
        images.delete(releaseId);
        throw error;
      });
      images.set(releaseId, built);
    }
    return images.get(releaseId);
  };
  const adapter = buildAdapter('docker', async (slot, releaseId) => {
    const image = await releaseImage(releaseId);
    const name = `release-recovery-lab-${runId}-${slot}`;
    try {
      await docker(['run', '--detach', '--name', name, '--pull=never', '--init', '--read-only',
        '--cap-drop=ALL', '--security-opt=no-new-privileges:true', '--memory=160m', '--pids-limit=64',
        '--label', `dev.release-recovery-lab.run=${runId}`, '--label', `dev.release-recovery-lab.slot=${slot}`,
        '--publish', '127.0.0.1::3000/tcp', image]);
      const address = await docker(['port', name, '3000/tcp']);
      const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(address)?.[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无法确定容器的本机端口。');

      // HTTP 503 also proves the worker is listening. Readiness itself is a deployment gate.
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if ((await requestRelease(port, '/ready')).status !== 502) return { port, stop: () => removeContainer(name) };
        await delay(120);
      }
      throw new Error('容器启动后未应答本机探针。');
    } catch (error) {
      try { await removeContainer(name); }
      catch (cleanup) { throw new AggregateError([error, cleanup], `容器 ${name} 启动失败并且清理受阻。`); }
      throw error;
    }
  });
  return Object.assign(adapter, { runId });
}
