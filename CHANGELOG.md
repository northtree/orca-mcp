# Changelog

## 0.3.10 — 2026-12-07

### Added

- **Outbound webhook delivery for worker completion events (`lib/webhook.mjs`).**
  Optional push notifications so external coordinators do not have to rely
  solely on polling `await`. Configured at startup via:
  - `ORCA_BRIDGE_WEBHOOK_URL` — optional HTTP(S) target URL; unset disables
    webhooks completely with existing behaviour unchanged.
  - `ORCA_BRIDGE_WEBHOOK_SECRET` — optional HMAC-SHA256 signing secret; when
    set, each POST carries `X-Orca-Signature: sha256=<hex>` computed over the
    raw JSON body alongside `X-Orca-Timestamp` (Unix epoch seconds).
  - Fires from the `await` handler on terminal worker states: `worker_done`
    (`event: "worker_done"`, or `event: "worker_failed"` when
    `outcome === "failed"`), `question`, and `escalation`, posting
    `{ event, run_id, task_id, dispatch_id, outcome, subject, body, worker_done_at }`.
  - Never fires for `rejected_worker_done` or `fake_worker_done`, and
    deduplicates per `deliveryId` (bounded in-memory set with message-id
    fallback) so repeated awaits for the same delivery never double-post.
  - Strictly non-blocking (fire-and-forget from `await`, never awaited on the
    await/release path), 5s per-attempt timeout (`AbortSignal.timeout(5000)`),
    at most 1 retry on network/timeout/5xx/429/408 errors, and failures are
    logged to stderr only (with raw URL and secret stripped) — a webhook
    failure never fails a run or blocks release.

- **`webhook-test` MCP action (`dispatch` tier).**
  `orca{ action: "webhook-test" }` sends a synthetic `webhook_test` event to
  `ORCA_BRIDGE_WEBHOOK_URL` so hosts can verify connectivity and HMAC signing
  without running a worker. Returns a structured error (`webhook_not_configured`
  or `webhook_url_invalid`, never a fake success) when no valid webhook URL is
  configured. Registered in `lib/toolsets.mjs` (`dispatch` tier) and
  `lib/audit.mjs` (`ACTION_ANNOTATIONS` + `resolveOrcaAction`).

- **Webhook status in `health` output (compact and verbose).**
  `action="health"` now includes a `webhook` field reporting
  `{ configured: false }` when unset or
  `{ configured: true, url: "<scheme>//<host><prefix>***", signed: true|false }`
  when configured — never exposing the full URL or signing secret.

## 0.3.9 — 2026-12-07

### Fixed

- **Dispatch `place-agent` now reads the terminal handle from `launch.outcome.handle` (`lib/terminal-handle.mjs`).**
  Orca CLI `worktree create --agent` returns the launched agent terminal as
  `result.launch.outcome: { kind: 'terminal', handle: 'term_…' }`, but the
  bridge only checked `agentTerminalHandle` / `startupTerminal.handle` /
  `handle`, so dispatch failed at stage `place-agent` with "no agent terminal
  handle after create" even though Codex was already running in the new
  worktree (observed live 2026-12-07: worktree `ha-mxck5b4c-2055`, Codex
  v0.174.0, YOLO mode). New pure helper `pickTerminalHandle()` checks the
  legacy shapes first (unchanged precedence) and then
  `launch.outcome.handle` when `kind` is `'terminal'`; all five
  handle-extraction sites in `server.mjs` (legacy worktree create, isolated
  worktree/terminal create, `worktree=current`, sender-terminal create) use
  it. Worktree id extraction now also checks `result.worktree.id` (the live
  envelope nests the id under `worktree`).

- **`project-add` and dispatch auto-clone now register the repo as an Orca project (`lib/project-repos.mjs`).**
  Previously the bridge only cloned/pulled the checkout into
  `ORCA_BRIDGE_PROJECTS_DIR`, but Orca's own project store had no entry for a
  brand-new repo, so `orca worktree create --repo path:<localPath>` failed
  with `agent_session_operation_unknown` / launch unknown (observed live
  2026-12-07 for northtree/hanzi-app: `orca worktree list` showed no
  hanzi-app entries while older projects worked; running `orca project
  setup-existing-folder --project github:northtree/hanzi-app --host local
  --path /Users/northtree/code/hanzi-app --kind git --json` manually fixed
  it). After clone/pull, `project-add` and the dispatch auto-clone step now
  run that same command (orca binary, fixed argv via `execFile`, no shell)
  and return `projectRegistered` + `setupId` / `repoId`; already-registered
  is not an error. Any other registration failure fails fast at the
  project-clone stage with the manual command to run on the Mac, instead of
  burning a run/task on a worktree create that cannot work.

## 0.3.8 — 2026-12-07

### Fixed

- **`retry-launch` replays original `worktree create` argv including `--agent` (`lib/retry-launch.mjs`).**
  Previously `retryLaunch()` invoked only `orca worktree create --retry-launch <operationId> --json`,
  which Orca CLI rejected with `invalid_argument: --retry-launch requires --agent`.
  Both legacy and isolated `worktree create` launch-unknown paths now record the original
  `launchContext` (`agent`, `name`, `repo`, `worktree`, `setup`, `baseBranch`, `isolated`,
  and exact `argv`) on the per-client `dispatchRegistry` launch-unknown entry.
  `retry-launch` resolves context with explicit action inputs (`agent`, `repo`, `name`,
  `setup`, `worktree`, `baseBranch`) overriding stored registry state (looked up by `runId`
  / `taskId` / `operationId`), replays the original legacy argv (with `--agent`) or isolated
  worktree argv (preserving NAS-255 no-`--agent`) plus `--retry-launch <operationId>`, and
  fails fast with `missing_agent` before invoking Orca when neither stored context nor an
  explicit `agent` override is available for a legacy/unknown launch.

## 0.3.7 — 2026-12-07

### Added

- **Auto-clone new GitHub repos on dispatch (`lib/project-repos.mjs`).**
  `dispatch` now detects `owner/repo`, `name:owner/repo`, and
  `https://github.com/owner/repo` selectors (including via
  `ORCA_BRIDGE_DEFAULT_REPO`) before `run-create` and provisions a local
  checkout under `ORCA_BRIDGE_PROJECTS_DIR` (default `~/code/<repo>`).
  Existing checkouts verify `remote.origin.url` (refusing with
  `project_remote_mismatch` without touching anything on mismatch; SSH
  remotes count as matching the same GitHub repo) and run
  `git pull --ff-only` when clean (pull errors report `pullError` without
  failing dispatch). On success, dispatch passes `path:<localPath>` to Orca
  and returns `repo_resolved` + `project` metadata. Clone URLs are always
  constructed from validated segments over unauthenticated HTTPS (no shell,
  no tokens); private repo failures return a clear host-clone / `project-add`
  hint. `path:` and `id:` selectors are unchanged.

- **`project-add` and `list-projects` MCP actions.**
  `project-add` (`dispatch` tier, orch-locked) clones or fast-forward pulls a
  GitHub `owner/repo` into `ORCA_BRIDGE_PROJECTS_DIR`. `list-projects`
  (`status` tier, read-only) scans immediate git subdirectories under
  `ORCA_BRIDGE_PROJECTS_DIR` and reports `{ repo, owner, path, remote, branch,
  commit }` (tolerating per-repo git errors and missing directories).

- **Launch-unknown detection, `retry-launch` action, and `await` `worker_started` distinction.**
  `extractLaunchUnknown` and `classifyWorkerStarted` in `lib/await-summary.mjs`
  detect unknown-outcome `worktree create` failures (e.g.
  `agent_session_operation_unknown` / `--retry-launch <operationId>`) across
  both legacy and isolated dispatch paths, return a structured `launch` block
  and record the state per-client in `dispatchRegistry`. The new
  `retry-launch` action (`dispatch` tier, orch-locked) exposes
  `orca worktree create --retry-launch <operationId> --json` over MCP with
  strict `operationId` validation. Empty `await` windows now report
  `worker_started` (`true` / `false` / `null`) and attach `launch_unknown` +
  `next.action="retry_launch"` when `worker_started === false`.

## 0.3.6 — 2026-08-15

### Added

- **Per-worktree ACL (NAS-259 variant 2).** Isolated `worktree create` now
  grants `u:orca-worker:rwx` (named + default) on that checkout only.
  The parent `workspaces/` directory is never granted. The installer no
  longer prints a recursive+default ACL on all workspaces; it prints the
  one-shot strip (`setfacl -R -x` + `setfacl -k`) and the per-tree recipe.
  `perDispatchUid` stays `false`. Worker-to-worker isolation is
  ACL-narrowed, not uid-split.

- **Gitdir pointer guard (NAS-266).** `assertSafeGitdir` requires
  checkout `.git` to be a regular file whose contents are exactly
  `gitdir: <abs-expected>`. Directories, symlinks, extra lines,
  `includeIf`, and relative gitdirs are rejected. Harden strips the
  worker named ACL from `.git`, `chmod 0444`s the pointer, and
  `chmod 1775` (sticky) the checkout so uid 994 cannot unlink a
  bridge-owned pointer.

- **997 commit helper (NAS-262).** `commitNamedPaths` asserts the gitdir,
  `git add --` named paths only, returns `git diff --cached`, then
  commits as the bridge uid. Empty lists, `.git`, checkout escapes, and
  `git add -A` / `.` / `*` are refused. Hostile file *content* that 997
  then commits is an accepted residual.

- **Agent TUI gate + template `worker_done` reject (NAS-267).** Isolated
  dispatch snapshots after `tui-idle` and fails `stage: agent-tui` when
  the pane is a shell or the wrapper seed log. `summarizeMessages` sets
  `status: fake_worker_done` (never `next.action=release`) when the
  contract template is still in the message. `/worker/orch` rejects with
  `template_worker_done`. The recovery prompt example is commented so a
  shell cannot execute it. omp launch now passes `--auto-approve`.

- **Signed envelope v2 freshness (NAS-268).** Envelopes are
  `{ v:2, alg, n, ts, payload, sig }`. The MAC covers
  `{ n, ts, payload }`. The signer holds a monotonic `n` per store id
  (`store-seq.json`, 0600). `n < last` is `stale`. Runtime verify
  fail-closes on v1 and on missing `n`/`ts`. The migrator re-signs a
  valid v1 envelope as v2 with the bridge stopped; boot does not
  auto-migrate.

### Fixed

- **Release close without `--tab` (NAS-261).** The bridge `release`
  fallback is `terminal close --terminal <handle> --json`.
  `tab_not_found` and `workspace_session_unavailable` are treated as
  already gone (`ok: true`, `already_gone: true`); credential purge
  still runs. Coordinators may still pass `--tab` on `action=cli`.

## 0.3.5 — 2026-08-15

### Fixed

- **`--submit` never existed.** Orca's CLI has no `--submit` flag on any
  command (`grep -c submit` on shipped `args.js` is 0). Passing it is
  `invalid_argument` from the CLI. The real `terminal send` submit
  affordance is **`--enter`** ("Append Enter after sending text");
  `--interrupt` breaks a stuck TUI. `--enter` was already classified
  (`FLAG_TABLE` / `NON_TARGET_FLAGS`, `BOOLEAN_FLAGS`, and the
  `terminal send` exact-form allowlist) and needs no policy carve-out.
- Remove the 0.3.3 `POLICY_SCOPED_BOOLEAN_FLAGS` hook that whitelisted a
  phantom `--submit` on `terminal send`. Unknown flags stay fail-closed.
- Bridge dispatch no longer types-without-submit. Runtime
  `orchestration dispatch --inject` cannot express Enter; after it types
  the brief the bridge sends `terminal send --enter` (`dispatch-inject-enter`).
  Submit is target-dependent: a **shell** target submits on the first
  `--enter`; a **Grok TUI compose box** needs the text send plus a
  following empty `--enter` (verified live 2026-08-15 — a single
  `--text … --enter` left the brief in the draft buffer). Inject
  recovery and isolated preamble therefore emit that two-send sequence.
  The extra empty `--enter` is harmless on a shell that already submitted.
  `injected:true` is still whatever the runtime envelope reports — do
  not force it. There is no `--submit`.

## 0.3.4 — 2026-08-15

### Added

- **NAS-258:** mint a per-dispatch worker capability as a file, not env.
  Isolated dispatch returns `worker_capability_minted: true` and
  `worker_capability_file: /run/orca-mcp/worker-caps/<dispatchId>.json`.
  The privileged seed helper materializes that file as uid 994 / mode 0600.
  `action=release` writes a per-dispatch purge marker and reports
  `credential_purge.cap.ok`. The HMAC-gated `POST /worker/orch` relay lets
  uid 994 send `worker_done` / ask / check / heartbeat / escalation without
  the bridge bearer token. Capability bytes are never echoed to coordinators.


### Fixed

- **NAS-257:** `deploy/linux/orca-bridge-store-signer.service` no longer uses
  `ExecStartPost=chmod/chgrp`. With `Type=simple` those lines ran before the
  daemon's async `listen()` created the unix socket, so `chmod` got ENOENT,
  systemd killed `node`, and the unit restart-looped on a clean host. The
  daemon already `chmodSync(0o660)`s the socket after `listen()`
  (`scripts/store-signer-daemon.mjs`). Hardening (`ProtectHome=true`,
  `NoNewPrivileges`, `ProtectSystem=strict`, …) is unchanged.
  **After deploy:** delete the live workaround drop-in
  `/etc/systemd/system/orca-bridge-store-signer.service.d/10-fix-startpost.conf`
  and run `systemctl daemon-reload`.
  Install root must be outside `/home` (`WorkingDirectory=/opt/orca-mcp`);
  `ProtectHome=true` makes a `/home/...` working directory fail with
  `status=200/CHDIR`.
  The store-signature migrator must join the signer group:
  `setpriv --reuid=orca --regid=orca --groups orca-bridge-signer`.
  `sudo -u orca` does not attach `orca-bridge-signer` and always gets
  `EACCES` on the 0660 socket.

- **NAS-260:** classify `--submit` as a policy-scoped boolean on
  `terminal send` for caller-owned handles only. The ownership preflight is
  not weakened (a foreign handle is still denied, same as a send without
  `--submit`). Unclassified flags stay fail-closed — there is no global
  `FLAG_TABLE` grant for `--submit` or any other unknown flag. Denial is a
  loud `cli_policy_denied`; the bridge does not silently type-without-submit.
  `lib/cli-argv-normalize.mjs` (pinned v1.4.180 snapshot) is unchanged.
