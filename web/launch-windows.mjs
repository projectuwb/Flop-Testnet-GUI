import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  readdirSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEPS_PREFIX = 'deps-v1-';
const required = ['qrcode', '@flop-labs/sdk', '@polkadot/api', '@polkadot/keyring', '@polkadot/util-crypto'];

function installed(directory) {
  return required.every(name => existsSync(join(directory, name, 'package.json')));
}

function localFolder(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function belongsTo(directory, path) {
  const child = relative(directory, path);
  return child && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

function linkTarget(app, path) {
  let target = readlinkSync(path);
  if (process.platform === 'win32' && target.startsWith('\\\\?\\')) {
    target = target.slice(4);
    if (target.startsWith('UNC\\')) target = '\\\\' + target.slice(4);
  }
  return resolve(app, target);
}

function installNodeModules(staging) {
  const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!existsSync(npm)) throw new Error('Install Node.js LTS with npm from nodejs.org, then open FLOP Console again.');
  console.log('Installing FLOP Console dependencies…');
  const install = spawnSync(process.execPath, [npm, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: staging, stdio: 'inherit', timeout: 5 * 60_000,
    env: { ...process.env, npm_config_cache: join(staging, '.npm-cache') },
  });
  if (install.error) throw install.error;
  if (install.status !== 0) throw new Error('The dependency install did not finish. Check the npm output, then open FLOP Console again.');
}

export function dependencyFolder(app, cache) {
  const stamp = createHash('sha256')
    .update(process.platform + ':' + process.arch + ':' + process.versions.node.split('.')[0] + '\n')
    .update(readFileSync(join(app, 'package-lock.json'))).digest('hex');
  return join(cache, DEPS_PREFIX + stamp);
}

export function prepareDependencies(app, cache, install = installNodeModules) {
  const inApp = join(app, 'node_modules');
  const local = localFolder(inApp);
  const target = local?.isSymbolicLink() ? linkTarget(app, inApp) : null;
  if (local && (!target || !belongsTo(cache, target))) {
    if (installed(inApp)) return null;
    throw new Error('This app folder has an incomplete dependency install. Extract a clean copy of FLOP Console.');
  }

  const stored = dependencyFolder(app, cache);
  const shared = join(stored, 'node_modules');
  mkdirSync(cache, { recursive: true });
  if (!installed(shared)) {
    if (existsSync(stored)) throw new Error('FLOP Console’s shared dependency folder is incomplete. Remove that dependency folder and open the app again.');
    const staging = mkdtempSync(join(cache, '.install-'));
    try {
      for (const file of ['package.json', 'package-lock.json']) {
        copyFileSync(join(app, file), join(staging, file));
      }
      install(staging);
      if (!installed(join(staging, 'node_modules'))) throw new Error('The dependency install is incomplete.');
      rmSync(join(staging, '.npm-cache'), { recursive: true, force: true });
      try {
        renameSync(staging, stored);
      } catch (error) {
        if (!installed(shared)) throw error;
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  if (target !== shared) {
    if (local) {
      if (process.platform === 'win32') rmdirSync(inApp);
      else unlinkSync(inApp);
    }
    try {
      symlinkSync(shared, inApp, 'junction');
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
      throw new Error('Windows could not link this folder to the shared dependencies. Extract FLOP Console to a local NTFS folder, such as Documents.');
    }
  }
  return stored;
}

export function pruneOlderDependencies(cache, keep = []) {
  for (const entry of readdirSync(cache, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(cache, entry.name);
    if (keep.includes(path)) continue;
    try {
      if (/^\.install-[a-z0-9]{6}$/i.test(entry.name)) {
        if (Date.now() - lstatSync(path).mtimeMs > 24 * 60 * 60_000) rmSync(path, { recursive: true, force: true });
        continue;
      }
      if (!/^deps-v1-[a-f0-9]{64}$/.test(entry.name)) continue;
      // Give a second launcher time to finish loading and detect the active server.
      if (Date.now() - lstatSync(path).mtimeMs < 60_000) continue;
      rmSync(path, { recursive: true, force: true });
    } catch {
      // Locked Windows files can be cleared on a later launch.
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    if (!process.env.LOCALAPPDATA) throw new Error('Windows did not provide a Local AppData folder for this user.');
    const cache = resolve(process.env.LOCALAPPDATA, 'FLOP Console', 'Dependencies');
    const app = dirname(fileURLToPath(import.meta.url));
    const stored = prepareDependencies(app, cache);
    const { startDashboard } = await import('./server.mjs');
    if (!process.argv.includes('--prepare-update')) {
      const server = startDashboard();
      if (stored && !process.send && !process.env.FLOP_DASHBOARD_PORT) {
        server.once('listening', () => pruneOlderDependencies(cache, [stored]));
      }
    }
  } catch (error) {
    console.error('FLOP Console: ' + error.message);
    process.exitCode = 1;
  }
}
