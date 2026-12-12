import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { decodeRelease, stageFiles } from '../windows-updater.mjs';

const base64 = value => Buffer.from(value).toString('base64');
function fileList(launcher) {
  return {
    'web/launch-windows.mjs': base64(launcher),
    'web/server.mjs': base64(''),
    'web/package.json': base64('{}'),
    'web/package-lock.json': base64('{}'),
    'web/public/index.html': base64('<!DOCTYPE html>'),
    'web/public/app.js': base64(''),
  };
}
function release(sequence, files) {
  const compressed = gzipSync(JSON.stringify({ sequence, revision: 'a'.repeat(40), files }));
  return { format: 1, sha256: createHash('sha256').update(compressed).digest('hex'),
    payload: compressed.toString('base64') };
}

test('the updater verifies the digest and confines packages to the program directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flop-updater-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = fileList('console.log("app");');
  const good = release(1, files);
  assert.throws(() => decodeRelease(JSON.stringify({ ...good, sha256: 'b'.repeat(64) })), /checksum/);
  for (const path of ['web/../../dashboard.json', 'web/node_modules/file.mjs', 'web/public/con.js', 'wallet.json']) {
    const invalid = release(1, { ...files, [path]: base64('canary') });
    assert.throws(() => decodeRelease(JSON.stringify(invalid)), /valid Console release/);
  }
  const unpacked = decodeRelease(JSON.stringify(good));
  const program = await stageFiles(root, unpacked);
  assert.equal(await readFile(join(program, 'web', 'launch-windows.mjs'), 'utf8'), 'console.log("app");');
  assert.deepEqual(await readdir(join(root, 'Versions')), [unpacked.id]);
});

function launcher(label, startupFails = false) {
  return `
    import { appendFileSync } from 'node:fs';
    const record = phase => appendFileSync(process.env.FLOP_TEST_WORKFLOW_LOG, '${label} ' + phase + '\\n');
    if (process.argv.includes('--prepare-update')) process.exit(0);
    record('start');
    if (${startupFails}) process.exit(2);
    process.send({ type: 'ready' });
    process.on('message', message => {
      if (message.type === 'open') record('open');
      if (message.type === 'stop') { record('stop'); process.disconnect(); }
    });
  `;
}

async function until(check) {
  for (let i = 0; i < 120; i++) {
    if (await check()) return;
    await pause(50);
  }
  assert.fail('The launcher did not reach the expected state.');
}

test('a second click updates the running app, rolls back a failed start, and cleans old versions', async t => {
  const home = await mkdtemp(join(tmpdir(), 'flop-updater-'));
  const root = join(home, 'Launcher');
  const source = join(home, 'Source');
  const wallet = join(home, 'dashboard.json');
  const log = join(home, 'workflow.log');
  const offer = join(home, 'console.json');
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\flop-test-' + home.split(/[\\/]/).at(-1) : join(home, 'run.sock');
  await mkdir(join(source, 'web', 'public'), { recursive: true });
  for (const [file, encoded] of Object.entries(fileList(launcher('original')))) {
    await writeFile(join(source, file), Buffer.from(encoded, 'base64'));
  }
  for (const file of ['Open FLOP Console.cmd', 'windows-updater.mjs']) await writeFile(join(source, file), '');
  await writeFile(wallet, 'wallet-data-canary');
  await writeFile(log, '');
  const entry = new URL('../windows-updater.mjs', import.meta.url).href;
  const snippet = `
    import { readFile } from 'node:fs/promises';
    import { runUpdater } from ${JSON.stringify(entry)};
    const [root, source, pipe, offer] = process.argv.slice(1);
    await runUpdater({ root, source, pipe, installShortcut: async () => {},
      fetcher: async () => new Response(await readFile(offer)) });
  `;
  const click = () => spawn(process.execPath, ['--input-type=module', '-e', snippet, root, source, pipe, offer], {
    env: { ...process.env, FLOP_TEST_WORKFLOW_LOG: log, FLOP_DASHBOARD_HOME: home, FLOP_DASHBOARD_PORT: '18880' }, stdio: 'ignore',
  });
  const lines = () => readFile(log, 'utf8');
  const good = release(1, fileList(launcher('first')));
  const bad = release(2, fileList(launcher('broken', true)));
  const next = release(3, fileList(launcher('second')));
  await writeFile(offer, JSON.stringify(good));
  let owner = click();
  let ownerExited = once(owner, 'exit');
  t.after(async () => {
    owner.kill();
    await ownerExited;
    await rm(home, { recursive: true, force: true });
  });
  await until(async () => (await lines()).includes('first open'));
  await rm(offer);
  assert.deepEqual(await once(click(), 'exit'), [0, null]);
  await until(async () => (await lines()).endsWith('first start\nfirst open\nfirst open\n'));
  await writeFile(offer, JSON.stringify(bad));
  assert.deepEqual(await once(click(), 'exit'), [0, null]);
  await until(async () => (await lines()).includes('first stop\nbroken start\nfirst start\nfirst open'));
  await until(async () => !(await readdir(join(root, 'Versions'))).includes(bad.sha256));
  await writeFile(offer, JSON.stringify(next));
  assert.deepEqual(await once(click(), 'exit'), [0, null]);
  await until(async () => (await lines()).endsWith('second start\nsecond open\n'));
  await until(async () => (await readdir(join(root, 'Versions'))).length === 2);
  const state = JSON.parse(await readFile(join(root, 'state.json'), 'utf8'));
  assert.deepEqual(state, { current: next.sha256, previous: good.sha256 });

  owner.kill();
  await ownerExited;
  if (process.platform !== 'win32') await rm(pipe, { force: true });
  await writeFile(join(source, 'windows-updater.mjs'), 'repaired launcher');
  await rm(offer);
  await writeFile(log, '');
  owner = click();
  ownerExited = once(owner, 'exit');
  await until(async () => (await lines()).includes('second open'));
  assert.equal(await readFile(join(root, 'windows-updater.mjs'), 'utf8'), 'repaired launcher');
  assert.deepEqual(JSON.parse(await readFile(join(root, 'state.json'), 'utf8')), state);
  assert.equal(await readFile(wallet, 'utf8'), 'wallet-data-canary');
});
