import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createDockerAdapter } from '../runtime.mjs';
import { verifyRuntime } from './runtime-cases.mjs';

const run = promisify(execFile);
const adapter = await createDockerAdapter();
const owned = ['ps', '--all', '--quiet', '--filter', 'label=dev.release-recovery-lab.run=' + adapter.runId];
const listOwned = async () => (await run('docker', owned, { windowsHide: true, timeout: 10000 })).stdout.trim().split(/\s+/).filter(Boolean);

const evidence = await verifyRuntime('docker', {
  adapter,
  async beforeClose() { assert.equal((await listOwned()).length, 1, 'reset leaves one baseline test container'); },
  async afterClose() { assert.deepEqual(await listOwned(), [], 'all containers from the test run must be cleaned up'); },
});

const artifacts = [];
for (const release of ['stable', 'healthy', 'regression', 'unready']) {
  const { stdout } = await run('docker', ['image', 'inspect', 'release-recovery-lab:' + release], { windowsHide: true, timeout: 10000 });
  const [image] = JSON.parse(stdout);
  assert.equal(image.Config.Labels['dev.release-recovery-lab.release'], release);
  assert.ok(image.Config.Env.includes('RELEASE_ID=' + release));
  artifacts.push({ release, image: image.Id });
}
assert.equal(new Set(artifacts.map(item => item.image)).size, 4, 'every release must be a distinct artifact');
console.log(JSON.stringify({ ...evidence, artifacts, containersCleaned: true }, null, 2));
