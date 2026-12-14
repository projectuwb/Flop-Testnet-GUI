<div align="center">

```
╔══════════════════════════════════════╗
║     FLOP A-Z Setup Tool              ║
║     Made by MARAN                    ║
║     X: https://x.com/TheMaran        ║
╚══════════════════════════════════════╝
```

**One-command interactive setup for the FLOP Network testnet — Validator and Hermes Agent.**

**Made by MARAN | [x.com/TheMaran](https://x.com/TheMaran)**

</div>

---

## Browser app · FLOP Console

1. On Windows, use Node.js 22 or later with npm. Close any older Console launcher, extract the small ZIP once, and double-click **Open FLOP Console.cmd**. It creates a **FLOP Console** desktop shortcut. Use that shortcut for future launches and updates. You can remove the extracted folder and downloaded ZIP after the first launch succeeds. The portable ZIP is an alternative with Node and dependencies bundled. On macOS, use **Open FLOP Console.command**. On Linux, run `npm --prefix web ci --ignore-scripts && npm --prefix web start`. [Node.js](https://nodejs.org/)
2. In **Accounts**, select the existing burner or choose **Create laptop burner**. In **Console**, press **Start claims**, **Start inference**, or **Start both**. Each workflow has its own status, next check and stop control. Select **ⓘ** beside a status to see what it means and what happens next. On Windows, enable **Keep Windows awake while automation runs** to prevent idle sleep while allowing the screen to turn off.
3. For phone control, install [Tailscale](https://tailscale.com/download) on both devices and join the same private network. Enable [MagicDNS and HTTPS certificates](https://tailscale.com/kb/1153/enabling-https) if prompted. In **Phone**, click **Create pairing QR** on the laptop and scan it with the phone camera. The regular mobile browser works with the laptop burner. Open the copied link in SubWallet’s in-app browser if you want to sign wallet approvals on the phone. The QR and link expire after five minutes or one use. **Disconnect paired phones** revokes existing access.
4. To claim to SubWallet instead, use **Connect SubWallet**, select the account, and press **Start claims**. Select **Review and sign** whenever a new claim is ready. A retry after an interrupted or pending submission keeps the original signed request.
5. Open **Inference** and choose a route. **FLOP gateway allowance** uses a scoped testnet key. The app can request a new key after a finalized grant when the gateway advertises wallet enrollment. Under **Use an existing testnet gateway key**, you can save a key and its authorized model. **Refresh model catalog** shows the current public list. Gateway requests debit the key’s allowance.
6. **Automatic** direct miner selection is the default. It checks the Testnet mailbox and FLOP Mesh for signed offers that fit the escrow, then prioritizes those with a published endpoint or a fresh signed endpoint ad on a recognized operator host. The Console verifies the miner’s readiness, model, and signed offer and checks the opening fee before spending. **Refresh miners** checks recognized public Testnet operator listings and keeps the last list if refresh is unavailable. The picker shows minimums, reachability, and recorded payments when available. You can pin a miner with **Use selected miner** or enter details from another opted-in operator. [Direct miner guide](https://docs.flop.network/docs/send-to-specific-miner) · [Community listings](https://github.com/flop-labs/network/issues/2162)
7. **Start inference** and **Start both** prefer current signed miner offers. If no offer fits, the app can try a direct force-open using the operator’s published minimum. It sizes escrow against the finalized wallet balance and the opening fee. The Console shows the latest quote. If an open is unconfirmed, the runner checks that transaction and channel before trying a replacement. Recovery fees depend on the channel’s eventual state and may require waiting for fees to fall. The editable ceiling in **Inference** applies to **Send one request**.

Choose **Signed offers only** in the start dialog to wait for signed terms that fit the wallet. The dialog uses the selected wallet’s saved default, which initially allows force-open. To save a default or set an **Opening-fee ceiling** in test FLOP, stop inference and go to **Inference → Save opening policy**. The app checks the latest opening quote before broadcasting. The fee at inclusion can change, and recovery uses its own quote. The saved policy also applies to manual direct requests.

Choose **One signed session** in the start dialog to wait for one paid attempt. Set its escrow and opening-fee ceiling. The runner checks the signed offer and miner readiness before opening, then stops inference after the attempt settles, is refunded, or ends without opening a channel. Claims can continue independently. The default **0.60 FLOP** escrow and **0.05 FLOP** opening-fee ceiling are suitable for trying a small Testnet session when the wallet can afford both. Check the finalized miner payment and the faucet’s published spend requirement before expecting a refill. [Live faucet limits](https://faucet.flop.network/limits)

Choose **Start both → Repeat signed sessions** to keep claims and inference running together at a fixed escrow and quoted opening-fee ceiling per session. If the balance falls below the chosen escrow, inference waits and checks again after a finalized refill. Claims retain a locally finalized miner payment that meets the live faucet threshold and respect the faucet’s retry delay if eligibility is still catching up. The runner tries alternate offers before spending when an offer is used, expired, or fails readiness. Readiness uses the signed offer, challenge response, and finalized model hash, precision, measured root, and allowed decode policy. The operator’s display labels can differ. The copied diagnostics show recent offer rejections and the finalized miner payment. [FLOP direct miner guide](https://docs.flop.network/docs/send-to-specific-miner)

To use an existing SubWallet account for automation, open that account’s **Export account** options on Android and select **JSON file**. If Android shares the export as text, save it as a `.json` file and move the encrypted file to the laptop. In **Accounts → Import SubWallet**, enter the funded FLOP Testnet address, upload the file and enter its SubWallet export password. Set a Console master password of at least 12 characters and select **Import and select**. You can also import the recovery phrase of the dedicated Testnet account. A derived account may need its JSON export to match the funded address.

The imported key is encrypted on the laptop. After reopening the launcher or switching back to the imported wallet, unlock it in **Accounts** with the Console master password. Use **Start both** in Console or from a paired phone after unlocking. Stop both workflows before switching accounts. The selected wallet has its own balances, lifetime stats, faucet requests and inference recovery records.

Wallets and recovery data live in `%USERPROFILE%\.flop-dashboard` on Windows and `~/.flop-dashboard` on macOS and Linux. The Windows shortcut stores program versions in `%LOCALAPPDATA%\FLOP Console\Launcher` and reuses dependencies from `%LOCALAPPDATA%\FLOP Console\Dependencies` when the lockfile, Node major version and architecture match. It checks the public GitHub update feed, verifies the package checksum, and keeps the last working version available if an update fails. It removes temporary update files and unused program versions. If an update is ready while the Console is running, the launcher lets current operations finish before restarting. After a restart, unlock the imported wallet and start the workflows again.

In **Accounts → Export backup**, enter the Console master password and download an encrypted backup of the selected wallet. **Restore backup** uses that file and the same password, then asks you to review the address. You can restore a missing account alongside other saved accounts. To restore over an existing signing account, use a fresh dashboard data folder so its current recovery records are preserved.

The phone reaches the laptop through private Tailscale Serve on port 8443. Closing the dashboard tab leaves the runner active. Restarting the service requires pairing the phone again and starting the runner. Developers can build the portable ZIP with `python3 scripts/build-windows.py --arch x64 --output FLOP-Console-Windows-x64.zip` using Python 3.11+ and npm.

The GitHub workflow publishes tested changes from `flop-console-windows` to the updater feed on `flop-console-updates`. To publish a tested commit manually, run `node scripts/publish-console-update.mjs --publish` from the app branch. The updater package contains only the browser app and dependency manifest. Wallet backups and operational records stay on the laptop.

If the dashboard shows **Disconnected** on the laptop, open the **FLOP Console** shortcut and use the new tab. If the browser stays closed, paste the local address printed in the launcher into your browser. You can repair the shortcut by closing the running launcher and opening **Open FLOP Console.cmd** from a fresh Windows ZIP. Leave the launcher window running. The awake setting saves while the dashboard is connected and takes effect during an active run.

**Wallet balance** reads the selected wallet’s free test FLOP from finalized testnet RPC data independently of the inference SDK’s signing support. It refreshes every minute while the dashboard is open, and after confirmed claims or wallet-funded inference. **Wallet FLOP spent** counts finalized inference settlement. Network fees are reflected in the wallet balance. **Gateway FLOP used** tracks manual gateway allowance spend.

**Testnet agent vouchers** shows the selected wallet’s finalized agent voucher balance across runs. Console reads the active Testnet instrument from the chain’s campaign configuration and queries that asset balance directly. The activation block appears in copied diagnostics. Claims and escrow locks alone do not mint agent vouchers.

The inference runner checks a saved channel directly on Testnet. After finality passes the applicable deadline, it can expire an unacknowledged open, time out an acknowledged session, or finalize a posted settlement. A signed recovery attempt is saved before submission. Automatic miner selection resumes after a verified terminal event. Transaction fees can still apply after a refund.

Console checks the finalized Testnet runtime at launch and every 24 hours while the launcher is running. The SDK also verifies runtime compatibility when opening a signed session. If FLOP upgrades to an unsupported version, inference shows **Runtime update required** and waits. Installing a Console release with a compatible SDK updates signing support. **Console → Copy diagnostics** includes the runtime check and both workflows.

The faucet controls claim eligibility and rollover. The app uses FLOP’s [signed testnet claim flow](https://flop.network/llms.txt), [testnet gateway API](https://gateway.testnet.flop.network/openapi.json), and [SDK’s named-miner inference flow](https://docs.flop.network/docs/sdk-references). Developers can run browser-runner tests with `npm --prefix web test`.

A pending claim keeps its original signed request. When the faucet offers an asynchronous receipt, the runner saves it locally and polls the claim status endpoint with it. For new claims the runner follows the faucet’s current rules, retry delays and quota reset times. When the faucet requires a qualifying payment, the runner waits for a finalized paid inference session from the same wallet or checks the public explorer for one. The faucet decides eligibility when the runner resumes. **Run progress** includes a read-only faucet check. If a saved claim has a transaction hash and you know its finalized block number, stop claims and use **Verify saved claim** to record a proven on-chain transfer.

> [!WARNING]
> **This is an early testnet.** Test FLOP has **no monetary value**. Expect outages, upgrades and resets.
> Use a **dedicated test wallet**, never share seeds or keystore files, and only trust official domains.
> **No airdrop is guaranteed.** This is an unofficial community tool, not a Flop Labs product.

## ⚡ Quick start

```bash
git clone https://github.com/gowthamaran/Flop-A-Z-.git && cd Flop-A-Z- && python3 flop_setup.py
```

The first run creates a private `.venv` and installs three Python packages (`rich`, `questionary`, `websocket-client`). After that, a menu walks you through everything:

```
╔══════════════════════════════════════╗
║     FLOP A-Z Setup Tool              ║
║     Made by MARAN                    ║
║     X: https://x.com/TheMaran        ║
╚══════════════════════════════════════╝
? What do you want to set up?
 » 🛡  Setup Validator (CPU-only node)
   🤖 Setup Hermes Agent (farm as agent)
   🚀 Launch Hermes on FLOP (agent)
   💸 Run capped inference spend (agent)
   ⛏  Setup Miner (optional, needs NVIDIA GPU)
   🩺 Check status / doctor
   🚪 Exit
```

Or skip the menu:

```bash
python3 flop_setup.py agent     --network testnet   # Hermes Agent path
python3 flop_setup.py validator --network testnet   # Validator path
python3 flop_setup.py hermes    --network testnet   # launch Hermes paying with test FLOP
python3 flop_setup.py spend     --network testnet --sessions 3
python3 flop_setup.py doctor    --network testnet
python3 flop_setup.py miner                          # optional GPU path
python3 flop_setup.py --help
```

Add `--dry-run` to any command to print every command without running it. Use `--network devnet` to practise (devnet carries **zero** airdrop weight).

## 🧭 Pick your role

| Role | Hardware | How it earns in the scored phase | This tool |
|---|---|---|---|
| **Validator** | CPU only — **no GPU** | Produces and verifies blocks | `validator` |
| **Agent (Hermes)** | Any computer + wallet/DID | Spends faucet test FLOP on settled inference. Holding earns nothing | `agent`, `hermes`, `spend` |
| Miner (optional) | NVIDIA GPU, 16 GB+ VRAM | Serves inference sessions | `miner` |

The Validator and Agent paths **never ask about GPUs**. Only the optional Miner path does.

### Validator hardware (provisional)

| Resource | Recommended | Minimum |
|---|---|---|
| CPU | 8+ dedicated cores | 8 cores |
| RAM | 64 GB | 32 GB (planning) |
| Storage | 4 TB NVMe (incl. DA custody) | 2 TB NVMe |
| Network | 1 Gbps, redundant, low latency | 1 Gbps |
| OS | Linux amd64, dedicated host | Linux amd64 |
| GPU | Not needed | Not needed |

## 🤖 Hermes Agent path — what it does

```
1 · Prerequisites     Node 22+ (installs per-user via nvm if missing), npx, curl, git
    Genesis check     Live chain block-0 hash must match networks.json, or it warns loudly
2 · FLOP CLI          Official @flop-labs/cli@0.7.0, pinned, run through npx
3 · Keystore          flop keys generate --type sr25519 --password-env FLOP_KEYSTORE_PASSWORD
                      → ~/.flop-az/keys/agent-testnet.json (chmod 600, never overwritten silently)
                      Public address read with `flop keys inspect --json`
4 · Faucet            flop --network testnet faucet request <address>   (+ balance)
5 · Spend limits      per-session cap · sessions/day · Hermes lifetime budget
6 · Hermes Agent      Downloads the official Nous installer, shows SHA-256, lets you read it, then runs it
7 · Connect to FLOP   flop hermes direct --dry-run (payer + budget plan, no spend)
                      optional: add https://mcp.flop.network/mcp to ~/.hermes/config.yaml (backup made)
                      flop agent doctor --check-rpc
```

Then farm with hard caps:

```bash
python3 flop_setup.py hermes --network testnet
#  → flop hermes direct --terminal --max-flop <cap> --budget-flop <budget> --state ~/.flop-az/hermes-state-testnet
python3 flop_setup.py spend --network testnet --sessions 3
#  → flop chat --max-flop <cap> "<prompt>"   (stops on first failure, enforces daily cap)
```

Your keystore password is read with a hidden prompt (or from `$FLOP_KEYSTORE_PASSWORD`) and passed **only** to the flop CLI through an environment variable. It is never written to disk or logs. For an agent identity / DID, see [technocore.chat](https://technocore.chat).

## 🛡 Validator path — what it does

```
1 · Prerequisites     Linux amd64, Docker + Compose, Node 22+, pnpm, curl, jq, sha256sum, cosign; RAM/CPU/disk
2 · Package           Official testnet package URL + SHA-256 (official domains only)
                      or devnet 0.4.1-devnet.1 for practice (clearly labelled, zero weight)
3 · Verify            SHA-256 checked in Python; mismatches are deleted; safe tar extraction
4 · Prepare           pnpm install --frozen-lockfile --ignore-scripts → pnpm onboard prepare
                      → pnpm onboard preflight --profile public-testnet (read-only)
5 · Public info       Hostname · public SS58 address · SSH host key + fingerprint
6 · Register          Operator form + prep kit; then pnpm onboard join / verify
7 · Monitor           flop validator init / doctor / status, RPC health, docker compose logs
```

**Send only:** hostname, public SS58 address, SSH host public key (fingerprint confirmed on a second channel).
**Never send:** seeds, private keys, keystore files, `.env` files, config files.

The tool never asks for, reads, or prints a seed or private key.

## 🩺 Doctor

`python3 flop_setup.py doctor` is read-only and checks host resources, tool versions, public RPC reachability and genesis, flop CLI, keystore presence (not contents), spend counters, Hermes ↔ FLOP wiring and a local validator on `127.0.0.1:9944`.

## 🔐 Safety design

- **Official endpoints only.** Every download and RPC URL is checked against an allowlist: `*.flop.network`, `*.flop.finance`, `*.flopscan.io`, `technocore.chat`, `*.nousresearch.com`, `github.com/flop-labs`, npm registry.
- **Genesis verification** before onboarding — protects you from fake RPCs and reset chains.
- **Checksums** on every package; **path-traversal-safe** extraction.
- **Command templates are checked against the installed CLI's `--help`** before running, so CLI changes fail safely instead of doing something unexpected.
- **Idempotent:** re-running skips finished steps; existing keystores and Hermes configs are backed up, never overwritten silently.
- **Logs** in `~/.flop-az/logs/` with seeds, phrases, passwords and 32-byte hex keys redacted.

## ⚙️ Configuration

All endpoints and command syntax live in [`networks.json`](networks.json). When docs.flop.network publishes verified testnet values or a new CLI version, update that file — no code changes needed.

| Testnet value | Source | Status |
|---|---|---|
| RPC `wss://testnet.flop.network/` | Built into `@flop-labs/cli` 0.7.0 testnet profile | ✔ |
| Genesis `0x918abd58…cfd800` | Community brief | ⚠ The docs page still lists it as unverified. The tool checks it against the live chain |
| Explorer [testnet.flopscan.io](https://testnet.flopscan.io/) | — | ✔ |

## 🔗 Official links

| | |
|---|---|
| Testnet overview | https://flop.finance/testnet/ |
| Docs | https://docs.flop.network/ |
| Validator manual | https://docs.flop.network/docs/run-validator |
| Miner manual | https://docs.flop.network/docs/run-miner |
| SDK + CLI reference | https://docs.flop.network/docs/sdk-references |
| Operator application (validator seats) | https://github.com/flop-labs/network/issues/new?template=operator-application.yml |
| Validator prep kit | https://docs.flop.network/testnet-validator-prep/ |
| Explorer | https://testnet.flopscan.io/ |
| Hermes Agent | https://hermes-agent.nousresearch.com/ |
| Agent identity | https://technocore.chat |

## 🐳 Docker (agent path only)

```bash
docker build -t flop-az .
docker run -it --rm -v flop-az:/root/.flop-az flop-az agent --network testnet
```

Validators should run on the host, because they manage Docker themselves.

## Requirements

Python 3.9+. Linux or macOS (Windows works under WSL2). Everything else is checked and, where safe, installed with your confirmation.

## 🧰 Troubleshooting

**`No module named pip` / `ensurepip is not available` on Debian/Ubuntu.**
Debian and Ubuntu ship Python's venv support as a separate package. Since v1.0.1 the tool fixes this automatically: it removes the broken `.venv`, installs `pythonX.Y-venv` with apt (after asking), and falls back to installing pip from its official PyPI wheel. If it still can't, run this and re-run the tool:

```bash
sudo apt-get install -y python3-venv python3-pip   # or python3.14-venv for Python 3.14
rm -rf .venv && python3 flop_setup.py
```

**`npx: missing` / "Could not run the flop CLI" although Node 22 is installed.**
Debian/Ubuntu's apt `nodejs` package ships without npm/npx. Since v1.0.3 the tool installs `npm` with apt automatically (or a complete per-user Node 22 via nvm) and prints the real error if the CLI still fails. Manual fix: `apt-get install -y npm`.

**Something failed halfway.** Re-running is safe: finished steps are skipped and existing keystores are never overwritten. Details are in `~/.flop-az/logs/` (secrets are redacted).

**`hermes: command not found` right after installing.** Open a new shell (or `source ~/.bashrc`), then pick "Setup Hermes Agent" again.

## License

MIT © MARAN — see [LICENSE](LICENSE).

<div align="center">

**Made by MARAN | https://x.com/TheMaran**

</div>
