# Xingxian · dsh-xingxian

An original computer-use plugin for DSH. It exposes desktop observation, mouse/keyboard input, window/system management, file/terminal/clipboard/registry/service control, browser CDP automation and batch workflows over an MCP stdio server, with host-side policy gates, one-shot approval grants, soft quotas, audit logging and a settings UI.

- Display name: 星弦 (Xingxian)
- Package: `dsh-xingxian`
- MCP server name: `xingxian` (tool prefix `mcp__xingxian__`)
- Host API prefix: `/dsh-xingxian/api`
- Environment prefix: `XX_`
- Settings namespace: `xingxian`
- Platform: Windows 10/11 x64 (Node.js ≥ 22; C# sources compiled through Windows PowerShell 5.1 / .NET Framework)

## Installation

- **One-click package (Windows)**: download `dsh-xingxian-<version>-oneclick.zip` from [Releases](https://github.com/Lh1314-China/dsh-xingxian/releases), extract it and double-click `install.cmd`; run `.\install.ps1 -DryRun` first to preview with no side effects.
- **DSH CLI / npm**: `dsh plugin --profile desktop add dsh-xingxian@latest`, then restart DSH.
- **Browser extension (optional)**: load `extension/` unpacked in Edge developer mode as described below; it never registers or submits to the store automatically.

**Compatibility**: see `package.json`; Node.js >= 22, `@deepseek-ai/dsh-mcp-client >=0.1.0 <0.5.0` (DSH 0.2.x / 0.3.x / 0.4.0-alpha.1), Windows 10/11 x64. Verified on 0.4.0-alpha.1 in an isolated web profile (37 tools registered; health and list_windows passed).

## Tools (37)

- **Observe**: `health`, `snapshot`, `accessibility_tree`, `list_windows`, `find`, `element_info`, `ocr`, `screenshot`, `wait_for`
- **Input**: `click`, `double_click`, `move`, `drag`, `scroll`, `type_text`, `keypress`, `focus`, `invoke`, `set_value`
- **Window**: `activate_window`, `move_window`, `close_window`
- **System**: `launch_app`, `terminal`, `file`, `process`, `clipboard`, `registry`, `service`, `notify`
- **Browser**: `browser` (isolated-profile CDP channel: tabs, navigation, outline snapshot, click, type, wait, screenshot)
- **Governance & composite**: `batch`, `wait`, `tools`, `audit`, `safety_mode`, `user_guide`

Presets: `full`, `lite` (16 tools), `lazy` (only `tools`), `custom`. Tool modes: `full` / `observe` / `custom`.

## Round-3 additions (2026-12-16, unreleased)

- Recording/replay (`mcp/recording.mjs`), experience memory (`mcp/experience.mjs`), multi-session state (`mcp/sessions.mjs`), progress overlay (`mcp/overlay.mjs`), update check (`mcp/update-check.mjs`), diagnostics/vision/browser checks (`mcp/diagnostics.mjs`), WSL/remote/multi-desktop probing (`mcp/host-compat.mjs`).
- VM/remote backend adapters: Hyper-V, Windows Sandbox, VirtualBox, WinRM (`mcp/backends/vm.mjs`).
- Browser enhancements: Firefox BiDi client, iframe switching, isolated login profiles, public suffix list, extension manager and loopback extension bridge (`mcp/browser/`).
- Self-built Edge-first Manifest V3 extension `extension/` (RSA-generated key/ID, positive allowlist debug policy, per-tab same-origin grants, pause/resume/stop, tab groups, downloads, side panel library, page-text fence, Native Messaging HMAC handshake, local Edge store materials and unpacked ZIP). Not published/submitted; native host registry script is provided for manual execution only.
- OCR post-processing (word-box merge, line/paragraph grouping) and extra UIA patterns (`range`/`set_range`, `scroll_item`/`scroll_into_view`).
- Host routes added for `/extension/*`, `/overlay`, `/sessions`, `/experience`, `/vm`, `/host-compat`, `/update-ready`, `/vision-check`, `/browser-check`, `/problem-report`; diagnostics aggregates checks.
- Tests: 22 files / 253 cases passing, including real Edge headless extension load and real temporary DSH_HOME profile/web-host boot; bench E2E asserts 52 assertions and fails explicitly on error.

## Quick start

```powershell
node mcp/server.mjs --self-test      # worker health + internal checks
node mcp/server.mjs --list-tools     # list tool catalog
node test/run-all.mjs                # full test suite
node scripts/build-client.mjs --check
node bench/bench.mjs
```

## Data directory

`XX_DATA_DIR` → `%DSH_HOME%\dsh-xingxian` → `%LOCALAPPDATA%\dsh-xingxian` → `~/.dsh/dsh-xingxian`.

Stores `mode.json`, `quota.json`, `settings.json`, `audit.jsonl`, `audit-wal.jsonl`, `shots/`, `spill/`, `workflows/`, `profiles/browser/`, `runtime/`, `logs/`, `locks/`, `grant-ledger.json`.

## Security model

- **Fail-closed safe mode**: missing/corrupt/unknown mode files fall back to `safe`. `safe` requires approval for write actions; `free` only relaxes reversible writes. Hard denials (system paths, host process/port, dangerous URL schemes, cloud metadata) apply in every mode.
- **Unified policy engine**: every tool call is evaluated as deny / ask / allow. `ask` requires host approval and yields a one-shot grant bound to the tool, arguments digest and a 90-second TTL (HMAC or local ledger).
- **Host protection**: refuses to kill the DSH host, itself, or critical system processes; blocks host web ports and cloud metadata endpoints.
- **Path guard**: rejects UNC/device paths, reserved device names, trailing dots/spaces, unresolved 8.3 names, and symlinks/junctions resolving into system directories.
- **Injection-safe quoting**: PowerShell values go through `psq()` (Unicode quote normalization, quote doubling, control stripping) or `execFile` argv; browser scripts embed values as base64/JSON literals.
- **Redacted audit**: sensitive keys/patterns are redacted, records truncated; side-effecting calls write a WAL receipt first.
- **Soft quotas**: `standard` / `relaxed` / `unlimited` provide warnings, throttling, soft pause and budget shaping only — never a substitute for hard policy gates.

## Settings UI API

`GET /status`, `/settings`, `/audit`, `/diagnostics`; `POST /mode`, `/quota`, `/settings`.

All routes require a loopback remote address, loopback Host header and same-origin checks; write routes additionally require `x-xx-request: 1` and `Content-Type: application/json`.

Client source lives in `client/src/`; `node scripts/build-client.mjs` regenerates `mcp/client.js`.

## Originality and license

Original implementation; see `ORIGINALITY.md`, `THIRD_PARTY.md`, `LICENSE` and `CHANGELOG.md`.

## Iteration 4 / 0.2.0 (2026-12-16)

- Version 0.2.0; initial round-4 performance record was replaced by the fair benchmark results above after external reviewer round-4 audit (older figures such as 10/10, 0.215, 0.409, 5/3/3 samples are superseded and must not be used). Internal acceptance records are not distributed with the package.
- Extension 0.1.2 capabilities added: dedicated per-tab demo recording authorization (`record-access-allow`), recording write fence (`RECORDING_INPUT_BLOCKED`), red REC badge + Stop recording, 60s idle exemption + 15min hard cap, stop-first teardown, static in-page `window.DSH` primitives with `documentVersion`, non-skippable personal replay confirmation bound to 7 fields + HMAC, and `<0.1.2` version gate (`WORKFLOW_EXTENSION_UPDATE_REQUIRED`); aligned with 0.1.3 update/reload UX. Self-generated extension key/ID unchanged; Edge-only store materials prepared but not registered/submitted/published; Chrome Web Store not targeted.
- Host write routes now consistently require `confirm=true` and audit; `/update-check` contacts npm registry only on explicit POST (with confirm), performs no background polling, never auto-installs or restarts, and degrades offline. Full tests include real worker long-run/restart, browser disconnect, controlled UIA slider range verification, real Edge unpacked load (including in-page red REC overlay + badge), and real temporary DSH host.
- external reviewer round-4 closure: `browser.launch(loginDomain)` wired with whitelist check and persistent profile dir; high-risk browser actions (`bidi_eval`, `frame_eval`, `bidi_navigate`, `extension_workflow_replay`, extension integration writes) are ask/deny instead of default allow; Host `POST /workflow/extension-replay/confirm` signs personal replay approvals (`signReplayApproval` production caller + end-to-end reject/sign/tamper/replay test); P2: 600ms tree cache with foreground/window validation and write invalidation, process-name cache keyed by creation time (1s TTL), `find` output structure/limit validation, in-page fixed `● REC` overlay, and `browser.close({tabId})` closing only the tab instead of the whole browser (dedicated page-side find traversal without reusing snapshot cache).
- Version 0.2.0; fair same-machine benchmark (`bench/compare-reference.mjs --out=%TEMP%\xx-compare-fair.json`) against local read-only reference `plugins/reference-implementation` (reference-desktop 0.6.10 baseline): same controlled WPF window/hwnd, same maxNodes=40/maxDepth=6, same query/region, star passes `refresh:true` to bypass its 600ms tree cache, both sides use public MCP stdio and open the same local HTTP page in a new tab, both first workers warm C# compile caches; samples desktop 7 / browser 5 / startup 5 with p50/p95/stdev/cv and cold-vs-warm. Gate PASS on a quiet rerun: 9/10 representative items p50 <= reference x0.8 (`browser find` ~1.03, OK <=1.0); across runs representative items vary 9–10/10, startup worker 0.67–0.71 / browser 0.44–0.75, geomean 0.41–0.47, total time ratio 0.45–0.58. `browser find` fluctuates 0.94–1.15x; one run under heavy parallel load (with external reviewer/tests running) hit 1.525x (15.1ms vs 9.9ms) and FAILED the "none >1.5x" gate, then passed again when ran alone — numbers depend on samples/load; use the current `--out=%TEMP%\xx-compare-fair.json` output as the source of truth instead of hardcoded single-run figures. Desktop equivalence assertions nodes 40/40, find 2/2, screenshot 1538x1629 identical, OCR 31/31. - Maintainer handoff fixes (2026-12-16 evening, P1-F1/F2): `mcp/server.mjs` `buildRuntime` now reads `XX_APPROVAL_SECRET` and exposes a Host-loopback HTTP proxy (`mcp/browser/extension-proxy.mjs`) that forwards extension commands through `/extension/command` (Host raised that route's body limit to 256KiB); `binding.tabKey` must equal the real `tabId`, enforced in both Host `browser-tool.mjs` and extension `sw.js` (`WORKFLOW_REPLAY_BINDING_MISMATCH`); new `test-extension-replay-wiring.mjs` (2 cases); P2-F7: the extension proxy's `connected()` is async and both `browser-tool` checks now `await` it (status is no longer always true; the disconnected precheck works). Full suite 22 files / 253 cases PASS; `bench/bench.mjs` full 52 E2E assertions PASS.
