---
name: colab-runtime
description: Operate remote Google Colab CPU, GPU, and TPU runtimes as a cooperative bridge with Rho's built-in Documents, Files, Tables, Charts, Media, Selections, and Studio layouts.
---

# Google Colab Runtime in Rho (`colab.runtime`)

This plugin is intentionally **not** a standalone mini-IDE. It owns only the remote Google Colab VM lifecycle and `google-colab-cli` bridge, while cooperating with Rho's built-in plugins for everything they already own:

- **Code editing**: `Documents` (`rho.editor@0.2.0`)
- **Versioned artifacts & provenance**: `Files` (`resource.register`, `resource.list`)
- **Tabular inspection & run comparison**: `Tables` (`rho.table@0.2.0`, `data.page`, `data.compare`)
- **Interactive plotting**: `Charts` (`rho.scatter@0.2.0`)
- **Image/PDF inspection**: `Media` (`rho.media@0.2.0`, `media.describe`)
- **Cross-view entity selection**: `Interaction Selection` (`interaction.selection.read`)
- **Spatial review handoffs**: `Annotations` (native sticky notes on editor lines, table rows, and media regions)

## 1. Read workspace & compute state before spending compute
1. Call `extension.describe` for `colab.runtime` and keep its 64-character `digest`.
2. Call `workspace-context` (read-only) to see which `.py`/`.ipynb` scripts are open in `rho.editor`, whether any have unsaved edits, which rows/entities the human selected in `rho.table` / `rho.scatter`, which Colab artifacts are already registered in `Files`, and whether open Rho sticky notes exist.
3. Call `doctor` and `sessions` (read-only) to verify auth and reuse existing compatible Colab VMs instead of allocating duplicate billable VMs.

## 2. Run scripts & pass live Rho table selections to Colab
- Use stable `changeId` values for `provision`, `exec`, `run-ephemeral`, `transfer`, `register-artifact`, `open-in-studio`, and `session-control`. After a lost reply, call `extension.read` or `read-run` — never replay `provision` under a new `changeId`.
- When the human has selected entities in `rho.table` / `rho.scatter` (visible in `workspace-context.selections`), pass `selectionChannel: "linked:<id>@<version>"` to `exec` or `run-ephemeral`. The plugin injects `RHO_SELECTED_ENTITIES` and `RHO_SELECTED_RESOURCE` into the remote Colab kernel via `--env`.
- `exec` and `run-ephemeral` delegate `document.open` to refuse dirty unsaved buffers in Rho Editor unless `allowUnsaved: true` is explicitly chosen.

## 3. Register outputs in Rho Files and open official Studio views
- `exec` (captured matplotlib PNGs) and `transfer` (`direction: "download"` for `.csv`, flat JSON-rows, `.png`, `.jpg`, `.svg`, `.pdf`) automatically call `resource.register` at the exact SHA-256 `expectedDigest`.
- Call `open-in-studio` (`target: "editor" | "table" | "media" | "scatter"`) to place official Rho views beside the Colab Compute Deck without discarding existing panes:
  - `target: "table"` opens AG Grid (`rho.table@0.2.0`), immediately enabling sorting, filtering, row selection, and `data.compare` across two Colab runs.
  - `target: "scatter"` opens linked `rho.scatter@0.2.0` over numeric columns.
  - `target: "media"` opens `rho.media@0.2.0` for captured plots.
  - `target: "editor"` opens project scripts or exported `.ipynb`/`.md` logs in `rho.editor@0.2.0`.

## 4. Release compute when done
- Call `session-control` with `{ action: "stop", session }` as soon as GPU work finishes (or use `run-ephemeral`). `stop-run` stops only the local CLI client and never releases the remote VM.
