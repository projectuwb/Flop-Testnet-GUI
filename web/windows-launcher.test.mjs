import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { dependencyFolder } from './launch-windows.mjs';

test('the installed Windows CMD opens the real dashboard when GitHub cannot be reached', {
  skip: process.platform !== 'win32', timeout: 60_000,
}, async () => {
  const source = fileURLToPath(new URL('..', import.meta.url));
  const temporary = await mkdtemp(join(tmpdir(), 'FLOP shortcut '));
  const appData = join(temporary, 'Local');
  const root = join(appData, 'FLOP Console', 'Launcher');
  const program = join(root, 'Versions', 'bundled');
  const app = join(program, 'web');
  const wallet = join(temporary, '.flop-dashboard');
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  let launcher;
  try {
    await mkdir(wallet, { recursive: true });
    await cp(join(source, 'web'), app, {
      recursive: true, filter: path => !path.endsWith('node_modules'),
    });
    for (const file of ['Open FLOP Console.cmd', 'windows-updater.mjs']) {
      await copyFile(join(source, file), join(root, file));
    }
    const dependencies = dependencyFolder(app, join(appData, 'FLOP Console', 'Dependencies'));
    await mkdir(dependencies, { recursive: true });
    await symlink(join(source, 'web', 'node_modules'), join(dependencies, 'node_modules'), 'junction');
    await writeFile(join(program, 'release.json'), JSON.stringify({ id: 'bundled', sequence: 0 }));
    await writeFile(join(root, 'state.json'), JSON.stringify({ current: 'bundled', previous: null }));
    const proxy = 'http://127.0.0.1:1';
    launcher = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'call', '"' + join(root, 'Open FLOP Console.cmd') + '"'], {
      cwd: dirname(root), windowsVerbatimArguments: true, windowsHide: true,
      env: { ...process.env, LOCALAPPDATA: appData, FLOP_DASHBOARD_HOME: wallet, FLOP_DASHBOARD_PORT: String(port),
        FLOP_DASHBOARD_NO_OPEN: '1',
        HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    launcher.stdout.on('data', data => { output += data; });
    launcher.stderr.on('data', data => { output += data; });
    let address;
    for (let i = 0; i < 150 && launcher.exitCode === null; i++) {
      address = /Open on this laptop: (http:\/\/127\.0\.0\.1:\d+\/#access=[\w-]+)/.exec(output)?.[1];
      if (address) break;
      await pause(200);
    }
    assert.match(output, /Opening FLOP Console/);
    assert.match(output, /Update unavailable/);
    assert.ok(address, output);
    const response = await fetch(address, { signal: AbortSignal.timeout(5_000) });
    assert.match(await response.text(), /<title>FLOP Console<\/title>/);
  } finally {
    if (launcher?.pid && launcher.exitCode === null && launcher.signalCode === null) {
      const exited = once(launcher, 'exit');
      const cleanup = spawnSync('taskkill.exe', ['/t', '/f', '/pid', String(launcher.pid)], {
        stdio: 'ignore', windowsHide: true, timeout: 5_000,
      });
      if (cleanup.status !== 0) launcher.kill();
      await Promise.race([exited, pause(5_000, undefined, { ref: false })]);
      launcher.stdout.destroy();
      launcher.stderr.destroy();
      launcher.unref();
    }
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
  }
});
