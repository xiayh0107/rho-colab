---
name: colab-runtime
description: Provision and operate remote Google Colab CPU, GPU, and TPU runtimes from a shared Rho project via google-colab-cli without losing work-state continuity.
---

# Google Colab Runtime in Rho (`colab.runtime`)

This independent plugin connects a local Rho workspace to remote Google Colab VMs through the official `google-colab-cli` (`colab`). Colab owns the remote Jupyter kernel and VM billing lifecycle; Rho owns the project files, unsaved document buffers, sticky notes, and durable invocation receipts.

## 1. Read before you spend compute
1. Call `extension.describe` for `colab.runtime` and keep its 64-character `digest`.
2. Call `doctor` (read-only) first if CLI/auth health is unknown. It never starts a VM and never prompts interactively.
   - If `authenticated: false`, stop and ask the user to authenticate in their own terminal (`colab sessions` for OAuth2, or `gcloud auth application-default login` with the `colaboratory` scope for `--auth adc`). Never guess credentials or run interactive OAuth from an Agent.
3. Call `sessions` (read-only) to inspect existing active VMs, compute-unit balance/burn rate, and tracked `colab-runs/` records. **Reuse an existing compatible session instead of allocating a second billable VM.**

## 2. Provision and execute safely
- **Stable `changeId` for every native write**: `provision`, `exec`, `run-ephemeral`, `transfer`, and `session-control` are billable or state-changing (`effect: "native"`). Always supply a deterministic `changeId`. If a reply is lost or timed out, call `extension.read` or `read-run` — **never replay `provision` or `exec` under a new `changeId`**, or you risk allocating a second GPU VM.
- **Explicit hardware tiers**:
  - `provision` accepts `gpu: "T4" | "L4" | "G4" | "A100" | "H100"` or `tpu: "V5E1" | "V6E1"` (omit both for CPU). Confirm with the user before provisioning high-cost accelerators (`A100`, `H100`, `V6E1`) or `highMem: true`.
  - Always pick a descriptive lowercase `session` name (e.g. `train-t4`).
- **Persistent remote kernel**: Variables, imports, and GPU memory persist across `exec` calls in the same session. Build state incrementally instead of re-importing or reloading large datasets every call.
- **Unsaved Rho edits**: `exec` and `run-ephemeral` delegate `document.open` to detect dirty unsaved buffers in Rho before running a local `.py`/`.ipynb` file. Save edits in Rho rather than bypassing with `allowUnsaved: true` unless the disk version is explicitly intended.
- **Long jobs never block the 30 s worker limit**: Operations spawn a detached local runner writing `colab-runs/<runId>/run.json` and `output.log`. When `run.status === "running"`, poll `read-run` with `{ runId, offset }` until terminal (`completed`, `failed`, `stopped`, or `unknown`).

## 3. Bring results back into shared Rho work state
- `exec` captures matplotlib/seaborn plots automatically into `colab-runs/<runId>/plot.png` (with SHA-256 provenance). Inspect them with Rho's native `figure.read` or `visual.read`.
- Pull remote files from `/content/...` with `transfer` (`direction: "download"`). Every download stays confined to the project directory and writes `provenance.json`.
- Export a full reproducible notebook from a session with `session-control` (`action: "export-log"`, `outputPath: "colab-runs/exports/<session>.ipynb"`).
- Pin human/Agent handoff notes directly onto a run's plot or script with `flag-run` (delegates `annotation.create` and `graph.read`).

## 4. Release compute when done
- Call `session-control` with `{ action: "stop", session }` as soon as GPU work finishes, or use `run-ephemeral` (which tears down the VM automatically unless `keep: true`).
- Note that `stop-run` only terminates the local CLI client process; it does **not** release the remote Colab VM.

## 5. Open the workbench in Studio
To place the Colab workbench beside Notebook, Files, or Editor in Studio, call `composition.read`, then conditionally call `composition.apply` with a leaf view:
- `component`: `"rho.extension.html"`
- `version`: `"1"`
- `bindings`: `{}`
- `props`: `{ "title": "Colab Runtime", "pluginId": "colab.runtime", "expectedDigest": "<64-char digest>", "entryId": "workbench" }`
