import { createPreview } from './preview.mjs';

const byId = id => document.getElementById(id);
const board = byId('board');
const radios = [...document.querySelectorAll('input[name="scenario"]')];
const runtime = document.querySelector('meta[name="release-runtime"][content="local"]') !== null;
const requestedScenario = new URLSearchParams(location.search).get('scenario');
const slotLabels = { blue: '蓝槽', green: '绿槽' };
const phaseLabels = {
  ready: ['待命', 'stable', '选择一个场景，再发起发布。'],
  deploying: ['准备候选', 'running', '正在启动候选并检查，公开服务由在线槽位处理。'],
  verifying: ['切流验证', 'running', '正在通过公开入口校验三件商品报价。'],
  healthy: ['运行正常', 'stable', '已通过公开报价检查，可手动回滚到备用版本。'],
  reverted: ['已恢复', 'stable', '公开报价已恢复，回滚凭证可导出。'],
  rejected: ['候选被拒绝', 'error', '候选未上线。现有公开流量继续由原版本处理。'],
  error: ['操作异常', 'error', '查看操作记录中的错误，再重试或重置。'],
};
const checkLabels = {
  pending: ['—', '待检查'], running: ['·', '运行中'], passed: ['✓', '通过'], failed: ['×', '失败'], skipped: ['–', '跳过'],
};
const contexts = {
  readiness: '确认候选已接收请求',
  'candidate-smoke': '确认单件报价为 1,250 分',
  'public-smoke': '确认对外三件报价为 3,750 分',
  restore: '回切后再次验证公开报价',
};
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const initialChecks = [
  ['readiness', '候选就绪'], ['candidate-smoke', '候选计价'], ['public-smoke', '切流后计价'], ['restore', '恢复验证'],
].map(([key, name]) => ({ key, name, state: 'pending' }));

let engine;
let snapshot;
let currentProbe;
let command = '';
let probing = false;
let selection = radios.some(radio => radio.value === requestedScenario) ? requestedScenario : 'healthy';
let issuedRead = 0;
let appliedRead = 0;
let timelineKey = '';
let checksKey = '';

board.dataset.mode = runtime ? 'runtime' : 'preview';
radios.forEach(radio => { radio.checked = radio.value === selection; });

async function request(path, body) {
  const options = { cache: 'no-store' };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败（HTTP ${response.status}）`);
  return data;
}

const server = {
  snapshot: () => request('/api/state'),
  deploy: releaseId => request('/api/deploy', { releaseId }),
  rollback: () => request('/api/rollback', {}),
  reset: () => request('/api/reset', {}),
  probe: () => request('/api/probe'),
};

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function line(tag, text, key) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (key) node.className = key;
  return node;
}

function message(text, tone = '') {
  const node = byId('message');
  setText(node, text);
  node.dataset.tone = tone;
}

function slotName(slot, defaultName) {
  return slotLabels[slot] || (slot ? `${String(slot).toUpperCase()} 槽` : defaultName);
}

function renderSlots(data) {
  const { active, candidate, previous, phase } = data;
  const standby = [candidate, previous].find(record => record && record.slot !== active?.slot);
  const testing = standby && candidate?.slot === standby.slot;
  const standbyName = active?.slot === 'green' ? '蓝槽' : '绿槽';
  const activeCard = byId('active-card');
  activeCard.dataset.role = phase === 'verifying' ? 'testing' : 'active';
  setText(byId('active-slot'), slotName(active?.slot, '蓝槽'));
  setText(byId('active-version'), active?.version ?? '—');
  setText(byId('active-detail'), phase === 'verifying' ? '承接公开流量，等待报价核对' : phase === 'reverted' ? '已恢复公开报价' : '承接全部公开请求');
  byId('standby-card').dataset.role = testing ? 'testing' : standby ? 'warm' : 'cold';
  setText(byId('standby-slot'), slotName(standby?.slot, standbyName));
  setText(byId('standby-status'), testing ? '候选' : standby ? '可回滚' : '备用');
  setText(byId('standby-version'), standby?.version ?? '—');
  setText(byId('standby-detail'), testing ? '正在验证候选版本' : standby ? '保留上一版本，等待回切' : '无运行版本，可准备候选');
}

function renderEnvironment(mode) {
  const live = runtime;
  const modeBadge = byId('mode-label');
  const labels = { process: '本机进程', docker: '本机容器', preview: '浏览器演练' };
  modeBadge.dataset.live = String(live);
  setText(modeBadge.lastElementChild, labels[mode] ?? (live ? '本机演练' : '浏览器演练'));
  setText(byId('endpoint'), runtime ? 'GET /live/quote?items=3' : 'GET /quote?items=3');
  const notes = {
    process: '报价由本机子进程处理，槽位切换与返回值实时记录。',
    docker: '报价由本机容器处理，槽位切换与返回值实时记录。',
    preview: '此演练在浏览器内模拟槽位和响应。',
  };
  setText(byId('environment-footnote'), notes[mode] ?? '正在连接演练环境。');
}

function renderActions() {
  const busy = snapshot?.busy || Boolean(command);
  const alreadyActive = snapshot?.active?.releaseId === selection;
  const active = Boolean(snapshot);
  byId('scenarios').disabled = !active || busy;
  byId('deploy').disabled = !active || busy || alreadyActive;
  byId('rollback').disabled = !active || busy || !snapshot.previous;
  byId('reset').disabled = !active || busy;
  byId('probe').disabled = !active || probing;
  byId('download-proof').disabled = !active || !snapshot.events.length;
  setText(byId('action-state'), busy ? '操作进行中' : alreadyActive ? '选定版本已在线' : '从预设场景选择');
  setText(byId('probe'), probing ? '请求中…' : '请求报价');
}

function renderChecks(items, rollbackMs) {
  const summary = JSON.stringify(items);
  if (summary !== checksKey) {
    const rows = items.map(check => {
      const row = line('li', '', 'check');
      row.dataset.key = check.key;
      row.dataset.state = check.state;
      const [mark, stateName] = checkLabels[check.state] ?? checkLabels.pending;
      const icon = line('span', mark);
      icon.setAttribute('aria-hidden', 'true');
      const text = line('div');
      text.append(line('strong', check.name), line('small', check.detail || contexts[check.key]));
      row.append(icon, text, line('span', stateName));
      return row;
    });
    byId('checks').replaceChildren(...rows);
    checksKey = summary;
  }
  const passed = items.filter(check => check.state === 'passed').length;
  const count = items.some(check => check.state !== 'pending') ? `通过 ${passed} 项` : '等候发布';
  setText(byId('checks-summary'), count);
  byId('recovery').hidden = !Number.isFinite(rollbackMs);
  if (Number.isFinite(rollbackMs)) setText(byId('recovery-time'), `${rollbackMs} ms`);
}

function renderJournal(events) {
  const key = `${events.length}:${events.at(-1)?.sequence ?? 0}:${events.at(-1)?.time ?? 0}`;
  if (key === timelineKey) return;
  const rows = events.slice(-45).reverse().map(event => {
    const row = line('li', '', 'event');
    row.dataset.level = event.level;
    row.dataset.stage = event.stage;
    const time = line('time', Number.isFinite(event.time) ? clock.format(event.time) : '—');
    if (Number.isFinite(event.time)) time.dateTime = new Date(event.time).toISOString();
    const dot = line('i');
    dot.setAttribute('aria-hidden', 'true');
    const description = line('p', event.message);
    if (event.path) description.append(line('small', event.path));
    row.append(time, dot, description);
    return row;
  });
  byId('events').replaceChildren(...rows);
  byId('empty-events').hidden = events.length > 0;
  timelineKey = key;
}

function renderProbe() {
  const probe = byId('probe-result');
  if (!currentProbe) {
    probe.dataset.tone = 'muted';
    setText(byId('probe-value'), '尚未请求');
    return;
  }
  probe.dataset.tone = currentProbe.ok ? 'stable' : 'error';
  const status = Number.isInteger(currentProbe.status) ? `HTTP ${currentProbe.status}` : '请求失败';
  const details = [status, currentProbe.version && `v${currentProbe.version}`];
  if (Number.isSafeInteger(currentProbe.totalCents)) details.push(`${currentProbe.totalCents.toLocaleString('en-US')} 分`);
  if (Number.isFinite(currentProbe.elapsedMs)) details.push(`${currentProbe.elapsedMs} ms`);
  setText(byId('probe-value'), details.filter(Boolean).join(' · '));
}

function render(data) {
  snapshot = data;
  const { phase } = data;
  const [label, tone, guidance] = phaseLabels[phase] || phaseLabels.error;
  const phaseNode = byId('phase');
  board.dataset.phase = phase;
  const manual = phase === 'reverted' && data.events.some(event => event.runId === data.runId && event.stage === 'rollback-start');
  setText(phaseNode, phase === 'reverted' ? `已${manual ? '手动' : '自动'}回滚` : label);
  phaseNode.dataset.tone = tone;
  if (!command) message(guidance, tone === 'error' ? 'error' : '');
  renderEnvironment(data.mode);
  renderSlots(data);
  renderChecks(data.checks, data.rollbackMs);
  renderJournal(data.events);
  renderActions();
}

async function synchronize() {
  const read = ++issuedRead;
  const state = await engine.snapshot();
  if (read < appliedRead) return;
  appliedRead = read;
  render(state);
}

async function execute(action) {
  if (!engine || command || snapshot?.busy) return;
  command = action;
  message({ deploy: '正在发起发布，检查状态会即时更新。', rollback: '正在将流量切回上一版本。', reset: '正在恢复演练初始状态。' }[action]);
  renderActions();
  const poll = setInterval(() => { synchronize().catch(() => {}); }, 150);
  let issue;
  try {
    if (action === 'reset') currentProbe = undefined;
    const state = await engine[action](...(action === 'deploy' ? [selection] : []));
    appliedRead = ++issuedRead;
    render(state);
  } catch (error) {
    issue = error;
  } finally {
    clearInterval(poll);
    command = '';
    renderProbe();
    try { await synchronize(); } catch (error) { issue ??= error; }
    renderActions();
    if (issue) message(issue.message || '操作失败，请重新尝试。', 'error');
  }
}

async function probe() {
  if (!engine || probing) return;
  probing = true;
  renderActions();
  try {
    currentProbe = await engine.probe();
    await synchronize();
  } catch (error) {
    currentProbe = { ok: false };
    message(error.message || '无法请求报价。', 'error');
  } finally {
    probing = false;
    renderProbe();
    renderActions();
  }
}

function downloadProof() {
  if (!snapshot?.events.length) return;
  const proof = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    environment: snapshot.mode,
    expectedPublicQuote: { items: 3, status: 200, totalCents: 3750 },
    ...snapshot,
    manualProbe: currentProbe ?? null,
  };
  const file = new Blob([JSON.stringify(proof, null, 2) + '\n'], { type: 'application/json' });
  const href = URL.createObjectURL(file);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = `release-proof-${snapshot.mode}-${snapshot.runId}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

for (const radio of radios) radio.addEventListener('change', () => {
  selection = radio.value;
  const url = new URL(location.href);
  url.searchParams.set('scenario', selection);
  try { history.replaceState(null, '', url); } catch { /* Keep selection usable when history is unavailable. */ }
  renderActions();
});
for (const name of ['deploy', 'rollback', 'reset']) byId(name).addEventListener('click', () => execute(name));
byId('probe').addEventListener('click', probe);
byId('download-proof').addEventListener('click', downloadProof);

renderChecks(initialChecks, null);
renderEnvironment(runtime ? undefined : 'preview');

try {
  engine = runtime ? server : await createPreview();
  await synchronize();
} catch (error) {
  message(error.message || '无法连接演练环境。', 'error');
  byId('phase').dataset.tone = 'error';
  setText(byId('phase'), '无法连接');
}
