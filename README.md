# rho-colab (`rho-plugin-colab`)

An independent third-party [Rho](https://github.com/YuLab-SMU/Rho) plugin (`colab.runtime`) that connects local Rho workspaces and AI Agents to remote **Google Colab CPU, GPU (`T4`, `L4`, `G4`, `A100`, `H100`), and TPU (`V5E1`, `V6E1`) runtimes** through Google's official [`google-colab-cli`](https://github.com/googlecolab/google-colab-cli).

> Rho's built-in remote Notebook places connect to persistent SSH / `serverctl` servers. Google Colab provides ephemeral on-demand cloud accelerators without native SSH — keeping it in a standalone third-party plugin lets both people and Agents share a Colab GPU without coupling Rho's core to a specific cloud vendor.

## What this plugin demonstrates for Rho plugin authors

This repository is intentionally written with **zero runtime npm dependencies** as a clean reference implementation of Rho's third-party plugin architecture (`apiVersion: 1`):

- **Strict `read` vs `native` separation**: `doctor`, `sessions`, `status`, `files`, and `read-run` are cold, non-mutating observations; `provision`, `exec`, `run-ephemeral`, `transfer`, `session-control`, and `flag-run` carry durable receipts and `changeId` idempotency so retries never allocate duplicate GPUs.
- **Long-running external CLI pattern (`runner.mjs`)**: Rho plugin workers enforce a 30-second timeout. Long operations (`provision`, `exec`, `run-ephemeral`, `install`, `transfer`) launch a detached local runner that streams bounded logs and writes plain JSON + SHA-256 provenance under `colab-runs/<runId>/`, returning a `runId` handle promptly.
- **Shared Rho work-state delegation (`context.call`)**:
  - `exec` / `run-ephemeral` delegate `document.open` to catch unsaved edits in Rho before running a local script on Colab.
  - `flag-run` delegates `annotation.create` and `graph.read` to pin a Rho Sticky Note onto a Colab plot or script so human review and Agent follow-up stay in one shared workspace.
- **Dry-run safe `rho plugin check`**: Respects `context.check` (and legacy `rho-plugin-check:` invocation IDs) so CI checks validate manifest, schemas, and host dispatch without touching cloud APIs.
- **Studio-native sandboxed HTML view (`view.html`)**: Self-contained, zero-CDN, light/dark adaptive workbench that runs both in **Plugins** and pinned as a `rho.extension.html@1` leaf in **Studio**.
- **Decentralized plugin market (`market.json`)**: Includes a valid `apiVersion: 1` market index ready for `rho plugin market add`.

## Prerequisites

1. **Rho** `>= 0.5.5` (Node `>= 22.22.0`).
2. **Official Google Colab CLI**:
   ```sh
   uv tool install google-colab-cli
   # or: pip install google-colab-cli
   ```
3. **Authenticate once in your local terminal** (never from inside an Agent):
   - **OAuth2 (default)**: run `colab sessions` once and follow the browser prompt.
   - **Application Default Credentials (`--auth adc`, best for headless/Agent workflows)**:
     ```sh
     gcloud auth application-default login \
       --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory
     ```
   The plugin defaults to `auth: "auto"`, probing OAuth2 first and falling back to ADC automatically without hanging on interactive prompts.

## Install into Rho

### Option A — Direct Git source
```sh
rho plugin add 'git+https://github.com/xiayh0107/rho-colab.git#main'
```
*(For immutable production installs, pin a 40-character commit SHA instead of `#main`.)*

### Option B — Remote plugin market
```sh
rho plugin market add https://raw.githubusercontent.com/xiayh0107/rho-colab/main/market.json
rho plugin market list
rho plugin market install <MARKET_ID> colab.runtime
```

### Option C — Local checkout / development
```sh
git clone https://github.com/xiayh0107/rho-colab.git
rho plugin check ./rho-colab
rho plugin dev ./rho-colab
```

## Operations overview

| Operation | Effect | Delegated Rho methods | Purpose |
| --- | --- | --- | --- |
| `doctor` | `read` | — | Check `colab` CLI, version, non-interactive OAuth2/ADC auth, and compute-unit balance |
| `sessions` | `read` | — | List active Colab sessions, usage rate/balance, and project `colab-runs/` records |
| `status` | `read` | — | Inspect one session's hardware, IDLE/BUSY state, attachable Colab web URL, and `/content` |
| `provision` | `native` | — | Allocate a named CPU/GPU/TPU runtime (`T4`, `L4`, `G4`, `A100`, `H100`, `V5E1`, `V6E1`) |
| `exec` | `native` | `document.open` | Execute inline Python or a local `.py`/`.ipynb` on a persistent Colab kernel; captures plots |
| `run-ephemeral` | `native` | `document.open` | Provision fresh VM, run script with args, and auto-stop unless `keep: true` |
| `read-run` | `read` | — | Poll tracked run status, runner liveness, bounded log page, and artifact SHA-256 hashes |
| `files` | `read` | — | List remote files on a Colab session (`colab ls`) |
| `transfer` | `native` | — | Upload local project files or download remote artifacts with `provenance.json` |
| `session-control` | `native` | — | `stop`, `restart-kernel`, `install` Python packages, or `export-log` (`.ipynb`/`.md`/`.jsonl`/`.txt`) |
| `stop-run` | `native` | — | Stop a local runner process (explicitly does not stop the remote Colab VM) |
| `flag-run` | `native` | `document.open`, `annotation.create`, `graph.read` | Pin a shared Rho sticky note onto a run's plot, script, or manifest |

## Security, containment & cost notes

- Third-party Rho plugins run native host code with your OS user permissions; install only packages you trust.
- All local file reads/writes are confined inside `context.projectRoot` (rejecting `..`, absolute paths, symlink escapes, `.git`, and `.rho`).
- OAuth/ADC credentials stay exclusively in your OS keyring / gcloud config and are never written to Rho receipts or `colab-runs/`.
- Active Colab VMs consume compute units while idle. Always click **Stop VM** in the workbench or call `session-control` (`action: "stop"`) when done.

## Testing

```sh
npm test
rho plugin check .
npm pack --ignore-scripts
```

## License

MIT
