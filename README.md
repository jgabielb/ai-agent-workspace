# Agent Workspace - local first version

A persistent local prototype for organizing agents, designing task processes, enforcing inherited controls, reviewing human decisions, and inspecting usage/cost. It supports deterministic simulations and real text-generation tests through installed Claude Code and Codex CLIs.

## Run

Use Node.js 24; this checkout was built with Node.js 24.13.1. Docker and a separately installed database are not required.

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

Open the address printed by the server, normally `http://127.0.0.1:4317`. You can also run [Start-Workspace.ps1](Start-Workspace.ps1) from this directory after dependencies are installed. Running the launcher again detects a healthy existing instance and prints its address successfully. Stop a server running in your terminal with Ctrl+C.

The **Markdown** view opens a local `.md` file for browser-side preview, including tables and Mermaid diagrams. The preview is temporary and does not import or save the file in the workspace; relative image links cannot resolve against the selected file's original folder. Task outputs and approval previews also render Markdown. Raw HTML in Markdown is not rendered.

The server binds to loopback and acts as one local workspace owner. It is not a hosted or multiuser authentication implementation. Local data persists under `.data/postgres`; the server prevents a second process from opening the same default data directory. Restarting preserves your configuration, runs, decisions, and ledger records.

## First walkthrough

1. Open the seeded **Explore a product idea** process in the Process view.
2. Select a task to edit its instructions, executor, simulated model, or local constraints. Save changes and publish a new immutable version before running those changes.
3. Inspect effective policy sources. Workspace, organizational/project, process, agent, and task constraints apply together.
4. Start a simulation with an idea or objective. Follow its tasks and invocation stages in Runs.
5. Review the pending finalization request in Approvals. Approve its exact bound result, request permitted rework, or reject it.
6. Inspect Finance and Observability for per-model input/output/cache quantities, exact synthetic costs, reservations, and recorded events.
7. Enable bounded verification generation on an agent task, publish, and start another simulation to see generated tasks appear in their process run.

Human task execution and approval are separate supported interactions. Live mandatory restrictions can narrow subsequent actions; relaxing a rule does not widen an existing run's pinned envelope.

## BPMN editor

Open **BPMN editor** in Process or Project flow to edit a BPMN representation of the current draft. The editor supports one start and end event, existing human/user tasks, agent and integration/service tasks, project process/call activities, sequence flows, and parallel gateways. Explicit parallel joins represent the workspace's all-predecessors dependency behavior. Agent assignments, instructions, constraints, and execution settings remain in the workspace editors.

Use **Apply to draft**, then **Save draft** in Process (and publish a new version before execution), or **Save graph** in Project flow. Published versions and running work are unaffected. Activities must keep their existing IDs and types; create or remove them in the workspace editor. Process-flow activity names are edited in the process editor. XML import requires the same existing activities and rejects unsupported or unrecognized semantics, such as conditional gateways, timers, loops, subprocesses, extensions, and lanes. Import/export is for this supported subset; arbitrary BPMN documents are not executable. Diagram positions are not stored in the workspace and are regenerated when reopened; export a `.bpmn` file to retain a diagram's current layout.

## Inherited goal context

In **Process settings**, set a process goal and optionally select a published **Parent process · goal context** from the same project. Save and publish the child process. Publication captures the selected parent's published goal and its already-pinned ancestor goals. Republish a child to adopt later parent changes.

Every new run captures the ancestor goals, its own process goal, and your specific run request. Ordinary tasks, generated verification tasks, and retries receive these pinned goals alongside their local instructions and selected dependency inputs. Review feedback belongs to its own attempt. Goals remain complete even when long dependency input is truncated; oversized goal bundles/prompts are rejected before dispatch.

The **Runs** view displays the captured goal chain. Each task's context disclosure shows its recorded context, and CLI invocations expose the exact supplied prompt and SHA256 hash. Existing histories remain unchanged; older records without exact context capture are labelled accordingly. A new run of an older version uses that version's stored description/name as an identified fallback goal.

This parent link supplies intent. It does not start nested process runs or transfer permissions/budgets. Existing constraint inheritance remains authoritative. This slice supports up to eight ancestor processes, 4,000 characters per goal, a 32 KiB goal bundle, and a 128 KiB full CLI prompt.

## Real CLI test walkthrough

Web research is opt-in: enable it in Connections, then enable **Allow web research** on a Claude CLI agent task, save and publish the process, and start a new run. The current verified web adapter supports Claude Code 2.1.292. Codex remains available for text tasks. A research task requires recorded web-tool evidence and source links to succeed. Claude's WebSearch and WebFetch are the only exposed tools in this mode; shell and file tools remain unavailable. Existing completed runs retain their original results.

1. Sign in normally in your terminal using `claude auth login` and `codex login` if you have not already done so. The workspace reuses the CLIs' existing authentication; it does not copy credentials into its database.
2. In **Connections**, refresh CLI detection and enable CLI text tests with compatible CLI policy profiles. This explicit action creates a separate profile at each organizational scope; simulation constraints are preserved.
3. Create the CLI example. It has a Claude task, a Codex task consuming Claude's result, and local finalization with a human approval gate.
4. Open that process, supply a short objective, and start it in **CLI test** mode. Follow its actual outputs in Runs and approve finalization in Approvals.
5. Inspect Finance and Observability in CLI test mode. They show reported usage and known client cost estimates, with missing costs/models marked unavailable.

Both CLIs run noninteractively, in isolated temporary working directories, with stdin prompts, no shell interpolation, bounded output, a wall-clock timeout, and a workspace-configured concurrency limit. By default their web tools are disabled. An explicitly authorized Claude research task exposes only WebSearch and WebFetch; MCP, browser, slash commands, and session persistence remain disabled. Codex uses a read-only sandbox with shell tools, plugins, web search, MCP, and subagents disabled. A requested model can be set per CLI; leaving it blank uses the CLI default. The reported model is recorded only when the CLI supplies it.

The server durably claims an invocation before launching a process, records its result in a separate append-only table, and never automatically repeats a call with an uncertain outcome. Temporary result-storage failures retain the captured result in memory and retry its commit on later worker ticks; new CLI calls wait. If the server stops before a retained result can be committed, startup conservatively treats the crossed dispatch as an orphan rather than inventing its outcome.

Restarted orphan dispatches enter **reconciling** and retain a local concurrency hold when child closure cannot be proved. This slice has no automatic orphan-resolution operation. A timeout/overflow report with verified child closure releases capacity for other runs while its own uncertain invocation remains unrelaunchable. A cancelled/timed-out call may still have consumed account usage; missing usage/cost stays unknown.

The CLI policy profile must have no hard USD budget or output-token ceiling: these adapters cannot guarantee those controls. Such inherited requirements block execution. The explicit compatible-profile action clears these two controls only in the CLI profile, restricts routes to the two CLIs, and disables generated tasks. Approval requirements and action denials remain inherited. Per-run call count, concurrency, timeout, route restrictions, and human gates remain enforced locally. Claude's configurable USD limit is only a soft client estimate; Codex does not expose an equivalent per-call USD cap here. Provider account limits still apply.

CLI calls may consume subscription allowance or paid account usage. Claude's `total_cost_usd` is stored as a **CLI estimate**, not a verified invoice. The tested Codex event stream reports tokens but no model identity or USD cost; those fields remain unknown. Token counts alone do not establish billed spend.

Tested on Windows with Claude Code 2.1.292 and Codex CLI 0.159.3. The server detects the supported native `.exe` installations or matching native executables on PATH. Older versions may reject required controls; the workspace reports a failed call without retrying with weaker flags. Run the server from your normal user terminal so it can access the same CLI logins.

## Simulation boundary

Simulation mode remains deterministic and local. Its outputs, token quantities, prices, and cost entries are synthetic. They are isolated from CLI test records and cannot be treated as provider spending.

## Organizational controls and reviews

The Organization view contains versioned unit memory and child-unit briefs. Memory is classified as a finding, assumption, or decision and may be shared with a parent or descendants. Select eligible entries and briefs when starting a process or project flow; Runs shows the versions actually captured. Do not treat an assumption as an approved decision. The example's $500/month figure is a planning assumption unless you explicitly record and approve a decision.

Process, project-flow, and unit acceptance rules can use completeness checks, a human, an agent with a rubric, or a registered bounded validator script, as offered in the corresponding editor. Reviews bind their decisions to captured evidence. Project closure is reviewed by its owning unit; periodic unit reviews capture metrics and leave the unit running. Missing CLI cost estimates remain unavailable and can make a spending threshold inconclusive. Review evidence and decisions are available in Approvals and Runs.

Connections contains MCP-server discovery, skill import, and validator-script registration. Configure tool, skill, and memory restrictions in Policies and inspect their sources in the process task inspector. For a simulated agent task, **Simulated tool requests** accepts explicit JSON requests for tools required by its selected skills. Apply those requests to the draft, save, and publish; a simulation records synthetic placeholders and does not call the MCP server. The catalog must first contain the discovered tool and schema. A live CLI task that requires an MCP tool is currently blocked: the workspace proxy exists, but the Claude and Codex MCP adapters have not yet completed their required verification and are not enabled for live use.

An agent task can also use an agent team with eligible workers, a concurrency limit, a deadline, and a shared call allowance. Runs records the leader plan, worker activity, and synthesis. If a required worker fails, retry it or authorize a revised plan using selected successful results; the original deadline and remaining allowance still apply. Frameworks can be imported and adopted with role and stage bindings. Each stage can target a whole process or a stable task ID from its published BPMN process; the selected activity and its review evidence are pinned to new work. The SaaS opportunity-discovery manifest is included as an example.

The automated CEO-led scenario is a synthetic engine test, not evidence of a completed GUI acceptance run. The planned GUI simulation and harmless live-adapter tests remain to be completed before the end-to-end acceptance case can be considered verified. Existing human reviews should be left in place when starting a fresh simulation.

See [GUI_ACCEPTANCE.md](GUI_ACCEPTANCE.md) for a step-by-step simulated CEO-led walkthrough and its evidence checks.

Direct APIs for OpenAI, Anthropic, Google, xAI/SpaceXAI, Microsoft, AWS, Meta, Mistral, and Perplexity remain catalog targets. The two CLI adapters are separate test connections; they do not implement those nine direct API integrations.

## Implementation boundary

The app uses React/TypeScript, React Flow, Fastify, Decimal.js, and a server-side persistent PGlite PostgreSQL engine. The worker runs in the same process and uses serialized local transactions. This is not proof of production multiworker concurrency or isolation for arbitrary third-party code.

The local API is an explicitly bounded harness:

- `GET /api/local/health`
- `GET /api/local/state`
- `POST /api/local/commands`
- `POST /api/local/cli/refresh` (installation/authentication status only; no generation)

The local store uses aggregate state plus canonical append-only command, audit, synthetic-cost, and CLI-result tables. Committed commands are idempotent; rejected commands return synchronous errors rather than the full API's durable rejected-receipt projection. It does not claim to implement the complete [49-table relational blueprint](../ai-agent-workspace-spec/implementation/schema.sql) or the complete [versioned OpenAPI contract](../ai-agent-workspace-spec/implementation/openapi.json). The GUI refreshes local state by polling; the production blueprint specifies a replayable event stream.

Prototype-supported operations are defined by `LocalCommand` in [src/shared.ts](src/shared.ts). Unsupported capabilities remain unavailable rather than bypassing policy. Definitions/versions, live guard envelopes, task attempts, approval bindings, graph patches, and cost attribution retain their documented distinction.

## Checks

```powershell
npm.cmd run check
npm.cmd test
npm.cmd run build
```

Tests exercise business invariants and real local database behavior. The separate blueprint DDL was successfully applied to a disposable embedded PostgreSQL 18.6 database, producing 49 tables. That is SQL compatibility evidence, not deployment or full service implementation evidence.

The [verification record](VERIFICATION.md) reports automated tests, build/HTTP checks, completed walkthroughs, and the browser verification limitation.

The implementation blueprint, full API contract, GUI requirements, and phased release gates are indexed in [implementation/README.md](../ai-agent-workspace-spec/implementation/README.md).
