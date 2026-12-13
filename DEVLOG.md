# Building a Cooperative Third-Party Rho Plugin: Lessons from `rho-colab` (v0.1 → v0.2)

> [中文开发心得请看 DEVLOG.zh-CN.md](DEVLOG.zh-CN.md)

This note records what actually happened while building **`rho-colab`** (`colab.runtime`) from scratch as an independent third-party Rho plugin (`apiVersion: 1`), testing it against real Google Colab Tesla T4 GPUs, and refactoring it after our first Studio screenshot exposed a fundamental design mistake.

If you are building your own third-party Rho plugin (for Slurm, Modal, DuckDB, Snakemake, Weights & Biases, or an internal lab tool), these lessons will save you days of trial and error.

---

## 1. The Biggest Trap: Building a "Toy Mini-IDE" Inside an Iframe

Our first working prototype (`v0.1.0`) passed every unit test, ran real PyTorch code on a Google Colab Tesla T4, captured matplotlib PNGs, and rendered with zero console errors in Chrome.

**Yet the moment we looked at the Studio screenshot, it was obvious the design was wrong.**

In `v0.1.0`, `view.html` occupied the entire Studio pane by itself and quietly rebuilt four things Rho's official plugins already do far better:
- A crude `<textarea>` for writing Python — bypassing **`Documents` (`rho.editor@0.2.0`)**, which already has CodeMirror, shared multi-view unsaved buffers, undo history, and line-anchored sticky notes.
- Plain filename chips (`plot.png · 20454 B`) and an inline HTML file table — bypassing **`Files` (`resource.register`) → `Tables` (`rho.table@0.2.0` AG Grid + `data.compare`) / `Charts` (`rho.scatter@0.2.0`) / `Media` (`rho.media@0.2.0`)**.
- A custom sticky-note input box at the bottom of the iframe — bypassing Rho's native **Tactile Spatial Sticky Notes** anchored directly to code lines, table rows/columns, and image regions.

**Core lesson:** A Rho plugin is not a web app parked inside someone else's sidebar. **Own only what no built-in plugin owns, and delegate everything else back to the ecosystem.**

In `v0.2.0`, we deleted the fake code editor, deleted the fake sticky-note form, shrunk the UI into a focused **Colab Compute Deck**, and wired four concrete bridges into Rho's official plugins ([`rho-bridge.mjs`](rho-bridge.mjs)):

1. **Read official `Documents` instead of asking users to re-type paths**: `workspace-context` delegates `composition.read` + `document.read` so the Deck automatically sees whichever `.py`/`.ipynb` is open in `rho.editor` (including whether it has unsaved edits). `exec` delegates `document.open` to refuse running stale disk bytes over a dirty Rho buffer.
2. **Promote remote outputs into first-class `Files` resources**: When Colab captures a `.png` plot or downloads a `.csv` / JSON-rows table, `host.mjs` computes its SHA-256 and delegates `resource.register`. With zero table or chart code inside `rho-colab`, our GPU outputs instantly work in official **`rho.table` (AG Grid)**, **`rho.scatter`**, **`rho.media`**, and **`data.compare`**.
3. **Consume human selections back from `Tables` & `Charts`**: When a human checks two rows (`trial_03`, `trial_05`) in official AG Grid — or brushes points in `rho.scatter` — `colab.runtime` reads `interaction.selection.read` on Rho's shared linked channel and injects `RHO_SELECTED_ENTITIES=trial_03,trial_05` into the remote Colab kernel via `--env`.
4. **Compose official panes non-destructively**: `open-in-studio` uses conditional `composition.read` + `composition.apply` (`expectedVersion` + `context.changeId()`) to place `rho.editor`, `rho.table`, `rho.media`, and `rho.scatter` beside the Colab Deck without wiping existing user tabs or splits.

That turned the workspace from one lonely iframe into a real cooperative loop:
**Edit in `rho.editor` → Run on Colab T4 → Inspect in `rho.table` / `rho.media` / `rho.scatter` → Select outlier rows → Re-run only those rows on Colab T4.**

![v0.2.0 cooperative multi-pane Studio: rho.editor + Colab Compute Deck + AG Grid selection](docs/assets/studio-overview-light.png)

![v0.2.0 dark mode: official rho.scatter highlighting selected rows live](docs/assets/studio-scatter-dark.png)

---

## 2. Six Real-World Pitfalls We Hit (and How to Avoid Them)

### Pitfall 1: The 30-second plugin worker timeout (and `console.run` scope)
Rho runs `host.mjs` in a disposable child process with a default `extensions.timeoutMs` of **30 seconds**. Provisioning a Colab GPU or running a training script easily exceeds 30 seconds. Meanwhile, Rho's built-in `console.run` is `browser:local`-only, so an Agent calling `extension.call` cannot delegate to it.

* **Pattern that works**: Spawn a tiny detached local runner (`runner.mjs`, `detached: true`, `child.unref()`) that writes plain project files (`colab-runs/<runId>/run.json`, bounded `output.log`, `provenance.json`). Wait up to `waitMs` (capped at `18 s`) for fast commands, then return the `runId` handle promptly so callers poll `read-run` (`effect: "read"`).
* **Subtle race we caught in tests**: Never write `pid: null` into `run.json` before `spawn()` if your `read-run` checks `process.kill(pid, 0)` — the first poll can run before the child boots and falsely mark the job `unknown`! Write `spec.json` first, `spawn()` the runner, then write initial `run.json` with `{ flag: 'wx' }` and the real `child.pid`.

### Pitfall 2: Official CLI interactive prompts hang headless workers
Calling `colab sessions` or `colab whoami` when OAuth2 is not signed in prints a browser URL and blocks on `Enter the authorization code:` until the 30 s worker timeout kills it.

* **Fix**: Always spawn external CLIs with `stdio: ['ignore', 'pipe', 'pipe']` (closed stdin) so interactive prompts abort immediately instead of hanging, detect auth-prompt patterns cleanly, and probe `oauth2` and `adc` in parallel under `auth: "auto"`.

### Pitfall 3: Exact protocol contracts beat guesses every time
Three things we only caught by running against a live Rho service and real `google-colab-cli 0.8.1`:
1. **Shared selection channel truncation**: Rho's `interaction.selection.set` caps `scope.id` at 128 chars. Two raw 64-char SHA-256s (`linked:<64>@<64>` = 136 chars) fail schema validation! Rho's shell truncates each part to 40 chars (`linked:${part(id)}@${part(version)}`, 88 chars total).
2. **`annotation.list` returns a top-level JSON array**, and **`resource.list` requires an `operationId`** (it lists Core operation outputs; for all registered project resources, use `observation.snapshot`).
3. **`google-colab-cli` session output** uses `[name] endpoint | Hardware: T4 | Shape: Standard | Variant: GPU | Status: IDLE`, and `matplotlib.use('Agg')` suppresses IPython's inline `display_data` image payload so `--output-image` saves nothing unless you keep the default inline backend!

### Pitfall 4: Worker environment variables & dry-run `rho plugin check`
Dogfooding `rho-colab` immediately revealed two real DX gaps in Rho itself (fixed upstream in Rho commit `8108c822`):
1. Plugin workers intentionally strip service tokens and arbitrary secret env vars, but originally also stripped `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`, `XDG_CONFIG_HOME`, and Windows `USERPROFILE` / `APPDATA` — breaking cloud CLIs behind proxies or on Windows.
2. `rho plugin check` invokes every declared operation with sample inputs. Always honor `context.check` (plus `String(context.invocationId).startsWith('rho-plugin-check:')` for compatibility with Rho 0.5.5–0.5.16) so CI checks validate inputs and dispatch without provisioning real cloud VMs.

### Pitfall 5: Always read your real Chrome screenshots
Passing assertions did **not** catch three CSS bugs we spotted immediately by inspecting the rendered PNGs:
- `.field { display: flex }` overrode the browser default `[hidden] { display: none }`, leaving hidden inputs visible until we added `[hidden] { display: none !important; }`.
- An empty-state card inside `display: grid` sat in one narrow column until we gave `.empty` `grid-column: 1 / -1`.
- Narrow split panes (~550 px wide) punish bloated multi-column forms; designing the view as a compact deck from the start made it fit cleanly beside `rho.editor` and `rho.table`.

### Pitfall 6: Keep billing and identity boundaries honest
Every `provision` and `exec` uses `effect: "native"` so Rho retains durable `changeId` receipts — retrying a lost network reply observes the original VM/run instead of billing a second GPU. And `stop-run` explicitly states it only terminates the local CLI client and never pretends to stop the remote Colab VM.

---

## 3. Checklist for Your Own Rho Third-Party Plugin

Before shipping your plugin, ask five questions:
1. **Did I reinvent something Rho already owns** (editor, table, scatter plot, image viewer, sticky notes)? If yes, delete it and delegate to `document.open`, `resource.register`, and `composition.apply`.
2. **Can other Rho plugins consume my outputs?** Register images/PDFs as `media` and CSV/JSON-rows as typed `table` resources with stable entity keys.
3. **Can my plugin consume user intent from other plugins?** Read `composition.read`, `document.read`, and `interaction.selection.read`.
4. **Does every operation >10 s return a tracked handle promptly** and recover cleanly on retry via `changeId`?
5. **Did I actually inspect a multi-pane Studio screenshot in Chrome** (Light and Dark mode) alongside real official Rho views?
