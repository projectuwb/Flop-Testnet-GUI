import { spawn } from 'node:child_process';
import { win32 } from 'node:path';

const powershell = win32.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const START_TIMEOUT = 30_000;
const RETRY_DELAY = 60_000;

export function awakeCommand(parentId) {
  const program = `
$ErrorActionPreference = 'Stop'
$parent = [System.Diagnostics.Process]::GetProcessById(${parentId})
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class FlopPowerState {
  [DllImport("kernel32.dll")]
  public static extern uint SetThreadExecutionState(uint flags);
}
'@
try {
  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED. Windows still manages the display.
  if ([FlopPowerState]::SetThreadExecutionState([uint32]2147483649) -eq 0) {
    throw 'Windows refused the system wake request.'
  }
  [Console]::WriteLine('ready')
  $parent.WaitForExit()
} finally {
  [void][FlopPowerState]::SetThreadExecutionState([uint32]2147483648)
  $parent.Dispose()
}
`;
  return Buffer.from(program, 'utf16le').toString('base64');
}

export class WindowsAwake {
  constructor({ supported = process.platform === 'win32', launch = spawn } = {}) {
    this.supported = supported;
    this.launch = launch;
    this.status = 'idle';
    this.wanted = false;
  }

  setWanted(wanted) {
    wanted = this.supported && wanted;
    if (this.wanted === wanted && (!wanted || this.status !== 'failed' || Date.now() < this.retryAt)) return;
    this.wanted = wanted;
    if (!wanted) {
      clearTimeout(this.startupTimer);
      const child = this.child;
      this.child = null;
      this.status = 'idle';
      child?.kill();
      return;
    }

    this.status = 'starting';
    const child = this.launch(powershell, [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', awakeCommand(process.pid),
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.child = child;
    let output = '';
    child.stdout.on('data', chunk => {
      if (this.child !== child) return;
      output = (output + chunk).slice(-128);
      if (output.includes('ready')) {
        clearTimeout(this.startupTimer);
        this.status = 'active';
      }
    });
    const fail = () => {
      if (this.child !== child) return;
      clearTimeout(this.startupTimer);
      this.child = null;
      this.status = 'failed';
      this.retryAt = Date.now() + RETRY_DELAY;
    };
    child.once('error', fail);
    child.once('exit', fail);
    this.startupTimer = setTimeout(() => {
      fail();
      child.kill();
    }, START_TIMEOUT);
    this.startupTimer.unref();
  }
}
