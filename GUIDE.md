# `rho-colab` User Guide: Connect Google Colab GPUs to Your Rho Studio in 5 Minutes

> [中文用户指南: GUIDE.zh-CN.md](GUIDE.zh-CN.md) · [Plugin Authoring Lessons: DEVLOG.md](DEVLOG.md)

This guide is designed for **Rho users setting up `rho-colab` for the first time**. You do not need to read a protocol manual from start to finish — pick the entry point that matches what you want to accomplish right now, and use the short **"Check it worked"** step after each action to confirm you are on track.

![rho-colab cooperative workflow tour in Rho Studio](docs/assets/colab-studio-tour.gif)

*What you will have running in 5 minutes: official `rho.editor` on the left, `Colab Compute Deck` top-right, and auto-registered Tesla T4 outputs in official `rho.table` (AG Grid), `rho.media`, and `rho.scatter` bottom-right.*

---

## 1. Choose Your Path

| What I want to do right now | Jump to |
| --- | --- |
| Install and connect Google Colab to Rho from scratch | [2. Three Mental Models](#2-three-mental-models-to-avoid-the-usual-traps) → [3. Install & Configure](#3-install--configure-pick-what-fits-your-setup) |
| Walk through my first real GPU workflow (Editor → T4 → Table/Media → Selection Rerun) | [4. Your First Cooperative Workflow](#4-your-first-cooperative-workflow-in-rho-studio) |
| Share a Colab GPU safely with Claude Code, Codex, or another MCP Agent | [5. Working Alongside an AI Agent](#5-working-alongside-an-ai-agent) |
| Fix an issue (login prompt, 401/403, proxy, missing plot, billing worries) | [6. Troubleshooting by What You See](#6-troubleshooting-by-what-you-see) |

---

## 2. Three Mental Models to Avoid the Usual Traps

If you already know Google Colab in a browser and Rho's Studio views, three quick mental-model bridges make everything else obvious:

1. **`colab.runtime` is a compute bridge, not a second IDE.**
   * Keep editing Python in Rho's official **`rho.editor`**, sorting/filtering results in **`rho.table` (AG Grid)**, inspecting figures in **`rho.media`**, plotting in **`rho.scatter`**, and pinning native Rho spatial sticky notes.
   * The **Colab Compute Deck** handles only what your local machine cannot: provisioning/stopping remote Colab VMs, shipping your Rho script and active table selections to the cloud GPU, and registering remote outputs back into Rho `Files`.
2. **One Colab session = one persistent remote Jupyter kernel.**
   * Repeated runs against the same session name (e.g. `gpu-1`) **keep imported modules, variables, and GPU memory alive**. Only **Restart** (resets the kernel, keeps the VM) or **Stop VM** (releases the billable VM) clears state.
3. **Common misconception: `colab auth` is NOT CLI sign-in.**
   * `colab auth` injects GCP credentials *inside the remote VM* (for Drive/BigQuery).
   * Signing the local CLI into your Google account uses either **OAuth2 (`colab sessions`)** or **GCP Application Default Credentials (`gcloud auth application-default login`)**, covered below.

---

## 3. Install & Configure (Pick What Fits Your Setup)

### Step 1: Install the official `google-colab-cli`

Using `uv` (recommended — isolated tool environment):
```sh
uv tool install google-colab-cli
```
Or with `pip`:
```sh
pip install google-colab-cli
```

> **Check it worked**: run `colab version` (subcommand `version`, not `--version`). Seeing `Version: 0.8.1` (or newer) confirms installation.  
> *Note*: If `~/.local/bin` is not on your shell `PATH`, `rho-colab` still checks `~/.local/bin/colab` automatically.

### Step 2: Authenticate once in your local terminal

Always run authentication yourself in a local terminal — never ask an Agent to run interactive browser OAuth. Pick whichever fits your workflow:

#### Option A — Quickest for personal interactive use: OAuth2
```sh
colab sessions
```
Open the printed Google URL in your browser, approve access, and paste the authorization code back into the terminal. Credentials are cached in your OS keyring.

> **Check it worked**: run `colab whoami` and confirm your Google email and the `colaboratory` scope appear.

#### Option B — Most reliable for AI Agents & headless runs: GCP ADC
If you have `gcloud` installed:
```sh
gcloud auth application-default login \
  --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory
```
*(All four scopes are required: `colaboratory` and `userinfo.email` by Colab's backend, and `openid` + `cloud-platform` by `gcloud`.)*

> **Check it worked**: run `colab --auth=adc whoami` and `colab --auth=adc usage`. Seeing your email and `Current balance: ... compute units` confirms both auth and network connectivity.

*(The plugin defaults to `auth: "auto"` and probes OAuth2 and ADC in parallel without hanging on prompts.)*

#### Behind a corporate/campus proxy or on Windows?
* Export `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` in the shell that starts Rho.
* **Rho `>= 0.5.17`** forwards standard proxy variables and XDG/Windows user config directories into plugin workers while continuing to withhold Rho service tokens and arbitrary secret env vars.

### Step 3: Install `colab.runtime` into Rho

#### From the Rho UI (recommended)
1. Open your project in Rho and navigate to **Plugins → Third-party plugins → Plugin markets**.
2. Add the market URL:
   ```text
   https://raw.githubusercontent.com/xiayh0107/rho-colab/main/market.json
   ```
3. Click **Install** on **Google Colab Runtime (`0.2.0`)**, then click **Open in Studio**.

#### From the CLI
```sh
# Option A: Remote plugin market (verifies manifest ID, version, and pinned commit)
rho plugin market add https://raw.githubusercontent.com/xiayh0107/rho-colab/main/market.json
rho plugin market list
rho plugin market install <MARKET_ID> colab.runtime

# Option B: Direct pinned Git source
rho plugin add 'git+https://github.com/xiayh0107/rho-colab.git#446b06ebf7de50ec67ebdbc1f3fc8cd7f1192826'
```

> **Check it worked**: Once installed, **Plugins → Third-party plugins** displays the verified market card below. Click **Open in Studio** and confirm the green identity pill (`● researcher@example.com · ...`) and Compute Units pill (`... CU · 0.00/hr`) appear — with **zero billable VMs started yet**.

![Google Colab Runtime installed from remote market in Rho Plugins](docs/assets/plugins-install-card.png)

---

## 4. Your First Cooperative Workflow in Rho Studio

Try this 5-minute loop to see how `colab.runtime` cooperates with Rho's built-in plugins instead of replacing them:

### 1. Create and edit a script in official `rho.editor`
Create `sweep_demo.py` in your project (or type `sweep_demo.py` in the Deck's `Connected to Rho Studio` card and click **Open in Editor**):

```python
import csv, os
import torch
import matplotlib.pyplot as plt

selected = [s for s in os.environ.get("RHO_SELECTED_ENTITIES", "").split(",") if s]
device = "cuda" if torch.cuda.is_available() else "cpu"
gpu = torch.cuda.get_device_name(0) if device == "cuda" else "CPU"
print(f"Running on {gpu} | selected={selected}")

trials = [
    ("trial_01", 32, 0.003, 0.48, 0.81),
    ("trial_02", 64, 0.001, 0.29, 0.91),
    ("trial_03", 64, 0.0005, 0.22, 0.95),
    ("trial_04", 128, 0.0003, 0.20, 0.96),
]
rows = [
    {"trial_id": t, "batch": b, "lr": lr, "val_loss": loss, "accuracy": acc}
    for t, b, lr, loss, acc in trials
    if not selected or t in selected
]

with open("/content/sweep_metrics.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
    w.writeheader()
    w.writerows(rows)

fig, ax = plt.subplots(figsize=(5, 3))
ax.plot([r["val_loss"] for r in rows], [r["accuracy"] for r in rows], "o-")
ax.set_title(f"Colab {gpu} ({len(rows)} trials)")
ax.set_xlabel("val_loss")
ax.set_ylabel("accuracy")
plt.tight_layout()
plt.show()
```

Save the file (`⌘S` / `Ctrl+S`) and click **Sync** in **Colab Compute Deck**. The bridge card automatically shows `sweep_demo.py · v1 · saved`.

### 2. Provision a runtime and run the script
1. Under **Colab Runtimes**, pick a name (`gpu-1`), select `CPU` or `GPU · T4` (or `L4`/`A100`/`H100` on Pro/Pro+), and click **Start runtime**.
2. Once the green session card appears, click **Run on Colab**.
3. The run output streams below, and the matplotlib plot is automatically captured to `colab-runs/<runId>/plot.png` and registered in Rho `Files`.

### 3. Open results in official `rho.media`, `rho.table`, and `rho.scatter`
1. Under **Runs & Rho Artifacts**, click **Open in Rho Media** next to `plot.png` — Rho splits the pane and opens your T4 plot in official `rho.media` where you can zoom or pin region sticky notes.
2. Switch to **Remote /content**, click **List /content**, and click **Pull & Register** on `sweep_metrics.csv`.
3. Back in **Runs & Rho Artifacts**, click **Open in Rho Table** and **Plot (...)** — you now have `rho.editor` on the left, **Colab Compute Deck** top-right, and live **AG Grid (`rho.table`) + `rho.media` + `rho.scatter`** bottom-right.

### 4. Close the loop: select rows in AG Grid → rerun only those rows on Colab
1. Check `trial_03` and `trial_04` inside official **`rho.table`** (AG Grid).
2. Click **Sync** in **Colab Compute Deck**. The card immediately displays:
   > `Live selection from Rho Tables / Charts: 2 selected in sweep_metrics.csv: trial_03, trial_04`  
   > `☑ Pass via RHO_SELECTED_ENTITIES`
3. Click **Run on Colab** again — the remote GPU prints `selected=['trial_03', 'trial_04']` and re-executes only your chosen subset.

![Multi-pane Rho Studio in light mode: rho.editor + Colab Compute Deck showing live selection + AG Grid table](docs/assets/studio-overview-light.png)

*Selecting `trial_03` and `trial_05` in official `rho.table` immediately surfaces them inside `Colab Compute Deck` for targeted GPU reruns.*

| Dark Mode · Official `rho.media` (Tesla T4 figure) | Dark Mode · Official `rho.scatter` (cross-brushed points) |
| --- | --- |
| ![Tesla T4 plot in official rho.media](docs/assets/studio-media-dark.png) | ![Cross-brushed scatter plot in official rho.scatter](docs/assets/studio-scatter-dark.png) |

### 5. Release your VM when finished
Click **Stop VM** → **Confirm stop** on the session card and check that your usage pill returns to `0.00/hr`.

---

## 5. Working Alongside an AI Agent

`colab.runtime` ships a dedicated Agent Skill ([SKILL.md](SKILL.md)) discovered automatically over Rho's MCP connection. Try prompts like:

* *"Check `workspace-context` and `sessions` in `colab.runtime` to see which script I have open, which table rows I selected, and whether a Colab GPU is already running."*
* *"Re-run `sweep_demo.py` on `gpu-1` for the rows I selected in `sweep_metrics.csv`, pull `/content/sweep_metrics.csv` to `colab-runs/downloads/sweep_v2.csv`, and compare it against the first run using Rho's `data.compare`."*
* *"Export `gpu-1`'s session log to `colab-runs/exports/gpu-1.ipynb`, open it in Editor, and stop the VM."*

Built-in safety boundaries:
* **Dirty-buffer protection**: If you have unsaved edits in `rho.editor`, `exec` refuses to silently execute stale disk bytes unless `allowUnsaved: true` is explicitly passed.
* **No duplicate GPU billing on retries**: Every billable write uses a durable `changeId` receipt so lost replies are observed via `extension.read` / `read-run` instead of re-allocating another VM.
* **Strict project confinement**: Transfers and exports stay strictly inside `projectRoot` (rejecting `..`, absolute paths, symlink escapes, `.git`, and `.rho`).

---

## 6. Troubleshooting by What You See

| What you see | Why it happens | What to do next |
| --- | --- | --- |
| Red pill `CLI not installed` | `colab` is not installed or not in `PATH` / `~/.local/bin` | Run `uv tool install google-colab-cli`, verify `colab version`, then click **Sync** |
| Amber pill `Sign in required` | Local CLI has neither cached OAuth2 nor ADC credentials | Run `colab sessions` (OAuth2) or the `gcloud` ADC command in your own terminal |
| `401` / `403` errors | ADC is missing `colaboratory` or `userinfo.email`, or token expired | Check `colab --auth=adc whoami` and re-run `gcloud auth application-default login` with all 4 scopes |
| `400` when requesting `A100` / `H100` / `TPU` | No quota or tier entitlement for that accelerator on this account | Retry with `GPU · T4` or `CPU` |
| Error: `has unsaved edits in Rho` | Unsaved edits exist in your `rho.editor` buffer | Save (`⌘S`/`Ctrl+S`) in `rho.editor` first, or check `Allow unsaved buffer` if you intentionally want the disk copy |
| Script plotted a figure, no `plot.png` captured | `matplotlib.use('Agg')` suppressed IPython inline `display_data` | Remove `matplotlib.use('Agg')` and keep default inline plotting with `plt.show()` |
| Run status turns `unknown` after a timeout | Worker exited before confirmation; Rho will not blindly replay | Click the run chip under **Runs & Rho Artifacts** (`read-run`) and click **Sync** to inspect the remote session |
| Compute units still burning after `Stop local client` | `stop-run` stops only the local CLI runner, not the remote Colab VM | Click **Stop VM → Confirm stop** on the runtime card to release billing |

---

## 7. Ideas to Explore Next

* **Compare two GPU runs natively**: Pull two CSVs from different runs and use Rho's built-in `data.compare` to inspect row-level regressions.
* **Attach the browser Colab UI to the same VM**: Click **URL** on a live session card to get a direct Colab link that attaches to your existing CLI VM without spinning up a second runtime.
* **Export a clean notebook for collaborators**: Use **Packages & Export → Export & open in Editor** to turn your interactive GPU session into a reproducible `.ipynb`.
* **Build your own remote-compute plugin**: Read [DEVLOG.md](DEVLOG.md) and [rho-bridge.mjs](rho-bridge.mjs) to adapt this exact pattern to Slurm, Modal, RunPod, or an internal cluster.
