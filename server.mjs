import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine } from './engine.mjs';
import { createDockerAdapter, createProcessAdapter, requestRelease } from './runtime.mjs';

const loopback = '127.0.0.1';
const maxBody = 1024;
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ...['app', 'engine', 'preview'].map(name => [`/${name}.mjs`, [`${name}.mjs`, 'text/javascript; charset=utf-8']]),
]);
const commandStatus = new Map([
  ['BUSY', 409], ['UNKNOWN_RELEASE', 400], ['ALREADY_ACTIVE', 409], ['NO_PREVIOUS', 409],
]);
const commonHeaders = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
};

function errorWithStatus(status, message) {
  const error = new Error(message);
  error.httpStatus = status;
  return error;
}

function send(response, status, body, headers = {}) {
  if (response.destroyed) return;
  const values = { 'Content-Type': 'application/json; charset=utf-8', ...commonHeaders, ...headers };
  for (const [name, value] of Object.entries(values)) response.setHeader(name, value);
  response.statusCode = status;
  response.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(request, optional = false) {
  if (Number(request.headers['content-length']) > maxBody) throw errorWithStatus(413, '请求内容太长。');
  return new Promise((complete, fail) => {
    let bytes = 0;
    const chunks = [];
    const onError = error => fail(error);
    const onData = chunk => {
      bytes += chunk.length;
      if (bytes > maxBody) {
        chunks.length = 0;
        fail(errorWithStatus(413, '请求内容太长。'));
        request.off('data', onData);
        request.resume();
        return;
      }
      chunks.push(chunk);
    };
    request.on('data', onData);
    request.once('error', onError);
    request.once('end', () => {
      request.off('error', onError);
      if (bytes > maxBody) return;
      if (!bytes && optional) return complete({});
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return fail(errorWithStatus(415, '请求必须为 JSON。'));
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return fail(errorWithStatus(400, 'JSON 请求格式无效。')); }
      if (!body || Object.getPrototypeOf(body) !== Object.prototype) return fail(errorWithStatus(400, '请求必须是 JSON 对象。'));
      complete(body);
    });
  });
}

function validateHost(request, port) {
  const hosts = [`${loopback}:${port}`, `localhost:${port}`];
  const { host, origin } = request.headers;
  if (!hosts.includes(host) || (origin !== undefined && origin !== `http://${host}`)) {
    throw errorWithStatus(403, '只接受来自本机页面的请求。');
  }
  if (!request.url?.startsWith('/') || request.url.startsWith('//')) throw errorWithStatus(400, '请求路径无效。');
}

async function route(request, response, { port, engine, adapter, mode }) {
  validateHost(request, port);
  const url = new URL(request.url, `http://${loopback}:${port}`);
  const method = request.method;
  const location = url.pathname;

  if (staticFiles.has(location) && method === 'GET') {
    const [filename, type] = staticFiles.get(location);
    let bytes;
    try { bytes = await readFile(new URL(filename, import.meta.url)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw errorWithStatus(404, '找不到指定文件。');
    }
    if (filename === 'index.html') {
      const html = bytes.toString('utf8');
      bytes = Buffer.from(html.replace('<head>', '<head>\n  <meta name="release-runtime" content="local">'));
    }
    return send(response, 200, bytes, { 'Content-Type': type });
  }

  if (method === 'GET' && location === '/api/state') return send(response, 200, engine.snapshot());
  if (method === 'GET' && location === '/api/probe') return send(response, 200, await engine.probe());
  if (method === 'GET' && location === '/live/quote') {
    if (!['?items=1', '?items=3'].includes(url.search)) throw errorWithStatus(400, '只允许查询一件或三件商品。');
    const active = engine.snapshot().active;
    if (!active) throw errorWithStatus(503, '当前没有正在服务的版本。');
    const result = await adapter.request(active.slot, `/quote${url.search}`);
    return send(response, result.status, { ...result, slot: active.slot, releaseId: active.releaseId, mode }, {
      'X-Release-Version': result.version, 'X-Backend-Slot': active.slot,
    });
  }

  if (['/api/deploy', '/api/rollback', '/api/reset'].includes(location)) {
    if (method !== 'POST') return send(response, 405, { error: '此操作需要 POST 请求。' }, { Allow: 'POST' });
    const deploy = location === '/api/deploy';
    const body = await readBody(request, !deploy);
    const keys = Object.keys(body);
    if (deploy) {
      if (keys.length !== 1 || keys[0] !== 'releaseId' || typeof body.releaseId !== 'string') {
        throw errorWithStatus(400, '请求只接受一个字符串 releaseId。');
      }
      return send(response, 200, await engine.deploy(body.releaseId));
    }
    if (keys.length) throw errorWithStatus(400, '此操作无需其他参数。');
    return send(response, 200, await (location.endsWith('/rollback') ? engine.rollback() : engine.reset()));
  }

  if (staticFiles.has(location) || ['/api/state', '/api/probe', '/live/quote'].includes(location)) {
    return send(response, 405, { error: '此路径只支持 GET 请求。' }, { Allow: 'GET' });
  }
  return send(response, 404, { error: '找不到指定路径。' });
}

export async function startLab({ runtime = 'process', port = 0, adapter } = {}) {
  if (!['docker', 'process'].includes(runtime)) throw new Error('运行方式必须是 process 或 docker。');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口必须是 0 到 65535 之间的整数。');
  adapter ??= runtime === 'docker' ? await createDockerAdapter() : createProcessAdapter();
  try {
    const mode = adapter.mode ?? runtime;
    const context = { port, adapter, mode };
    const engine = await createEngine({ ...adapter, requestPublic(path) {
      if (path !== '/quote?items=1' && path !== '/quote?items=3') throw new Error('公开探针仅支持计价请求。');
      return requestRelease(context.port, `/live${path}`);
    } }, { mode });
    context.engine = engine;
    const server = createServer({ requestTimeout: 8000, headersTimeout: 5000 }, (request, response) => {
      route(request, response, context).catch(error => {
        const status = error.httpStatus ?? commandStatus.get(error.code) ?? 500;
        const message = status >= 500 && !error.httpStatus ? '运行环境暂时未能执行该操作。' : error.message;
        send(response, status, { error: message }, status === 413 ? { Connection: 'close' } : {});
      });
    });
    await new Promise((accept, reject) => {
      server.once('error', reject);
      server.listen(port, loopback, () => {
        server.off('error', reject);
        accept();
      });
    });
    context.port = server.address().port;
    let shuttingDown;
    const close = () => {
      shuttingDown ??= Promise.all([
        new Promise((accept, reject) => server.close(error => error ? reject(error) : accept())), adapter.close(),
      ]);
      server.closeAllConnections();
      return shuttingDown;
    };
    return { url: `http://${loopback}:${context.port}`, server, close };
  } catch (error) {
    try { await adapter.close(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], '启动演练台失败，后端清理也未完成。'); }
    throw error;
  }
}

function cliOptions(args) {
  const options = { port: 8787, runtime: 'process' };
  for (const arg of args) {
    if (arg.startsWith('--runtime=')) options.runtime = arg.slice(10);
    else if (/^--port=\d+$/.test(arg)) options.port = Number(arg.slice(7));
    else throw new Error(`不支持的选项 ${arg}。可以使用 --runtime=process|docker 和 --port=8787。`);
  }
  return options;
}

async function cli() {
  const options = cliOptions(process.argv.slice(2));
  const lab = await startLab(options);
  console.log(`${options.runtime === 'docker' ? 'Docker 容器' : 'Node 子进程'} · ${lab.url}`);
  const shutdown = async () => {
    try { await lab.close(); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch(error => { console.error(error.message); process.exitCode = 1; });
}
