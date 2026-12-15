const el = id => document.getElementById(id);
const show = (id, visible) => { el(id).hidden = !visible; };
const text = (id, value) => { if (el(id).textContent !== value) el(id).textContent = value; };
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const number = new Intl.NumberFormat();
const flopNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 9 });
const fragment = new URLSearchParams(location.hash.slice(1));
let token = fragment.get('access') || sessionStorage.getItem('flop-access');
let lifetime = false, view = 'console';
let snapshot, busy = false, wallet;
let reviewedBackup, previousSteps;
let connected = false, lastContact, connectionIssue;
let manualCheckBusy = false, lastManualCheck;
let lastInferenceCheck, previousInferenceSteps;
let catalogBusy = false, catalogLoaded = false;
let minerDirectory, minerDirectoryBusy = false;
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

const routeLabels = { gateway: 'Gateway allowance', direct: 'Direct miner · wallet balance' };

function renderInference(workflow) {
  text('inference-status', workflow?.message ?? 'Every request shows its route, output and settlement status here.');
  el('inference-status').classList.toggle('bad', workflow?.phase === 'Needs attention');
  text('inference-metadata', workflow ? [workflow.phase, workflow.mode, routeLabels[workflow.route], workflow.minerLabel, workflow.model,
    workflow.cost == null ? 'Sizing from balance' : 'Escrow ' + flopNumber.format(workflow.cost) + ' test FLOP',
    workflow.spent === undefined ? null : 'Settled ' + workflow.spent + ' test FLOP',
    workflow.updatedAt ? time.format(workflow.updatedAt) : null].filter(Boolean).join(' · ') : '');
  show('inference-output-panel', !!workflow?.output);
  text('inference-output', workflow?.output ?? '');
  const history = workflow?.history ?? [];
  const serialized = JSON.stringify(history);
  if (serialized === previousInferenceSteps) return;
  previousInferenceSteps = serialized;
  el('inference-steps').replaceChildren(...history.map(step => {
    const item = document.createElement('li');
    const label = document.createElement('strong');
    label.textContent = step.phase;
    const detail = document.createElement('span');
    detail.textContent = step.message;
    const when = document.createElement('time');
    when.dateTime = new Date(step.at).toISOString();
    when.textContent = time.format(step.at);
    item.append(label, ' · ', detail, ' · ', when);
    return item;
  }));
}

const statusHelp = {
  'Stopped': 'This workflow is off. Use its Start button to resume.',
  'Starting': 'The workflow is starting its first check.',
  'Stopping': 'The app is finishing the current operation. It will keep any pending request for recovery.',
  'Cooling down': 'FLOP has set a wait before this wallet can claim again. Claims are still enabled and will resume at the next check. Inference can run during the wait.',
  'Waiting for quota': 'FLOP’s claim quota is temporarily full. The app will check again when the faucet’s retry time arrives.',
  'Waiting for qualifying spend': 'FLOP requires an eligible payment from this wallet before a refill. The app checks for a finalized payment before sending a new claim.',
  'Waiting for faucet': 'The faucet is unavailable or is closed to new claims. The app is waiting before its next status check.',
  'Waiting to check claim': 'The app has saved the signed claim. It will retry the check with the original request when the faucet or RPC is reachable.',
  'Verifying faucet': 'The app is checking the testnet identity and current faucet rules before requesting funds.',
  'Awaiting wallet': 'Open SubWallet and approve the signature to submit this claim.',
  'Submitting claim': 'The signed request is on its way to the faucet. The wallet balance updates after the grant is finalized.',
  'Checking finality': 'The app is checking whether the existing claim’s transfer is final on testnet. It keeps the same signed request while it waits.',
  'Verifying miner and running inference': 'The app checks the wallet balance and miner, then submits a session if it can proceed. The Inference tab shows the latest session step.',
  'Waiting for funds': 'The finalized burner balance is too low for the next session. With claims enabled, inference will check again when more funds arrive.',
  'Checking wallet balance': 'The app reads the finalized wallet balance before it chooses a miner.',
  'Finding a miner': 'The app checks current miner terms against the finalized wallet balance.',
  'Waiting for a miner': 'No eligible miner was ready. The app will refresh its checks and try again.',
  'Waiting for a signed offer': 'The runner will check again for signed miner terms within your escrow budget.',
  'Waiting for lower fees': 'The runner will retry when it can check a new quote within your opening-fee ceiling.',
  'Waiting for faucet refill': 'This wallet has met the finalized miner payment minimum. Repeat signed sessions resume when the refill arrives.',
  'Runtime update required': 'The installed SDK cannot sign on the current Testnet runtime. Install a compatible FLOP Console update. Claims and balance checks can continue.',
  'Checking miner settlement': 'The app is checking the original channel. It can choose a replacement after a confirmed settlement or refund.',
  'Balance too low': 'Inference stopped because the finalized wallet balance could not cover another session at this cap. After funding the wallet, you can start inference again.',
  'Waiting for testnet': 'The miner or a testnet service is temporarily unreachable. Inference stays enabled and will retry the check.',
  'Checking inference gateway': 'The app is checking the gateway and the testnet key’s allowance and model access.',
  'Waiting for gateway': 'The gateway is temporarily unavailable. Check the detail below for the service response.',
  'Waiting for gateway enrollment': 'The gateway is reachable and new testnet keys are currently unavailable. An existing testnet gateway key can be used once the service is ready.',
  'Running gateway inference': 'The app sent the prompt using the gateway key’s allowance.',
  'Checking gateway receipt': 'The app is checking settlement for the saved gateway request by its original ID.',
  'Completed': 'This inference run reached its end. The workflow and statistics show the recorded result.',
  'Needs attention': 'This workflow stopped after an issue. Check the detail below and copy diagnostics from Console if you need help.',
};

let openStatusHelp;

function renderStatusHelp(label, flow) {
  text('status-help-title', label + ' · ' + flow.status);
  text('status-help-description', statusHelp[flow.status] ?? 'See Run progress for the latest step.');
  text('status-help-detail', flow.issue ?? '');
  show('status-help-detail', !!flow.issue);
  text('status-help-next', flow.due ? 'Next check ' + time.format(flow.due) : '');
  show('status-help-next', !!flow.due);
}

for (const [id, label, key] of [['claims', 'Claims', 'claimRun'], ['burner-inference', 'Inference', 'inferenceRun']]) {
  el(id + '-info').onclick = () => {
    openStatusHelp = id;
    renderStatusHelp(label, snapshot.live[key]);
    el('status-help').showModal();
  };
}
el('status-help').onclose = () => { openStatusHelp = undefined; };

function renderWorkflow(id, label, flow, idleDetail = '') {
  text(id + '-status', flow.status);
  el(id + '-info').disabled = false;
  el(id + '-status').className = 'badge ' + (flow.status === 'Needs attention' ? 'bad' : flow.issue ? 'warn' : flow.active ? 'good' : '');
  text(id + '-detail', flow.issue || idleDetail);
  const checks = [
    flow.busy && flow.lastCheckStarted ? 'Checking since ' + time.format(flow.lastCheckStarted)
      : flow.lastCheckFinished ? 'Last check ' + time.format(flow.lastCheckFinished) : '',
    flow.due ? 'Next check ' + time.format(flow.due) : '',
  ];
  text(id + '-next', checks.filter(Boolean).join(' · '));
  if (openStatusHelp === id) renderStatusHelp(label, flow);
}

function walletLabel(wallet) {
  return { laptop: 'Laptop burner', imported: 'Imported SubWallet', mobile: 'Connected SubWallet' }[wallet?.kind];
}

function formatQuote(quote) {
  const amount = raw => flopNumber.format(Number(raw) / 1e18);
  return quote.route + ' · ' + quote.miner + ' · Balance ' + amount(quote.balance) + ' FLOP · Minimum ' +
    amount(quote.minimum) + ' · Escrow ' + amount(quote.escrow) + ' · Opening fee ' + amount(quote.fee);
}

let openingPolicyAddress, openingPolicyKey;
function renderOpeningPolicy(state, locked) {
  const visible = snapshot.desktop && ['laptop', 'imported'].includes(state.wallet?.kind);
  show('opening-policy', visible);
  if (!visible) return;
  const policy = state.openingPolicy;
  if (openingPolicyAddress !== state.wallet.address) {
    openingPolicyAddress = state.wallet.address;
    show('opening-policy-status', false);
  }
  const key = JSON.stringify([state.wallet.address, policy]);
  if (openingPolicyKey !== key) {
    openingPolicyKey = key;
    el('opening-mode').value = policy.signedOffersOnly ? 'signed' : 'prefer';
    el('opening-fee-ceiling').value = policy.openingFeeCeiling ?? '';
  }
  for (const input of el('opening-policy').elements) input.disabled = locked;
  text('opening-policy-hint', locked && (state.inferenceRun.active || state.inferenceRun.busy)
    ? 'Stop inference to change this policy.'
    : 'Applies to the fee quoted before opening. A later recovery fee is separate.');
}

let accountsRendered;
function renderAccounts(state, locked, importedLocked) {
  const accounts = snapshot.accounts ?? [];
  const fingerprint = JSON.stringify({ accounts, locked });
  if (fingerprint !== accountsRendered) {
    accountsRendered = fingerprint;
    el('account-list').replaceChildren(...accounts.map(account => {
      const row = document.createElement('div');
      row.className = 'account-row';
      const label = document.createElement('strong');
      label.textContent = walletLabel(account) + (account.selected ? ' · Active' : '');
      const address = document.createElement('p');
      address.className = 'hint';
      address.textContent = account.address;
      const detail = document.createElement('p');
      detail.className = 'hint';
      const balance = account.balance;
      detail.textContent = balance?.value === undefined ? 'Finalized balance unavailable'
        : balance.value + ' FLOP' + (balance.status === 'verified' ? ' · verified' : ' · last verified');
      row.append(label, address, detail);
      if (!account.selected) {
        const select = document.createElement('button');
        select.type = 'button';
        select.className = 'secondary';
        select.textContent = 'Use this account';
        select.disabled = locked;
        select.onclick = act(async () => {
          await api('select-wallet', { address: account.address });
          clearRestorePreview();
        });
        row.append(select);
      }
      return row;
    }));
  }
  show('burner', !snapshot.hasBurner);
  el('burner').disabled = locked;
  show('unlock-form', importedLocked);
  show('lock-wallet', state.wallet?.kind === 'imported' && !importedLocked);
  show('backup-form-details', ['laptop', 'imported'].includes(state.wallet?.kind));
  for (const id of ['import-form', 'backup-form', 'restore-form', 'unlock-form']) {
    for (const input of el(id).elements) input.disabled = locked;
  }
  el('lock-wallet').disabled = locked;
  el('restore-wallet').disabled = locked;
}

function render() {
  for (const id of ['check-faucet', 'check-inference']) el(id).disabled = !connected || manualCheckBusy;
  el('refresh-catalog').disabled = !connected || catalogBusy;
  el('run-stats').setAttribute('aria-pressed', String(!lifetime));
  el('total-stats').setAttribute('aria-pressed', String(lifetime));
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
    failed: 'Windows awake mode failed. The launcher will retry while automation runs.',
  };
  text('power-status', connected ? powerMessages[power.status] : 'Reconnect to the launcher to change this setting.');
  el('power-status').classList.toggle('bad', connected && power.status === 'failed');
  const state = snapshot.live;
  const network = snapshot.testnetRuntime;
  text('testnet-runtime', network?.status === 'supported' ? `Testnet runtime ${network.spec} · SDK ${network.sdkVersion}`
    : network?.status === 'update_required' ? `Testnet runtime ${network.spec} · FLOP Console update required`
    : network?.status === 'unavailable' ? 'Runtime check unavailable · retrying' : 'Checking Testnet runtime…');
  renderProgress(state);
  renderInference(state.latestInference);
  show('verify-claim-form', !!(state.pending && state.tx));
  const claims = state.claimRun;
  const inference = state.inferenceRun;
  show('verify-claim-hint', claims.active);
  for (const id of ['claim-block', 'verify-claim']) {
    el(id).disabled = !connected || manualCheckBusy || claims.active || claims.busy;
  }
  const stats = lifetime ? state.total : state.stats;
  show('approval', !!state.approval);
  el('approve').disabled = busy || !connected || !state.approval;
  const configured = !!state.wallet;
  const walletName = walletLabel(state.wallet);
  const locked = !connected || busy || state.active || state.busy;
  const laptopWallet = state.canSignLocally;
  const importedLocked = state.wallet?.kind === 'imported' && !laptopWallet;
  text('wallet-status', configured ? walletName + ' · ' + state.wallet.address + (importedLocked ? ' · Locked' : '')
    : 'Choose a wallet in Accounts or connect SubWallet.');
  show('tab-accounts', snapshot.desktop);
  show('tab-phone', snapshot.desktop);
  if (view === 'accounts') renderAccounts(state, locked, importedLocked);
  const inferenceLocked = !connected || busy || inference.active || inference.busy;
  renderOpeningPolicy(state, inferenceLocked);
  const needsRecovery = !inference.active && state.inferenceHold;
  if (document.activeElement !== el('cost') && !busy) el('cost').value = state.inferenceCeiling;
  renderWorkflow('claims', 'Claims', claims, state.pending && !claims.active ? 'A signed claim is saved for recovery.' : '');
  renderWorkflow('burner-inference', 'Inference', inference, needsRecovery ? 'Start inference to check the original channel before spending again.'
    : !laptopWallet ? 'Select and unlock a signing wallet in Accounts on the laptop.'
    : state.gatewayPending && !inference.active ? 'Check the saved gateway receipt in Inference.'
    : inference.active && state.latestInference?.minerLabel ? state.latestInference.minerLabel + ' · ' +
      (state.latestInference.cost == null ? 'Sizing from balance' : flopNumber.format(state.latestInference.cost) + ' FLOP escrow')
    : state.minerSelection === 'pinned' && state.inference ? state.inference.model + ' · Selected miner'
    : 'Automatic miner selection · uses available wallet balance');
  const lastPaid = state.lastPaidMiner;
  const latestQuote = inference.quotes?.at(-1);
  show('inference-quote', !!latestQuote);
  text('inference-quote', latestQuote ? 'Last quote · ' + formatQuote(latestQuote) : '');
  const activePolicy = state.options?.route === 'direct' && inference.active ? state.options.openingPolicy : null;
  show('active-opening-mode', !!activePolicy);
  if (activePolicy) text('active-opening-mode', activePolicy.signedOffersOnly ? 'Signed offers only' : 'Signed offers preferred · force-open allowed');
  text('last-paid-miner', lastPaid ? `Last paid · ${lastPaid.label} · ${flopNumber.format(lastPaid.spent)} FLOP · ${time.format(lastPaid.at)}` : '');
  if (state.gatewayPending) el('route').value = 'gateway';
  show('miner-details', snapshot.desktop && laptopWallet);
  show('gateway-details', snapshot.desktop && laptopWallet);
  show('route-option', !!laptopWallet);
  show('settings', !!laptopWallet);
  show('miner-picker', !!laptopWallet);
  renderMinerChoice(inferenceLocked);
  el('route').disabled = inferenceLocked || state.gatewayPending;
  const inferenceNote = needsRecovery
    ? 'Spending paused. Review channel ' + state.inferenceHold + ' before proceeding.'
    : state.gatewayPending
      ? 'A saved gateway request is awaiting its receipt.'
    : !laptopWallet
      ? 'Select and unlock a signing wallet in Accounts on the laptop.'
      : el('route').value === 'direct'
        ? state.minerSelection === 'pinned' ? 'Saved direct miner · ' + state.inference?.model : 'Automation sizes escrow from the wallet balance and current miner terms.'
      : state.gatewayModel
        ? 'Saved gateway model · ' + state.gatewayModel
        : 'The gateway requires a testnet key. New keys can be requested after a finalized grant when enrollment is open.';
  text('inference-block', inferenceNote);
  text('route-help', laptopWallet ? el('route').value === 'gateway'
    ? 'Requests use your gateway key’s allowance.'
    : 'Requests use the selected wallet’s test FLOP. Testnet transaction fees are additional.' : '');
  const manualLocked = inferenceLocked || !laptopWallet || needsRecovery || state.gatewayPending;
  el('send-inference').disabled = manualLocked;
  el('manual-prompt').disabled = manualLocked;
  text('manual-inference-hint', inference.active ? 'Stop inference before sending a manual request.' : '');
  show('resume-inference', state.gatewayPending);
  el('resume-inference').disabled = inferenceLocked;
  for (const input of el('miner-settings').elements) input.disabled = inferenceLocked;
  for (const input of el('gateway-settings').elements) input.disabled = locked;
  if (state.inference && !el('miner-details').open) {
    for (const id of ['miner', 'endpoint', 'model']) el(id).value = state.inference[id];
  }
  el('wallet').disabled = locked;
  el('use-account').disabled = locked;
  show('pair-actions', snapshot.desktop);
  text('phone-status', snapshot.desktop
    ? 'Give your phone private access to this laptop’s dashboard.'
    : 'Paired to the laptop. Keep the laptop awake to run automation.');
  const faded = !connected || busy;
  text('toggle-claims', claims.active ? 'Stop claims' : 'Start claims');
  text('toggle-inference', inference.active ? 'Stop inference' : 'Start inference');
  el('toggle-claims').disabled = faded || !configured || importedLocked || (!claims.active && claims.busy);
  el('toggle-inference').disabled = faded || (!inference.active && (!laptopWallet || inference.busy));
  el('start-both').disabled = faded || !laptopWallet || (!claims.active && claims.busy) ||
    (!inference.active && inference.busy) || (claims.active && inference.active);
  el('stop-both').disabled = faded || (!claims.active && !inference.active);
  for (const id of ['pair', 'forget']) el(id).disabled = faded;
  for (const input of el('settings').elements) input.disabled = inferenceLocked;
  const balance = snapshot.walletBalance;
  const balanceDetail = {
    unselected: 'Select a wallet',
    checking: 'Checking finalized balance…',
    verified: 'Verified ' + (balance.checkedAt ? time.format(balance.checkedAt) : ''),
    stale: balance.checkedAt ? 'Refresh failed · last verified ' + time.format(balance.checkedAt) : 'Balance unavailable · retrying',
  };
  text('wallet-balance', balance.value === undefined ? '—' : balance.value + ' FLOP');
  text('wallet-balance-status', balance.status === 'checking' && balance.checkedAt
    ? 'Refreshing · last verified ' + time.format(balance.checkedAt) : balanceDetail[balance.status]);
  el('wallet-balance-status').title = balance.issue ?? '';
  const vouchers = snapshot.voucherBalance;
  text('voucher-balance', vouchers?.value ?? '—');
  text('voucher-balance-status', !vouchers || vouchers.status === 'unselected' ? 'Select a wallet'
    : vouchers.issue ? vouchers.checkedAt ? 'Last verified ' + time.format(vouchers.checkedAt) : 'Voucher balance unavailable · retrying'
    : vouchers.checkedAt ? 'Wallet total · verified ' + time.format(vouchers.checkedAt) : 'Checking finalized voucher balance…');
  el('voucher-balance-status').title = vouchers?.issue ?? '';
  text('claims', number.format(stats.claims));
  text('received', number.format(stats.received) + ' FLOP received');
  text('inferences', number.format(stats.inferences));
  text('progress-label', 'Settled');
  text('spent', flopNumber.format(stats.spent));
  text('gateway-spent', flopNumber.format(stats.gatewaySpent ?? 0));
  text('budget-label', 'Settled inference · fees separate');
  text('issues', number.format(stats.issues));
  text('issue-label', stats.issues ? 'See activity for details' : 'No issues recorded');
  events(state.events);
}

async function refresh() {
  const data = await api(view === 'accounts' ? 'state?accounts=1' : 'state');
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
  const { runtime, live, launcher } = snapshot ?? {};
  const workflow = live?.latestInference;
  const balance = snapshot?.walletBalance;
  const vouchers = snapshot?.voucherBalance;
  const network = snapshot?.testnetRuntime;
  const openingPolicy = live?.options?.route === 'direct' ? live.options.openingPolicy : live?.openingPolicy;
  const offerDiscovery = live?.inferenceRun.discovery;
  const report = [
    'FLOP Console · Testnet diagnostics',
    'Time: ' + new Date().toISOString(),
    ...(!live ? [] : [['Claims', live.claimRun], ['Inference', live.inferenceRun]].flatMap(([label, flow]) => [
      label + ': ' + flow.status + (flow.active ? ' (enabled)' : ''),
      ...(flow.issue ? [label + ' detail: ' + flow.issue + (flow.issueCode ? ' · ' + flow.issueCode : '')] : []),
      ...(flow.lastCheckStarted ? [label + ' checks started this run: ' + flow.checks + ' · latest ' + new Date(flow.lastCheckStarted).toISOString()] : []),
      ...(flow.lastCheckFinished ? [label + ' last check finished: ' + new Date(flow.lastCheckFinished).toISOString()] : []),
      ...(flow.busy ? [label + ' check in progress'] : []),
      ...(flow.due ? [label + ' next check: ' + new Date(flow.due).toISOString()] : []),
    ])),
    ...(runtime ? ['Laptop: ' + runtime.platform + ' · Node ' + runtime.node] : []),
    ...(network ? ['Testnet runtime check: ' + (network.spec ?? 'unknown') + ' · SDK ' + network.sdkVersion + ' · ' + network.status,
      ...(network.checkedAt ? ['Runtime checked: ' + new Date(network.checkedAt).toISOString()] : []),
      ...(network.issue ? [network.issue] : [])] : []),
    ...(live?.wallet ? ['Selected wallet: ' + walletLabel(live.wallet) + ' · ' + live.wallet.address] : []),
    'Dashboard connection: ' + (connectionIssue || 'connected'),
    ...(lastContact ? ['Last dashboard reply: ' + new Date(lastContact).toISOString()] : []),
    ...(launcher ? ['Launcher started: ' + new Date(launcher.startedAt).toISOString(),
      'Launcher heartbeat: ' + new Date(launcher.heartbeatAt).toISOString()] : []),
    ...(launcher?.lastGap ? ['Launcher heartbeat gap: ' + Math.round(launcher.lastGap.duration / 1000) +
      ' seconds · detected ' + new Date(launcher.lastGap.at).toISOString()] : []),
    ...(snapshot?.power?.supported ? ['Windows awake request: ' + snapshot.power.status + (snapshot.power.enabled ? ' (enabled)' : ' (disabled)') +
      (snapshot.power.changedAt ? ' · changed ' + new Date(snapshot.power.changedAt).toISOString() : '')] : []),
    ...(live?.lastFaucetCheck ? ['Last runner faucet check: ' + new Date(live.lastFaucetCheck).toISOString()] : []),
    ...(live?.lastClaimCheck ? ['Last signed claim request: ' + new Date(live.lastClaimCheck).toISOString()] : []),
    ...(live?.pending ? ['Claim recovery: original signed request saved' + (live.tx ? ' · public transaction ' + live.tx : '')] : []),
    ...(lastManualCheck ? ['Manual check: ' + lastManualCheck] : []),
    ...(lastInferenceCheck ? ['Inference readiness: ' + lastInferenceCheck] : []),
    ...(balance?.value === undefined ? [] : ['Selected wallet balance: ' + balance.value + ' test FLOP · ' + balance.status]),
    ...(balance?.issue ? ['Wallet balance check: ' + balance.issue + ' · ' + balance.issueCode] : []),
    ...(vouchers?.value === undefined ? [] : ['Testnet agent vouchers: ' + vouchers.value + ' · atomic units ' + vouchers.raw +
      (vouchers.cutoff ? ' · activation block ' + vouchers.cutoff : '') + ' · ' + vouchers.status]),
    ...(vouchers?.issue ? ['Voucher balance check: ' + vouchers.issue + ' · ' + vouchers.issueCode] : []),
    ...(live ? ['Current run totals: ' + live.stats.received + ' FLOP claimed · ' + live.stats.inferences +
      ' settled inference sessions · ' + live.stats.spent + ' FLOP spent from selected wallet · ' + (live.stats.gatewaySpent ?? 0) + ' gateway FLOP used'] : []),
    ...(live?.options ? ['Inference settings: ' + routeLabels[live.options.route] + ' · ' +
      (live.options.singleSession ? 'one signed session · ' : live.options.repeatSigned ? 'repeat signed sessions · ' : '') +
      (live.options.useWalletBalance ? 'maximum affordable escrow' : live.options.cost + ' FLOP ceiling per session') +
      (live.options.route === 'direct' ? ' · ' + live.options.selection : '')] : []),
    ...(live?.inferenceRun.quotes ?? []).map(quote => 'Inference quote · ' + formatQuote(quote)),
    ...(offerDiscovery ? ['Signed offer feed: ' + offerDiscovery.offers + ' signed offers within escrow · ' +
      offerDiscovery.matched + ' candidate miners with matched endpoints' + (offerDiscovery.unavailable.length
        ? ' · unavailable sources ' + offerDiscovery.unavailable.join(', ') : '')] : []),
    ...(live?.inferenceRun.offerRejections ?? []).map(rejection => 'Offer check · ' + new Date(rejection.at).toISOString() +
      ' · ' + rejection.miner + (rejection.nonce == null ? '' : ' · nonce ' + rejection.nonce) +
      ' · ' + rejection.code + ' · ' + rejection.message),
    ...(openingPolicy ? ['Opening policy · ' + (openingPolicy.signedOffersOnly ? 'Signed offers only' : 'Force-open allowed') +
      ' · ' + (openingPolicy.openingFeeCeiling == null ? 'No fee ceiling' : 'Fee ceiling ' + openingPolicy.openingFeeCeiling + ' test FLOP')] : []),
    ...(live?.gatewayPending ? ['Gateway recovery: saved receipt pending'] : []),
    ...(live?.inferenceHold ? ['Direct miner recovery: channel ' + live.inferenceHold] : []),
    ...(live?.minerDirectoryIssue ? ['Miner directory: ' + live.minerDirectoryIssue] : []),
    ...(live?.lastPaidMiner ? [`Last paid miner: ${live.lastPaidMiner.label} · ${live.lastPaidMiner.miner} · ${live.lastPaidMiner.spent} FLOP · ${new Date(live.lastPaidMiner.at).toISOString()} · ${live.lastPaidMiner.tx}`] : []),
    ...(!el('notice').hidden ? ['Dashboard message: ' + el('notice').textContent] : []),
    ...(live?.steps ?? []).map(step => step.label + ' · ' + stepLabels[step.state] + (step.detail ? ' · ' + step.detail : '')),
    ...(workflow ? [
      '', 'Inference workflow (UTC)',
      [workflow.mode, routeLabels[workflow.route], workflow.model, workflow.cost == null ? 'Sizing from balance' : 'Escrow ' + workflow.cost + ' test FLOP'].filter(Boolean).join(' · '),
      ...(workflow.miner ? ['Miner: ' + (workflow.minerLabel ?? '') + ' · ' + workflow.miner] : []),
      ...(workflow.id ? ['Request ID: ' + workflow.id] : []),
      ...(workflow.channel ? ['Channel: ' + workflow.channel] : []),
      ...(workflow.tx ? ['Settlement transaction: ' + workflow.tx] : []),
      ...(workflow.spent === undefined ? [] : ['Settled test FLOP: ' + workflow.spent]),
      ...(workflow.minerPaid === undefined ? [] : ['Finalized miner payment: ' + workflow.minerPaid + ' test FLOP']),
      ...(workflow.code ? ['Inference code: ' + workflow.code] : []),
      ...workflow.history.map(step => new Date(step.at).toISOString() + ' · ' + step.phase + ' · ' + step.message),
    ] : []),
    ...(live?.events?.length ? [
      '', 'Recent activity (UTC)',
      ...live.events.slice(0, 10).map(event => new Date(event.time).toISOString() + ' · ' + event.level + ' · ' + event.message +
        (event.tx ? ' · transaction ' + event.tx : '')),
    ] : []),
  ].join('\n').replace(/\r?\nFailed WS Request:[^\r\n]*/g, '');
  try {
    await navigator.clipboard.writeText(report);
    text('copy-diagnostics', 'Copied');
    setTimeout(() => text('copy-diagnostics', 'Copy diagnostics'), 1800);
  } catch {
    el('diagnostics').value = report;
    show('diagnostics', true);
    el('diagnostics').select();
  }
}

async function manualCheck(path, body, output = 'manual-check-result') {
  if (!connected || manualCheckBusy) return;
  manualCheckBusy = true;
  text(output, 'Checking readiness…');
  show(output, true);
  render();
  let result;
  try {
    const { message, next } = await api(path, body);
    result = message + (next ? ' Suggested next check ' + time.format(next) + '.' : '');
  } catch (error) {
    result = error.message;
  } finally {
    if (path === 'check-inference') lastInferenceCheck = result;
    else lastManualCheck = result;
    text(output, result);
    manualCheckBusy = false;
    render();
  }
}
el('check-faucet').onclick = () => void manualCheck('check-faucet', {});
el('check-inference').onclick = () => void manualCheck('check-inference', { route: el('route').value, cost: el('cost').valueAsNumber }, 'inference-check-result');

function renderMinerChoice(locked) {
  const select = el('miner-choice');
  const value = select.value;
  const entry = minerDirectory?.miners.find(miner => miner.miner === value);
  el('refresh-miners').disabled = !connected || minerDirectoryBusy;
  select.disabled = !minerDirectory || locked;
  el('check-listed-miner').disabled = !entry || !connected || manualCheckBusy || minerDirectoryBusy;
  el('use-listed-miner').disabled = !snapshot.desktop || locked || minerDirectoryBusy || (!entry && value !== 'auto');
  text('use-listed-miner', entry ? 'Use selected miner' : 'Use automatic selection');
  show('miner-choice-detail', !!entry);
  if (!entry) return;
  const stamp = value => value ? time.format(value) : 'Unknown';
  const ceiling = el('cost').valueAsNumber;
  const suggestion = entry.minimum === null ? 'Published minimum unknown. Confirm the terms with the operator before selecting.'
    : entry.minimum > ceiling ? 'The minimum exceeds your manual request ceiling. Automation sizes the session from the wallet balance.'
    : 'Automation sizes the session from the wallet balance. Manual ceiling ' + ceiling + ' test FLOP.';
  text('miner-suggestion', [suggestion, entry.terms].filter(Boolean).join(' '));
  el('miner-source').href = entry.source;
  const facts = [
    ['Address', entry.miner], ['Session URL', entry.endpoint], ['Model', entry.model],
    ['Published minimum', entry.minimum === null ? 'Unknown' : entry.minimum + ' test FLOP'],
    ['Operator report', (entry.reportedOnline ? 'Online reported · ' : '') + stamp(Date.parse(entry.reportedAt)) + (entry.stale ? ' · stale' : '')],
    ['Laptop check', entry.unreachableAt > (entry.reachableAt ?? 0) ? 'Failed · ' + stamp(entry.unreachableAt) : stamp(entry.reachableAt)],
    ['Paid settlement on FLOP Scan', stamp(entry.paidAt)], ['Last paid session in this app', stamp(entry.lastSuccess)],
  ];
  el('miner-facts').replaceChildren(...facts.flatMap(([label, value]) => {
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = value;
    return [term, detail];
  }));
}

async function loadMiners(refresh = false) {
  if (!connected || minerDirectoryBusy) return;
  minerDirectoryBusy = true;
  render();
  try {
    const initial = !minerDirectory;
    minerDirectory = await api('miners', { refresh });
    const picker = el('miner-choice');
    const current = initial && snapshot.live.minerSelection === 'pinned' ? snapshot.live.inference?.miner : picker.value;
    picker.replaceChildren(new Option('Automatic (recommended)', 'auto'), ...minerDirectory.miners.map(entry =>
      new Option([entry.operator + ' ' + entry.label, entry.model, entry.minimum === null ? 'Minimum unknown' : entry.minimum + ' FLOP min',
        entry.lastSuccess ? 'Paid here' : entry.paidAt ? 'Paid on testnet' : null].filter(Boolean).join(' · '), entry.miner)));
    picker.value = minerDirectory.miners.some(entry => entry.miner === current) ? current : 'auto';
    text('miner-directory-status', minerDirectory.issue ?? (minerDirectory.checkedAt
      ? 'Listings refreshed ' + time.format(minerDirectory.checkedAt) : 'Showing bundled operator listings.'));
  } catch (error) {
    text('miner-directory-status', error.message);
  } finally {
    minerDirectoryBusy = false;
    render();
  }
}
el('refresh-miners').onclick = () => void loadMiners(true);
el('miner-choice').onchange = () => { show('listed-miner-result', false); render(); };
el('check-listed-miner').onclick = async () => {
  await manualCheck('check-inference', { route: 'direct', miner: el('miner-choice').value }, 'listed-miner-result');
  await loadMiners();
};
el('use-listed-miner').onclick = () => void act(async () => {
  const selection = el('miner-choice').value;
  const entry = minerDirectory.miners.find(miner => miner.miner === selection);
  await api('inference', entry ? { selection: 'pinned', miner: entry.miner, endpoint: entry.endpoint, model: entry.model } : { selection: 'auto' });
  el('route').value = 'direct';
  text('listed-miner-result', entry ? entry.label + ' selected for direct inference.' : 'Automatic miner selection enabled.');
  show('listed-miner-result', true);
})();

async function loadCatalog() {
  if (catalogBusy || !connected) return;
  catalogBusy = true;
  show('catalog-details', true);
  el('catalog-details').open = true;
  text('catalog-status', 'Checking the gateway catalog…');
  render();
  try {
    const { models, enrollment, checkedAt } = await api('gateway-catalog', {});
    catalogLoaded = true;
    text('catalog-summary', models.length + (models.length === 1 ? ' gateway model' : ' gateway models'));
    text('catalog-status', (enrollment ? 'New wallet enrollment is advertised.' : 'New wallet enrollment is unavailable.') +
      ' Last checked ' + time.format(checkedAt) + '. Capacity is reported by the gateway.');
    el('catalog-models').replaceChildren(...models.map(model => {
      const item = document.createElement('li');
      item.textContent = model.id + (Number.isSafeInteger(model.capacity) ? ' · ' + number.format(model.capacity) + ' tokens/min' : '');
      return item;
    }));
    el('gateway-model-options').replaceChildren(...models.map(model => new Option(model.name, model.id)));
  } catch (error) {
    text('catalog-status', error.message);
  } finally {
    catalogBusy = false;
    render();
  }
}

function selectTab(next) {
  view = next;
  for (const tab of ['console', 'inference', 'accounts', 'phone']) {
    show(tab + '-view', tab === next);
    el('tab-' + tab).setAttribute('aria-pressed', String(tab === next));
  }
  if (next === 'inference' && !minerDirectory) void loadMiners();
  if (next === 'inference' && el('route').value === 'gateway' && !catalogLoaded) void loadCatalog();
}
el('tab-console').onclick = () => selectTab('console');
el('tab-inference').onclick = () => selectTab('inference');
el('tab-phone').onclick = () => selectTab('phone');
el('tab-accounts').onclick = () => {
  selectTab('accounts');
  void refresh().catch(disconnected);
};
el('refresh-catalog').onclick = loadCatalog;
el('verify-claim-form').onsubmit = event => {
  event.preventDefault();
  void manualCheck('verify-claim', { height: el('claim-block').valueAsNumber });
};
el('run-stats').onclick = () => { lifetime = false; render(); };
el('total-stats').onclick = () => { lifetime = true; render(); };
el('settings').onsubmit = event => event.preventDefault();
el('opening-policy').oninput = () => show('opening-policy-status', false);
el('opening-policy').onsubmit = event => {
  event.preventDefault();
  const fee = el('opening-fee-ceiling');
  if (!fee.reportValidity()) return;
  void act(async () => {
    await api('inference-opening-policy', {
      signedOffersOnly: el('opening-mode').value === 'signed',
      openingFeeCeiling: fee.value === '' ? null : fee.valueAsNumber,
    });
    text('opening-policy-status', 'Opening policy saved.');
    show('opening-policy-status', true);
  })();
};
el('keep-awake').onchange = () => {
  const enabled = el('keep-awake').checked;
  void act(() => api('power', { enabled }))();
};
el('backup-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    text('backup-status', '');
    const password = el('backup-password').value;
    try {
      const result = await api('backup', { password });
      downloadJson('FLOP-Console-' + snapshot.live.wallet.address.slice(0, 8) + '.flop-backup', result);
      text('backup-status', 'Encrypted backup downloaded. Keep the password somewhere separate from the file.');
    } finally {
      el('backup-form').reset();
    }
  })();
};
el('import-method').onchange = () => {
  const phrase = el('import-method').value === 'phrase';
  show('import-json', !phrase);
  show('import-phrase-choice', phrase);
  el('import-file').required = !phrase;
  el('import-source-password').required = !phrase;
  el('import-phrase').required = phrase;
  el('import-phrase').value = '';
  el('import-source-password').value = '';
  el('import-file').value = '';
};
el('import-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    const address = el('import-address').value.trim();
    const password = el('import-password').value;
    try {
      if (el('import-method').value === 'phrase') {
        await api('import-wallet', { address, password, phrase: el('import-phrase').value });
      } else {
        const file = el('import-file').files[0];
        if (!file || file.size > 64 * 1024) throw new Error('Choose a SubWallet JSON file up to 64 KB.');
        await api('import-wallet', { address, password, file: await file.text(), sourcePassword: el('import-source-password').value });
      }
      el('import-address').value = '';
    } finally {
      for (const id of ['import-password', 'import-phrase', 'import-source-password', 'import-file']) el(id).value = '';
    }
  })();
};
el('unlock-form').onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    try {
      await api('unlock-wallet', { password: el('unlock-password').value });
    } finally {
      el('unlock-form').reset();
    }
  })();
};
el('lock-wallet').onclick = act(() => api('lock-wallet', {}));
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
el('route').onchange = () => { render(); if (el('route').value === 'gateway' && !catalogLoaded) void loadCatalog(); };
el('settings').oninput = render;
el('cost').onchange = () => {
  if (!el('cost').checkValidity()) return;
  const cost = el('cost').valueAsNumber;
  void api('inference-ceiling', { cost }).then(refresh).catch(error => showError(error.message));
};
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
    el('route').value = 'direct';
    el('miner-details').open = false;
  })();
};

let workflowToStart;
function explainStartMode() {
  const mode = el('start-session-mode').value;
  const fixed = mode !== 'continuous';
  show('start-opening-mode-label', !fixed);
  el('start-opening-mode').disabled = fixed;
  for (const field of ['escrow', 'fee']) {
    show('start-' + field + '-label', fixed);
    el('start-' + field).disabled = !fixed;
  }
  show('start-opening-fee', !fixed);
  text('start-opening-hint', mode === 'repeat'
    ? 'Keep looking for signed offers at this escrow and fee ceiling. Wait for funds between sessions when needed. Recovery fees are separate.'
    : mode === 'single'
    ? 'Wait for a signed offer, then stop inference after the session is resolved. Recovery fees are separate.'
    : el('start-opening-mode').value === 'signed'
    ? 'Wait for a signed miner offer that fits your wallet.'
    : 'If no signed offer fits, the runner can pay to open a channel before the miner accepts.');
}

function startWorkflow(target) {
  const needsInference = target !== 'claims' && !snapshot.live.inferenceRun.active;
  if (needsInference && snapshot.live.gatewayPending) {
    selectTab('inference');
    el('resume-inference').focus();
    return;
  }
  if (needsInference) {
    workflowToStart = target;
    const { signedOffersOnly, openingFeeCeiling } = snapshot.live.openingPolicy;
    el('start-opening-mode').value = signedOffersOnly ? 'signed' : 'prefer';
    const label = target === 'both' ? 'Start both' : 'Start inference';
    text('start-dialog-title', label);
    text('confirm-workflow-start', label);
    text('start-opening-fee', openingFeeCeiling === null ? 'No opening-fee ceiling configured.'
      : 'Opening-fee ceiling ' + openingFeeCeiling + ' test FLOP.');
    explainStartMode();
    el('start-dialog').showModal();
    return;
  }
  void act(() => api('start', { target }))();
}

el('start-opening-mode').onchange = explainStartMode;
el('start-session-mode').onchange = explainStartMode;
el('cancel-workflow-start').onclick = () => el('start-dialog').close();
el('start-form').onsubmit = event => {
  event.preventDefault();
  const target = workflowToStart;
  const openingMode = el('start-opening-mode').value;
  const mode = el('start-session-mode').value;
  const signedSession = mode === 'continuous' ? undefined : {
    repeat: mode === 'repeat', escrow: el('start-escrow').valueAsNumber, openingFeeCeiling: el('start-fee').valueAsNumber,
  };
  el('start-dialog').close();
  void act(() => api('start', { target, openingMode, signedSession }))();
};

function toggleWorkflow(target, active) {
  if (active) void act(() => api('stop', { target }))();
  else startWorkflow(target);
}
el('toggle-claims').onclick = () => toggleWorkflow('claims', snapshot.live.claimRun.active);
el('toggle-inference').onclick = () => toggleWorkflow('inference', snapshot.live.inferenceRun.active);
el('start-both').onclick = () => startWorkflow('both');
el('stop-both').onclick = act(() => api('stop', { target: 'both' }));
el('resume-inference').onclick = act(() => api('resume-inference', {}));
el('manual-inference-form').onsubmit = event => {
  event.preventDefault();
  if (!el('cost').reportValidity()) return;
  void act(async () => {
    await api('manual-inference', { route: el('route').value, cost: el('cost').valueAsNumber, prompt: el('manual-prompt').value });
    el('manual-prompt').value = '';
  })();
};
el('burner').onclick = act(() => {
  const accepted = confirm('Create and select a new Testnet burner on this laptop?');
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
