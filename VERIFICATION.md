# Verification record

Updated: 2026-11-16. Environment: Windows, Node.js 24.13.1, persistent server-side PGlite. This record distinguishes executable evidence from blueprint requirements. Earlier simulation/blueprint and CLI checks were performed on 2026-11-12 and 2026-11-13 respectively.

## Passed

- `npm.cmd run check`: TypeScript checks passed for frontend, server, and tests.
- `npm.cmd run build`: TypeScript and Vite production build passed. Final client bundle: `index-ClEksqCL.js`; stylesheet: `index-DfnmWuZu.css`. Vite reports a nonfatal bundle-size warning at 516.21 kB before gzip.
- `npm.cmd test`: 67 tests passed, with zero failures/skips, including goal inheritance, CLI adapters, dispatch/accounting/recovery, result-storage retries, and Windows storage compatibility.
- Local HTTP smoke checks: application shell, final JavaScript/CSS assets, health endpoint, and state endpoint returned HTTP 200 with the expected content types.
- Persistent local walkthrough: a GUI-compatible command sequence created, saved, published, and started a process with one generated verification task and one exact-target human approval. The run succeeded with four tasks and four unique synthetic charge identities. The ledger matched the run total of `$0.00192345`; remaining reservation was zero.
- The completed walkthrough was recovered from disk after the verification server stopped. It remains available as **Verification walkthrough** in the local app.
- The separate 49-table SQL blueprint successfully bootstrapped in a disposable PostgreSQL 18.6 engine. OpenAPI structural checks validated 19 paths, 24 operations, 58 schemas, and 275 local references. Documentation link/fence checks passed.

The original 21 tests cover inherited permission intersection, explicit bounds, immutable publication/agent snapshots, exact approval binding, shared budget contention, bounded generated work, cached-input accounting, cancellation, monotonic guards across tighten/restore, independent layout revisions, pinned invocation pricing, unsupported rule rejection, committed idempotency, real database rollback, append-only facts, and disk persistence. The added 28 tests exercise restricted CLI arguments and stdin, sanitized probes/results, native usage semantics, absent model/cost/counter fields, malformed/failed outcomes, timeout/overflow/owned-child cancellation, explicit mode profiles, inherited unsupported controls, retained call allowances, durable claim rollback, immutable/idempotent result evidence, recovery without redispatch, capacity release only after verified child closure, retrying captured evidence after a transient commit failure, and the Windows directory-mode fix.

## Goal inheritance verification

On 2026-11-16, 18 added tests verified immutable published ancestor goals, explicit description/name fallbacks for older versions, same-project published-parent validation, cycle/depth/UTF-8 bounds, exact prompt hashes and size validation before dispatch, generated-task context, feedback-specific rework attempts, input truncation without goal loss, legacy approval/hash compatibility, and disk persistence. The original 49 tests also passed.

The normal local HTTP workflow created a published **Workspace purpose (goal context example)** parent and **Goal inheritance walkthrough** child. Parent version 1 was pinned in child version 1. The child run `16bd52a7-6686-4a0e-a1c3-daef2f001138` completed two simulated agent tasks and reached its final local human-approval gate. All three task snapshots contain the same complete parent goal, process goal, and run request; each prepared agent prompt includes those goals with its own local instructions, inputs, and valid SHA256 hash. The parent process was not executed automatically.

These checks used simulation and fixture-backed CLI dispatch, with no extra vendor/model calls. They establish supplied-context fidelity, not a guarantee that a model will always follow a goal. All six existing run records, existing published versions, the prior 13 synthetic ledger facts, four CLI result facts, and original scope constraints were checked unchanged against the pre-update baseline. Earlier runs were not retroactively populated with current goals.

The application shell and production JS/CSS assets returned HTTP 200. The app is running at `http://127.0.0.1:4317`. Local ignored evidence is retained in `.data/context-baseline.json` and `.data/context-http-verification.json`. Browser visual verification remains subject to the limitation below.

## Real CLI workflow

On 2026-11-13 the normal local server detected authenticated Claude Code **2.1.292** (`claude.ai`) and Codex CLI **0.159.3** (`ChatGPT`). No credential material was copied to the workspace database. Real generation ran through the same HTTP commands and worker used by the web GUI.

Process: **Claude + Codex CLI experiment**, version 1. Process ID: `a3c21c3a-8b16-422e-97ab-ff2b073cd92a`. Run ID: `d7fa555e-749b-47d0-ac92-eed2108e18f7`.

| Measurement | Claude CLI | Codex CLI |
|---|---:|---:|
| Actual text result | Succeeded | Succeeded, using preceding Claude output |
| CLI-reported model | `claude-opus-5-5` | Not reported |
| Total native input tokens | 3,530 | 9,326 |
| Output tokens | 218 | 107 |
| Cached-input subset | 535 | 0 reported |
| Cache-write input subset | 2,993 | 0 reported |
| Reasoning tokens | 0 reported | 0 reported |
| Client USD estimate | $0.028419 | Unavailable |
| Measured invocation duration | 5.855 seconds | 6.775 seconds |

Claude's normalized input total includes its disjoint base/cache-read/cache-write counters. Codex's native input total already includes cached input. No synthetic prices were applied to either call. The run has a partial known estimate of `$0.028419` and one unknown-cost invocation; this does not establish a total invoice or subscription charge.

Both agent tasks succeeded. At the 2026-11-13 verification, the final **local** finalization task was intentionally left waiting for the user's exact-target human approval; it was not approved on the user's behalf. Fixture-backed lifecycle tests separately completed that approval/finalization path. The run was observed completed during the 2026-11-16 baseline check.

Verification compared the prior state with the post-run state: all four previous run states and published versions were preserved, the original simulation scope constraints were unchanged, and the canonical synthetic ledger remained at 13 entries. Two separate append-only CLI result facts were captured. Follow-up HTTP checks returned 200 for the application shell, final JS/CSS assets, health, and state. The server reported zero pending result commits.

Local evidence files are retained under ignored `.data/cli-verification.json` and `.data/cli-http-verification.json`. The app remains available at `http://127.0.0.1:4317`.

## Windows storage recovery

The existing data initially failed to reopen after an interrupted shutdown. A copy was preserved in `.data/postgres-recovery-backup` and successfully recovered. Investigation found Windows/OneDrive directories reported as POSIX mode `040444`, even though actual file creation was permitted; the WASM NODEFS layer incorrectly treated that directory attribute as a write denial.

The Windows-only storage adapter now corrects directory modes inside each PGlite WASM filesystem before mounting. File modes, on-disk attributes, and operating-system ACL checks remain in force. Three focused compatibility tests pass. The original database then reopened successfully, recovering all four prior runs and 13 synthetic entries; no reset or database relocation was used.

## Verification limit

Visual browser verification was not completed. The browser connector was unavailable; Windows Computer Use then stopped because it could not determine Chrome's current URL with enough confidence to enforce its policy checks. No alternate browser automation was used after that stop. Build and HTTP checks do not establish visual layout or browser interaction correctness.

## Product coverage

The executable version is local, single-owner, and single-process. It supports pinned parent/process goal context, simulation, and real **text-only CLI tests** with separate accounting records. Goal-parent references supply context without nested execution or permission/budget inheritance. Direct APIs for the nine vendor organizations remain catalog targets. Hard USD/output-token caps are unsupported by these CLI routes and block execution when inherited; compatible CLI-only policy profiles must explicitly omit them. Nested process execution, production authentication, arbitrary agent tools, distributed-worker guarantees, complete event streaming, invoice reconciliation, orphan-resolution operations, and the full relational/API blueprint remain future requirements.
