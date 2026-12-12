import { fork, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const feed = 'https://raw.githubusercontent.com/projectuwb/Flop-Testnet-GUI/flop-console-updates/console.json';
const updateTimeout = 8_000;
const maxDownload = 2 * 1024 * 1024;
const maxUnpacked = 5 * 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const releaseId = /^(?:bundled|[a-f0-9]{64})$/;
const appFile = /^web\/(?:[a-z][a-z0-9-]*\.mjs|package(?:-lock)?\.json|miners-seed\.json|public\/[a-z][a-z0-9.-]*\.(?:css|html|js|ico|png|svg))$/;
const requiredFiles = ['web/launch-windows.mjs', 'web/server.mjs', 'web/package.json',
  'web/package-lock.json', 'web/public/index.html', 'web/public/app.js'];
const reservedFile = /\/(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./i;

export function isAppFile(name) {
  return appFile.test(name) && !reservedFile.test(name) && !name.endsWith('.test.mjs');
}

export function decodeRelease(text) {
  const data = JSON.parse(text);
  if (data?.format !== 1 || typeof data.payload !== 'string' ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data.payload) || !/^[a-f0-9]{64}$/.test(data.sha256)) {
    throw new Error('The update format is invalid.');
  }
  const bytes = Buffer.from(data.payload, 'base64');
  if (digest(bytes) !== data.sha256) throw new Error('The update checksum did not match.');
  const { sequence, revision, files } = JSON.parse(gunzipSync(bytes, { maxOutputLength: maxUnpacked }));
  if (!Number.isSafeInteger(sequence) || sequence < 1 || !/^[a-f0-9]{40}$/.test(revision) ||
      !files || Array.isArray(files) || typeof files !== 'object' ||
      Object.entries(files).some(([file, value]) => !isAppFile(file) || typeof value !== 'string') ||
      requiredFiles.some(file => !Object.hasOwn(files, file))) {
    throw new Error('The update does not contain a valid Console release.');
  }
  return { id: data.sha256, sequence, revision, files };
}

async function downloadRelease(fetcher = fetch) {
  const response = await fetcher(feed, { redirect: 'error', credentials: 'omit',
    signal: AbortSignal.timeout(updateTimeout), headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' } });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('GitHub returned HTTP ' + response.status + '.');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxDownload) {
      await reader.cancel();
      throw new Error('The update exceeded the download limit.');
    }
    chunks.push(value);
  }
  return decodeRelease(Buffer.concat(chunks).toString('utf8'));
}

async function readJson(path) {
  try {
    return JSON.parse(await fs.readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeAtomically(root, file, contents) {
  const temporary = join(root, '.state-' + randomUUID());
  try {
    await fs.writeFile(temporary, contents, { flag: 'wx' });
    await fs.rename(temporary, join(root, file));
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function saveState(root, state) {
  return writeAtomically(root, 'state.json', JSON.stringify(state));
}

function versionDirectory(root, id) {
  if (!releaseId.test(id)) throw new Error('The saved Console version is invalid.');
  return join(root, 'Versions', id);
}

export async function stageFiles(root, release) {
  const destination = versionDirectory(root, release.id);
  const existing = await readJson(join(destination, 'release.json'));
  if (existing?.id === release.id && existing.sequence === release.sequence) return destination;
  const temporary = join(root, 'Versions', '.stage-' + randomUUID());
  try {
    await fs.mkdir(temporary, { recursive: true });
    for (const [file, contents] of Object.entries(release.files)) {
      if (!isAppFile(file)) throw new Error('The update contains an unexpected file.');
      const path = join(temporary, file);
      await fs.mkdir(dirname(path), { recursive: true });
      await fs.writeFile(path, Buffer.from(contents, 'base64'), { flag: 'wx' });
    }
    const { id, revision, sequence } = release;
    await fs.writeFile(join(temporary, 'release.json'), JSON.stringify({ id, revision, sequence }));
    await fs.rename(temporary, destination);
    return destination;
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

async function packagedFiles(source) {
  const files = {};
  for (const folder of ['web', 'web/public']) {
    for (const entry of await fs.readdir(join(source, folder), { withFileTypes: true })) {
      const file = folder + '/' + entry.name;
      if (entry.isFile() && isAppFile(file)) files[file] = (await fs.readFile(join(source, file))).toString('base64');
    }
  }
  if (requiredFiles.some(file => !Object.hasOwn(files, file))) throw new Error('Extract the entire FLOP Console ZIP before running the launcher.');
  return files;
}

async function cleanVersions(root, keep) {
  const versions = join(root, 'Versions');
  for (const entry of await fs.readdir(versions, { withFileTypes: true })) {
    if (!entry.isDirectory() || keep.includes(entry.name) ||
        !(releaseId.test(entry.name) || /^\.stage-[a-f0-9-]+$/.test(entry.name))) continue;
    await fs.rm(join(versions, entry.name), { recursive: true, force: true }).catch(() => {});
  }
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && /^\.state-[a-f0-9-]+$/.test(entry.name)) {
      await fs.rm(join(root, entry.name), { force: true }).catch(() => {});
    }
  }
}

function launchArgs(directory, ...flags) {
  return [join(directory, 'web', 'launch-windows.mjs'), ...flags];
}

async function prepare(directory) {
  const child = spawn(process.execPath, launchArgs(directory, '--prepare-update'), {
    cwd: directory, stdio: 'inherit', windowsHide: true,
  });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error('The new Console could not prepare its dependencies.');
}

async function start(directory, onExit) {
  const child = fork(launchArgs(directory)[0], [], {
    cwd: directory, execArgv: [], stdio: ['inherit', 'inherit', 'inherit', 'ipc'], windowsHide: true,
  });
  try {
    await new Promise((accept, reject) => {
      const timer = setTimeout(() => finish(new Error('The Console did not start in time.')), 30_000);
      const onMessage = message => {
        if (message?.type === 'ready') finish();
        if (message?.type === 'startup-error') finish(new Error(message.detail));
      };
      const onError = error => finish(error);
      const onEarlyExit = () => finish(new Error('The Console closed before it was ready.'));
      function finish(error) {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('error', onError);
        child.off('exit', onEarlyExit);
        if (error) reject(error);
        else accept();
      }
      child.on('message', onMessage);
      child.once('error', onError);
      child.once('exit', onEarlyExit);
    });
  } catch (error) {
    if (child.connected) child.disconnect();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const ended = once(child, 'exit');
      await Promise.race([ended, pause(2_000, undefined, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await ended;
    }
    throw error;
  }
  child.on('error', () => {});
  child.once('exit', () => onExit(child));
  return child;
}

async function makeShortcut(root) {
  if (process.platform !== 'win32') return;
  // The install path crosses into PowerShell through the environment, not through its script text.
  const script = "$ErrorActionPreference = 'Stop'; $desktop = [Environment]::GetFolderPath('DesktopDirectory'); " +
    "if (!$desktop) { exit 1 }; $shell = New-Object -ComObject WScript.Shell; " +
    "$link = $shell.CreateShortcut((Join-Path $desktop 'FLOP Console.lnk')); " +
    "$link.TargetPath = Join-Path $env:FLOP_UPDATER_INSTALL 'Open FLOP Console.cmd'; " +
    '$link.WorkingDirectory = $env:FLOP_UPDATER_INSTALL; $link.Save()';
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, FLOP_UPDATER_INSTALL: root }, stdio: 'ignore', windowsHide: true,
  });
  const deadline = setTimeout(() => child.kill(), 10_000);
  let status;
  try { [status] = await once(child, 'exit'); } finally { clearTimeout(deadline); }
  if (status !== 0) throw new Error('Windows did not create the desktop shortcut.');
}

function receiveLaunch(socket, token, onLaunch) {
  socket.setEncoding('utf8');
  socket.setTimeout(2000, () => socket.destroy());
  socket.on('error', () => {});
  let message = '';
  socket.on('data', chunk => {
    message += chunk;
    if (message.length > 80) socket.destroy();
    else if (message.endsWith('\n')) {
      if (message !== token + '\n') return socket.destroy();
      socket.end('ok\n');
      onLaunch();
    }
  });
}

async function notifyOwner(pipe, tokenFile) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const token = await fs.readFile(tokenFile, 'utf8');
      if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid launcher token.');
      await new Promise((accept, reject) => {
        const socket = createConnection(pipe, () => socket.write(token + '\n'));
        socket.setTimeout(1500, () => socket.destroy());
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('The existing launcher did not accept the request.')));
        socket.once('data', data => {
          if (data.toString() === 'ok\n') accept();
          socket.destroy();
        });
      });
      return;
    } catch (error) {
      if (attempt === 9) throw error;
      await pause(150);
    }
  }
}

export async function runUpdater({ root, source, pipe, fetcher = fetch, installShortcut = makeShortcut }) {
  await fs.mkdir(join(root, 'Versions'), { recursive: true });
  const tokenFile = join(root, 'launcher-token');
  const token = randomBytes(32).toString('hex');
  let ready = false;
  let runner;
  let busy;
  let shutdown = false;
  let managedState;

  const server = createServer(socket => ready ? receiveLaunch(socket, token, requestLaunch) : socket.destroy());
  server.listen(pipe);
  try {
    await once(server, 'listening');
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    console.log('Asking the running FLOP Console to open…');
    await notifyOwner(pipe, tokenFile);
    return;
  }

  const close = async () => {
    if (runner) {
      const child = runner;
      runner = null;
      if (child.exitCode !== null || child.signalCode !== null) return;
      const ended = once(child, 'exit');
      if (child.connected) child.send({ type: 'stop' });
      await ended;
    }
  };
  const cleanup = async () => {
    await cleanVersions(root, [managedState.current, managedState.previous]);
    const cache = join(root, '..', 'Dependencies');
    try { await fs.access(cache); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const entry = join(versionDirectory(root, managedState.current), 'web', 'launch-windows.mjs');
    const { dependencyFolder, pruneOlderDependencies } = await import(pathToFileURL(entry));
    const keep = [];
    for (const id of [managedState.current, managedState.previous].filter(Boolean)) {
      try { keep.push(dependencyFolder(join(versionDirectory(root, id), 'web'), cache)); } catch {}
    }
    pruneOlderDependencies(cache, keep);
  };
  const startVersion = async (id, prepared = false) => {
    const directory = versionDirectory(root, id);
    if (!prepared) await prepare(directory);
    if (shutdown) return;
    runner = await start(directory, child => {
      if (child !== runner) return;
      runner = null;
      if (!busy && !shutdown) {
        console.error('FLOP Console closed. Use the shortcut to start it again.');
        void stop();
      }
    });
  };

  async function launch() {
    const { current, previous } = managedState;
    const installed = await readJson(join(versionDirectory(root, current), 'release.json'));
    let release;
    console.log('Checking for updates (up to ' + updateTimeout / 1000 + ' seconds)…');
    try {
      release = await downloadRelease(fetcher);
      if (release.sequence <= installed.sequence) release = null;
      if (release) {
        console.log('Preparing FLOP Console update ' + release.revision.slice(0, 8) + '…');
        const directory = await stageFiles(root, release);
        await prepare(directory);
      }
    } catch (error) {
      console.log('Update unavailable. Using the installed Console. ' + error.message);
      release = null;
    }
    if (shutdown) return;

    if (release) {
      if (runner) console.log('Finishing the current Console work before restarting…');
      await close();
      if (shutdown) return;
      try {
        await startVersion(release.id, true);
        const next = { current: release.id, previous: current };
        await saveState(root, next);
        managedState = next;
      } catch (error) {
        await close();
        console.log('The update could not start. Restoring the previous Console. ' + error.message);
      }
    }
    if (!runner) {
      console.log('Starting the installed dashboard…');
      try {
        await startVersion(current);
      } catch (error) {
        if (!previous) throw error;
        console.log('The installed Console could not start. Trying the previous release. ' + error.message);
        await startVersion(previous);
        const next = { current: previous, previous: null };
        await saveState(root, next);
        managedState = next;
      }
    }
    if (!shutdown && runner?.connected) runner.send({ type: 'open' });
    await cleanup().catch(() => console.log('Some unused update files will be cleaned up on the next launch.'));
  }
  function requestLaunch() {
    if (!busy && !shutdown) {
      busy = launch().catch(error => {
        console.error('FLOP Console: ' + error.message);
        process.exitCode = 1;
        if (!runner) void stop();
      }).finally(() => { busy = null; });
    }
  }
  async function stop() {
    if (shutdown) return;
    shutdown = true;
    await busy;
    await close();
    server.close();
  }

  try {
    managedState = await readJson(join(root, 'state.json'));
    if (!managedState) {
      await stageFiles(root, { id: 'bundled', sequence: 0, revision: 'bundled', files: await packagedFiles(source) });
      await saveState(root, { current: 'bundled', previous: null });
      managedState = { current: 'bundled', previous: null };
    }
    if (source && resolve(source).toLowerCase() !== resolve(root).toLowerCase()) {
      console.log('Installing the FLOP Console shortcut…');
      for (const file of ['Open FLOP Console.cmd', 'windows-updater.mjs']) {
        await writeAtomically(root, file, await fs.readFile(join(source, file)));
      }
      await installShortcut(root).catch(() =>
        console.log('Open the installed launcher at ' + join(root, 'Open FLOP Console.cmd') + '.'));
    }
    versionDirectory(root, managedState.current);
    if (managedState.previous) versionDirectory(root, managedState.previous);
    await cleanVersions(root, [managedState.current, managedState.previous]);
    await fs.writeFile(tokenFile, token, { mode: 0o600 });
    ready = true;
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void stop());
    requestLaunch();
  } catch (error) {
    server.close();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (!process.env.LOCALAPPDATA) throw new Error('Windows did not provide a Local AppData folder.');
    const root = resolve(process.env.LOCALAPPDATA, 'FLOP Console', 'Launcher');
    const pipe = '\\\\.\\pipe\\flop-console-' + digest(root.toLowerCase()).slice(0, 24);
    await runUpdater({ root, source: dirname(fileURLToPath(import.meta.url)), pipe });
  } catch (error) {
    console.error('FLOP Console: ' + error.message);
    process.exitCode = 1;
  }
}
