# rho-colab (`rho-plugin-colab`)

An independent third-party [Rho](https://github.com/YuLab-SMU/Rho) plugin (`colab.runtime`) that connects Rho's built-in **Documents**, **Files**, **Tables**, **Charts**, **Media**, **Selections**, and **Studio** views to remote **Google Colab CPU, GPU (`T4`, `L4`, `G4`, `A100`, `H100`), and TPU (`V5E1`, `V6E1`) runtimes** through Google's official [`google-colab-cli`](https://github.com/googlecolab/google-colab-cli).

> **Design philosophy (v0.2.0):** A good Rho plugin should **not** be a self-contained toy IDE trapped inside an iframe. `colab.runtime` owns only what no built-in plugin owns — the remote Google Colab VM lifecycle and CLI bridge — and delegates editing, artifact versioning, tables, charts, images, selections, and spatial sticky notes back to Rho's official plugins.
>
> **New here?** Follow the step-by-step **[User Guide (GUIDE.md)](GUIDE.md)** ([中文用户使用指南 GUIDE.zh-CN.md](GUIDE.zh-CN.md)) to install, authenticate, and run your first multi-pane Colab GPU workflow in 5 minutes.
>
> **Building your own Rho plugin?** Read the architectural post-mortem and lessons learned in **[DEVLOG.md](DEVLOG.md)** ([中文开发心得 DEVLOG.zh-CN.md](DEVLOG.zh-CN.md)).

![rho-colab cooperative workflow inside Rho Studio: rho.editor + Colab Compute Deck + AG Grid Table + Tesla T4 Media Plot + linked Scatter Plot](docs/assets/colab-studio-tour.gif)

*Multi-pane Rho Studio workflow: edit `sweep_t4.py` in official `rho.editor` (left), manage Colab T4 & live table selections in `Colab Compute Deck` (top-right), and inspect auto-registered GPU outputs in official `rho.table` (AG Grid), `rho.media`, and `rho.scatter` (bottom-right).*

| Light Mode · Editor + Colab Deck + AG Grid (`trial_03`, `trial_05` selected) | Dark Mode · Official `rho.media` (Tesla T4 plot) & `rho.scatter` (linked points) |
| --- | --- |
| ![Studio overview in light mode](docs/assets/studio-overview-light.png) | ![Studio media in dark mode](docs/assets/studio-media-dark.png) |

## How `colab.runtime` cooperates with official Rho plugins

```text
  Rho Documents (rho.editor) ──► workspace-context / document.open (reads active script + dirty guard)
                                          │
  Rho Tables/Charts selection ──► interaction.selection.read (injects RHO_SELECTED_ENTITIES into GPU)
                                          │
                                          ▼
                             [ Colab Compute Deck (colab.runtime) ]
                                  (google-colab-cli + runner.mjs)
                                          │
                     auto resource.register (SHA-256 immutable snapshot)
                                          │
         ┌────────────────────────────────┼────────────────────────────────┐
         ▼                                ▼                                ▼
  Rho Media (rho.media)        Rho Tables (rho.table / AG Grid)    Rho Charts (rho.scatter)
  Captured T4 plots +          Pulled CSV/JSON metrics +           Linked scatter plots +
  region sticky notes          data.compare + row selection        cross-brushed entities
```

- **No fake `<textarea>` code editor**: Edit `.py` / `.ipynb` scripts in Rho's official `rho.editor@0.2.0` (CodeMirror, shared buffer, undo, line sticky notes). The Colab Deck reads open editors via `composition.read` + `document.read` and refuses dirty unsaved edits unless explicitly overridden.
- **First-class Rho Resources**: Captured matplotlib PNGs and downloaded `.csv` / JSON-rows tables are automatically registered via `resource.register` at their exact SHA-256 digest, unlocking official `rho.media`, `rho.table` (AG Grid), `rho.scatter`, and `data.compare` without writing a single line of table or plotting UI in this plugin.
- **Selection-driven GPU reruns**: Select anomalous rows in official `rho.table` or points in `rho.scatter`; `colab.runtime` reads `interaction.selection.read` on `linked:<id>@<version>` and passes them into the remote Colab kernel via `RHO_SELECTED_ENTITIES`.
- **Non-destructive Studio layout routing**: `open-in-studio` uses conditional `composition.apply` to open official `rho.editor`, `rho.table`, `rho.media`, and `rho.scatter` panes alongside the Colab Deck without discarding existing user views.
- **Zero runtime npm dependencies**: Pure Node 22 ESM, detached `runner.mjs` for >30 s jobs, strict `projectRoot` containment, dry-run `context.check` support, and a pinned `market.json` for decentralized installation.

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

## Install into Rho

### Option A — Remote plugin market
```sh
rho plugin market add https://raw.githubusercontent.com/xiayh0107/rho-colab/main/market.json
rho plugin market list
rho plugin market install <MARKET_ID> colab.runtime
```

### Option B — Direct Git source
```sh
rho plugin add 'git+https://github.com/xiayh0107/rho-colab.git#main'
```

### Option C — Local checkout / development
```sh
git clone https://github.com/xiayh0107/rho-colab.git
rho plugin check ./rho-colab
rho plugin dev ./rho-colab
```

## Operations overview

| Operation | Effect | Delegated Rho methods | Role in the ecosystem |
| --- | --- | --- | --- |
| `workspace-context` | `read` | `composition.read`, `document.read`, `resource.list`, `interaction.selection.read`, `annotation.list` | Read open Studio editors, table selections, registered artifacts & native notes |
| `doctor` | `read` | — | Cold-check `colab` CLI, version, non-interactive OAuth2/ADC auth & CU balance |
| `sessions` | `read` | — | List active Colab VMs, burn rate/balance & tracked `colab-runs/` |
| `status` | `read` | — | Inspect one VM's hardware, IDLE/BUSY state, attachable web URL & `/content` |
| `provision` | `native` | — | Allocate named CPU/GPU/TPU VM with idempotent `changeId` |
| `exec` | `native` | `document.open`, `resource.register`, `interaction.selection.read` | Run script/code on Colab, guard unsaved buffers, inject selections & register plots |
| `run-ephemeral` | `native` | `document.open`, `interaction.selection.read` | Provision → run script → auto-stop VM unless `keep: true` |
| `read-run` | `read` | — | Cold-poll detached runner status, bounded log page & registered resources |
| `files` | `read` | — | List remote `/content` files on a Colab VM |
| `transfer` | `native` | `resource.register` | Upload/download files; auto-registers pulled CSV/JSON-rows/images in Rho Files |
| `register-artifact` | `native` | `resource.register` | Register any existing project `.csv`/JSON-rows/image/PDF in Rho Files |
| `open-in-studio` | `native` | `composition.read`, `composition.apply`, `document.open`, `resource.register` | Open official `rho.editor`, `rho.table`, `rho.media`, or `rho.scatter` beside the Deck |
| `session-control` | `native` | — | `stop`, `restart-kernel`, `install` packages, or `export-log` (`.ipynb`/`.md`) |
| `stop-run` | `native` | — | Terminate local runner client (explicitly does not stop the remote VM) |
| `flag-run` | `native` | `document.open`, `annotation.create`, `graph.read` | Programmatic Agent sticky-note handoff on a run's plot or script |

## Security, containment & cost notes

- Third-party Rho plugins run native host code with your OS user permissions; install only packages you trust.
- All local reads/writes are confined inside `context.projectRoot` (rejecting `..`, absolute paths, symlink escapes, `.git`, and `.rho`).
- OAuth/ADC credentials stay in your OS keyring / gcloud config and are never persisted into Rho receipts or `colab-runs/`.
- Active Colab VMs consume compute units while idle. Always click **Stop VM** or call `session-control` (`action: "stop"`) when done.

## License

MIT
