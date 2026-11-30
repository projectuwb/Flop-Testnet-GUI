const el = id => document.getElementById(id);
const show = (id, visible) => { el(id).hidden = !visible; };
const text = (id, value) => { if (el(id).textContent !== value) el(id).textContent = value; };
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const number = new Intl.NumberFormat();
const fragment = new URLSearchParams(location.hash.slice(1));
let token = fragment.get('access') || sessionStorage.getItem('flop-access');
let lifetime = false;
let snapshot, busy = false, wallet;
let reviewedBackup, previousSteps;
let connected = false, lastContact, connectionIssue;
let manualCheckBusy = false, lastManualCheck;
const onLaptop = location.hostname === '127.0.0.1' || location.hostname === 'localhost';

if (fragment.has('access') || fragment.has('pair')) history.replaceState(null, '', location.pathname);
if (token) sessionStorage.setItem('flop-access', token);

async function api(path, body) {
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch('/api/' + path, {
      headers,
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: body === undefined && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(7500) : undefined,
      cache: 'no-store',
    });
  } catch (error) {
    throw Object.assign(new Error(error.name === 'TimeoutError' ? 'The dashboard request timed out.' : 'The dashboard server did not respond.'), {
      code: error.name === 'TimeoutError' ? 'DASHBOARD_TIMEOUT' : 'DASHBOARD_UNREACHABLE',
    });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !Object.keys(data).length) {
    throw Object.assign(new Error(data.error || 'The laptop returned an unexpected response.'), {
      code: response.status === 401 ? 'DASHBOARD_SESSION_EXPIRED' : 'DASHBOARD_HTTP_' + response.status,
    });
  }
  return data;
}

function showError(message) {
  text('notice', message);
  show('notice', true);
}

function disconnected(error) {
  connected = false;
  connectionIssue = error.code || 'DASHBOARD_UNEXPECTED_ERROR';
  text('connection', 'Disconnected');
  el('connection').className = 'badge bad';
  if (connectionIssue === 'DASHBOARD_SESSION_EXPIRED') {
    showError(onLaptop
      ? 'This tab’s launcher session has expired. Switch to the tab opened by Open FLOP Console.cmd.'
      : 'This phone session has expired. Create a new pairing QR on the laptop.');
  } else if (['DASHBOARD_UNREACHABLE', 'DASHBOARD_TIMEOUT'].includes(connectionIssue)) {
    const lead = connectionIssue === 'DASHBOARD_TIMEOUT' ? 'The local dashboard is taking too long to reply.' : 'The browser can’t reach the local dashboard service.';
    showError(onLaptop
      ? lead + ' Open FLOP Console.cmd and leave its window running. You can minimize it.'
      : 'The phone can’t reach the laptop dashboard. Check Tailscale and that the laptop’s FLOP Console launcher is running.');
  } else {
    showError(error.message + ' (' + connectionIssue + ')');
  }
  el('notice').dataset.disconnect = 'true';
  render();
  el('copy-diagnostics').disabled = false;
}

const stepLabels = { waiting: 'Waiting', working: 'In progress', done: 'Done', failed: 'Failed', skipped: 'Skipped' };

function renderProgress(state) {
  const summary = state.issue || (state.started ? state.status : 'Start the runner to see what each step does.');
  text('progress-description', summary);
  el('copy-diagnostics').disabled = false;
  const serialized = JSON.stringify(state.steps);
  if (previousSteps === serialized) return;
  previousSteps = serialized;
  el('steps').replaceChildren(...state.steps.map(step => {
    const item = document.createElement('li');
    const dot = document.createElement('span');
    dot.className = 'step-dot ' + step.state;
    dot.setAttribute('aria-hidden', 'true');
    const heading = document.createElement('strong');
    heading.textContent = step.label;
    const detail = document.createElement('span');
    detail.className = 'step-detail';
    detail.textContent = stepLabels[step.state] + (step.detail ? ' · ' + step.detail : '');
    item.append(dot, heading, detail);
    return item;
  }));
}

function downloadJson(filename, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function events(items) {
  const list = el('events');
  list.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'Activity will appear when you start a run.';
    list.append(empty);
    return;
  }
  for (const event of items.slice(0, 10)) {
    const line = document.createElement('li');
    const label = document.createElement('span');
    label.className = 'event-message ' + event.level;
    label.textContent = event.message;
    if (event.tx) {
      const link = document.createElement('a');
      link.href = 'https://testnet.flopscan.io/transactions/' + encodeURIComponent(event.tx);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'View transaction';
      label.append(' ', link);
    }
    const when = document.createElement('time');
    when.dateTime = new Date(event.time).toISOString();
    when.textContent = time.format(event.time);
    line.append(label, when);
    list.append(line);
  }
}

function render() {
  for (const id of ['check-faucet', 'check-inference']) el(id).disabled = !connected || manualCheckBusy;
  el('run-stats').setAttribute('aria-pressed', String(!lifetime));
  el('total-stats').setAttribute('aria-pressed', String(lifetime));
  show('settings', !!snapshot && el('infer').checked && snapshot.live.wallet?.kind === 'laptop');
  if (!snapshot) return;
  const power = snapshot.power;
  show('power-controls', power.supported && (snapshot.desktop || power.enabled));
  show('power-option', snapshot.desktop);
  if (!busy) el('keep-awake').checked = power.enabled;
  el('keep-awake').disabled = busy || !connected;
  const powerMessages = {
    idle: power.enabled ? 'Windows will stay awake when the runner starts.' : '',
    starting: 'Requesting Windows awake mode…',
    active: 'Windows awake mode is active. Your screen can turn off.',
    failed: 'Windows awake mode failed. Use Windows power settings to keep the laptop awake.',
  };
  text('power-status', connected ? powerMessages[power.status] : 'Reconnect to the launcher to change this setting.');
  el('power-status').classList.toggle('bad', connected && power.status === 'failed');
  const state = snapshot.live;
  renderProgress(state);
  show('verify-claim-form', !!(state.pending && state.tx));
  show('verify-claim-hint', state.active);
  for (const id of ['claim-block', 'verify-claim']) {
    el(id).disabled = !connected || manualCheckBusy || state.active || state.busy;
  }
  const stats = lifetime ? state.total : state.stats;
  text('status', state.status);
  el('status').className = 'badge ' + (state.issue ? 'bad' : state.approval ? 'warn' : state.active ? 'good' : '');
  show('issue', !!state.issue);
  text('issue', state.issue || '');
  show('approval', !!state.approval);
  el('approve').disabled = busy || !connected || !state.approval;
  const configured = !!state.wallet;
  const walletLabel = state.wallet?.kind === 'laptop' ? 'Laptop burner' : 'SubWallet';
  text('wallet-status', configured ? walletLabel + ' · ' + state.wallet.address : 'Choose a wallet to claim test FLOP.');
  const locked = !connected || busy || state.active || state.busy;
  const laptopWallet = state.wallet?.kind === 'laptop';
  const canInfer = laptopWallet && !state.inferenceHold;
  if (!canInfer) el('infer').checked = false;
  if (state.gatewayPending) el('route').value = 'gateway';
  show('miner-details', snapshot.desktop && laptopWallet);
  show('gateway-details', snapshot.desktop && laptopWallet);
  show('inference-option', !!canInfer);
  show('route-option', !!canInfer && el('infer').checked);
  show('settings', !!canInfer && el('infer').checked);
  el('infer').disabled = locked;
  el('route').disabled = locked || state.gatewayPending;
  el('route').querySelector('option[value="direct"]').disabled = !state.inference;
  if (!state.inference && el('route').value === 'direct') el('route').value = 'gateway';
  const inferenceNote = state.inferenceHold
    ? 'Spending paused. Review channel ' + state.inferenceHold + ' before proceeding.'
    : state.gatewayPending
      ? 'A gateway request needs a receipt. Start with inference enabled to check that same request.'
    : state.wallet?.kind === 'mobile'
      ? 'SubWallet signs faucet claims. Automated inference uses the separate laptop burner.'
      : state.gatewayModel
        ? 'Gateway model: ' + state.gatewayModel + '. Requests use the gateway allowance.'
        : 'The app checks gateway enrollment after a finalized grant. Gateway allowance use is tracked separately from burner spending.';
  text('inference-block', inferenceNote);
  for (const id of ['miner-settings', 'gateway-settings']) {
    for (const input of el(id).elements) input.disabled = locked;
  }
  if (state.inference && !el('miner-details').open) {
    for (const id of ['miner', 'endpoint', 'model']) el(id).value = state.inference[id];
  }
  el('wallet').disabled = locked;
  el('use-account').disabled = locked;
  el('burner').disabled = locked;
  show('burner', snapshot.desktop);
  show('backup-details', snapshot.desktop);
  show('backup-form', snapshot.hasBurner);
  show('export-form', snapshot.hasBurner);
  for (const id of ['backup-form', 'restore-form', 'export-form']) {
    for (const input of el(id).elements) input.disabled = locked;
  }
  el('restore-wallet').disabled = locked;
  show('pair-actions', snapshot.desktop);
  text('phone-status', snapshot.desktop
    ? 'Give your phone private access to this laptop’s dashboard.'
    : 'Paired to the laptop. Keep the laptop awake to run automation.');
  el('start').disabled = locked || !configured;
  el('stop').disabled = busy || !connected || !state.active;
  for (const id of ['pair', 'forget']) el(id).disabled = busy || !connected;
  for (const input of el('settings').elements) input.disabled = locked;
  text('next', state.due ? 'Next check ' + time.format(state.due) : '');
  const balance = snapshot.walletBalance;
  const balanceDetail = {
    unselected: 'Select a wallet',
    checking: 'Checking finalized balance…',
    verified: 'Verified ' + (balance.checkedAt ? time.format(balance.checkedAt) : ''),
    stale: balance.checkedAt ? 'Refresh failed · last verified ' + time.format(balance.checkedAt) : 'Balance unavailable',
  };
  text('wallet-balance', balance.value === undefined ? '—' : balance.value + ' FLOP');
  text('wallet-balance-status', balance.status === 'checking' && balance.checkedAt
    ? 'Refreshing · last verified ' + time.format(balance.checkedAt) : balanceDetail[balance.status]);
  text('claims', number.format(stats.claims));
  text('received', number.format(stats.received) + ' FLOP received');
  text('inferences', number.format(stats.inferences));
  text('progress-label', !lifetime && state.options ? 'of ' + state.options.cap + ' planned' : 'Completed');
  text('spent', number.format(stats.spent));
  text('gateway-spent', number.format(stats.gatewaySpent ?? 0));
  text('budget-label', 'From the burner wallet');
  text('issues', number.format(stats.issues));
  text('issue-label', stats.issues ? 'See activity for details' : 'No issues recorded');
  events(state.events);
}

async function refresh() {
  const data = await api('state');
  snapshot = data;
  connected = true;
  lastContact = Date.now();
  connectionIssue = null;
  text('connection', snapshot.desktop ? 'Laptop connected' : 'Phone paired');
  el('connection').className = 'badge good';
  render();
}

function act(task) {
  return async () => {
    if (busy) return;
    busy = true;
    show('notice', false);
    render();
    try {
      await task();
      await refresh();
    } catch (error) {
      if (['DASHBOARD_UNREACHABLE', 'DASHBOARD_TIMEOUT', 'DASHBOARD_SESSION_EXPIRED'].includes(error.code)) disconnected(error);
      else showError(error.message);
    } finally {
      busy = false;
      render();
    }
  };
}

async function subwallet() {
  if (!isSecureContext) throw new Error('Use the private HTTPS pairing link on your phone.');
  if (wallet) return wallet;
  const name = Object.keys(window.injectedWeb3 ?? {}).find(source => /subwallet/i.test(source));
  if (!name) throw new Error('Open this paired dashboard in SubWallet’s in-app browser to connect or sign.');
  wallet = await window.injectedWeb3[name].enable('FLOP Console');
  return wallet;
}

el('copy-diagnostics').onclick = async () => {
  const { runtime, live } = snapshot ?? {};
  const report = [
    'FLOP Console · Testnet diagnostics',
    'Time: ' + new Date().toISOString(),
    ...(live ? ['Last known runner status: ' + live.status] : []),
    ...(runtime ? ['Laptop: ' + runtime.platform + ' · Node ' + runtime.node] : []),
    'Dashboard connection: ' + (connectionIssue || 'connected'),
    ...(lastContact ? ['Last dashboard reply: ' + new Date(lastContact).toISOString()] : []),
    ...(snapshot?.power?.supported ? ['Windows awake request: ' + snapshot.power.status + (snapshot.power.enabled ? ' (enabled)' : ' (disabled)') +
      (snapshot.power.changedAt ? ' · changed ' + new Date(snapshot.power.changedAt).toISOString() : '')] : []),
    ...(live?.lastFaucetCheck ? ['Last runner faucet check: ' + new Date(live.lastFaucetCheck).toISOString()] : []),
    ...(live?.lastClaimCheck ? ['Last signed claim request: ' + new Date(live.lastClaimCheck).toISOString()] : []),
    ...(live?.pending ? ['Claim recovery: original signed request saved' + (live.tx ? ' · public transaction ' + live.tx : '')] : []),
    ...(live?.due ? ['Next scheduled check: ' + new Date(live.due).toISOString()] : []),
    ...(lastManualCheck ? ['Manual check: ' + lastManualCheck] : []),
    ...(live?.issue ? ['Issue: ' + live.issue, ...(live.issueCode ? ['Code: ' + live.issueCode] : [])] : []),
    ...(!el('notice').hidden ? ['Dashboard message: ' + el('notice').textContent] : []),
    ...(live?.steps ?? []).map(step => step.label + ' · ' + stepLabels[step.state] + (step.detail ? ' · ' + step.detail : '')),
    ...(live?.events?.length ? [
      '', 'Recent activity (UTC)',
      ...live.events.slice(0, 10).map(event => new Date(event.time).toISOString() + ' · ' + event.level + ' · ' + event.message),
    ] : []),
  ].join('\n');
  try {
    await navigator.clipboard.writeText(report);
    text('copy-diagnostics', 'Copied');
    setTimeout(() => text('copy-diagnostics', 'Copy diagnostics'), 1800);
  } catch {
    el('diagnostics').value = report;
    show('diagnostics', true);
    el('diagnostics').select();
  }
};
async function manualCheck(path, body) {
  if (!connected || manualCheckBusy) return;
  manualCheckBusy = true;
  text('manual-check-result', 'Checking public service status…');
  show('manual-check-result', true);
  render();
  try {
    const { message, next } = await api(path, body);
    lastManualCheck = message + (next ? ' Suggested next check ' + time.format(next) + '.' : '');
  } catch (error) {
    lastManualCheck = error.message;
  } finally {
    text('manual-check-result', lastManualCheck);
    manualCheckBusy = false;
    render();
  }
}
el('check-faucet').onclick = () => void manualCheck('check-faucet', {});
el('check-inference').onclick = () => void manualCheck('check-inference', { route: snapshot?.live.options?.route ?? el('route').value });
el('verify-claim-form').onsubmit = event => {
  event.preventDefault();
  void manualCheck('verify-claim', { height: el('claim-block').valueAsNumber });
};
el('run-stats').onclick = () => { lifetime = false; render(); };
el('total-stats').onclick = () => { lifetime = true; render(); };
el('settings').onsubmit = event => event.preventDefault();
el('keep-awake').onchange = () => {
  const enabled = el('keep-awake').checked;
  void act(() => api('power', { enabled }))();
};
el('backup-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    text('backup-status', '');
    const password = el('backup-password').value;
    if (password !== el('backup-confirm').value) throw new Error('The backup passwords do not match.');
    try {
      const result = await api('backup', { password });
      downloadJson('FLOP-Console-wallet.flop-backup', result);
      text('backup-status', 'Encrypted backup downloaded. Keep the password somewhere separate from the file.');
    } finally {
      el('backup-form').reset();
    }
  })();
};
el('export-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    const password = el('export-password').value;
    try {
      if (password !== el('export-confirm').value) throw new Error('The keystore passwords do not match.');
      const result = await api('export-wallet', { password });
      downloadJson('FLOP-Console-testnet-keystore.json', result);
      text('backup-status', 'Encrypted private-key keystore downloaded.');
    } finally {
      el('export-form').reset();
    }
  })();
};
function clearRestorePreview() {
  reviewedBackup = undefined;
  show('restore-preview', false);
}
el('restore-file').onchange = clearRestorePreview;
el('restore-password').oninput = clearRestorePreview;
el('restore-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    clearRestorePreview();
    text('backup-status', '');
    const selected = el('restore-file').files[0];
    if (!selected || selected.size > 4 * 1024 * 1024) throw new Error('Choose a FLOP Console wallet backup up to 4 MB.');
    const file = await selected.text();
    const { address } = await api('restore-preview', { file, password: el('restore-password').value });
    reviewedBackup = { file, address };
    text('restore-address', 'Wallet address ' + address);
    show('restore-preview', true);
  })();
};
el('restore-wallet').onclick = act(async () => {
  if (!reviewedBackup) return;
  const password = el('restore-password').value;
  try {
    await api('restore', { ...reviewedBackup, password });
    text('backup-status', 'Wallet and live recovery records restored.');
  } finally {
    el('restore-form').reset();
    clearRestorePreview();
  }
});
el('infer').onchange = render;
el('gateway-settings').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    try {
      await api('gateway', { key: el('gateway-key').value.trim(), model: el('gateway-model').value.trim() });
      el('gateway-details').open = false;
    } finally {
      el('gateway-key').value = '';
    }
  })();
};
el('miner-settings').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    await api('inference', {
      miner: el('miner').value.trim(), endpoint: el('endpoint').value.trim(), model: el('model').value.trim(),
    });
    el('miner-details').open = false;
  })();
};

el('start').onclick = act(async () => {
  if (!el('settings').hidden && !el('settings').reportValidity()) return;
  await api('start', { options: {
    cap: el('cap').value, cost: el('cost').value, budget: el('budget').value,
    infer: !el('inference-option').hidden && el('infer').checked, route: el('route').value,
  } });
});
el('stop').onclick = act(() => api('stop', {}));
el('burner').onclick = act(() => {
  const accepted = confirm('Use a separate testnet wallet generated on this laptop? Claims go to that wallet. Its local private key stays on the laptop so future faucet requests can be signed automatically.');
  if (accepted) return api('burner', {});
});
el('wallet').onclick = act(async () => {
  const injected = await subwallet();
  const accounts = (await injected.accounts.get()).filter(account => typeof account.address === 'string' &&
    /^[1-9A-HJ-NP-Za-km-z]{46,50}$/.test(account.address));
  if (!accounts.length) throw new Error('No Substrate accounts were shared. Allow a testnet account in SubWallet.');
  if (accounts.length === 1) {
    await api('wallet', { address: accounts[0].address });
    return;
  }
  el('account').replaceChildren(...accounts.map(account => new Option(
    (account.name ?? 'Account') + ' · ' + account.address.slice(0, 9) + '…', account.address,
  )));
  show('accounts', true);
});
el('use-account').onclick = act(async () => {
  await api('wallet', { address: el('account').value });
  show('accounts', false);
});
el('approve').onclick = act(async () => {
  const approval = snapshot.live.approval;
  if (!approval) return;
  const injected = await subwallet();
  if (!injected.signer?.signRaw) throw new Error('This SubWallet account cannot sign a faucet message.');
  const signed = await injected.signer.signRaw({
    address: approval.address,
    data: '0x' + Array.from(new TextEncoder().encode(approval.message), byte => byte.toString(16).padStart(2, '0')).join(''),
    type: 'bytes',
  });
  await api('approve', { address: approval.address, nonce: approval.nonce, signature: signed.signature });
});
el('pair').onclick = act(async () => {
  el('pair').disabled = true;
  text('pair', 'Creating link…');
  try {
    const { url, qr } = await api('phone', {});
    el('pair-url').value = url;
    el('pair-qr').src = qr;
    show('pair-result', true);
    text('copy', 'Copy link');
  } finally {
    el('pair').disabled = false;
    text('pair', 'Create pairing QR');
  }
});
el('forget').onclick = act(async () => {
  await api('forget-phones', {});
  show('pair-result', false);
  el('pair-url').value = '';
  el('pair-qr').removeAttribute('src');
});
el('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(el('pair-url').value);
    text('copy', 'Copied');
  } catch {
    el('pair-url').select();
  }
};

async function monitor() {
  try {
    if (fragment.has('pair')) {
      const pair = await api('pair', { code: fragment.get('pair') });
      fragment.delete('pair');
      token = pair.token;
      sessionStorage.setItem('flop-access', token);
    }
    await refresh();
    if (el('notice').dataset.disconnect === 'true') {
      delete el('notice').dataset.disconnect;
      show('notice', false);
    }
  } catch (error) {
    disconnected(error);
  } finally {
    setTimeout(monitor, 2000);
  }
}

render();
void monitor();
