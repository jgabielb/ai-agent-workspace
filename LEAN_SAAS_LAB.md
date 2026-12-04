# Lean SaaS Lab

Open **http://127.0.0.1:4321** and select **Lean SaaS discovery - evidence lab** from the project selector. This is a separate local workspace with its own data directory; the original workspace remains at its existing address and retains its runs.

If the lab server is not running, open PowerShell in the `ai-agent-workspace` folder and run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Start-LeanSaaS-Lab.ps1
```

The launcher keeps this terminal occupied while the server runs. Stop a server started in that terminal with Ctrl+C. The workspace data is in `.workspaces/lean-saas-lab` and survives a normal restart.

## Start a workflow

1. Open **Project flow**, confirm the project is **Lean SaaS discovery - evidence lab**, and locate **Evidence to CEO decision**.
2. Enter your direction in **CEO direction / project input**. You can use the example below and replace any assumptions. Optionally select the saved organizational assumptions for each process under **Memory for this workflow run**; they are not included unless selected.
3. Choose **Start saved workflow**. Open the CEO direction run and submit the requested human task. This is where you confirm or revise the direction, target market, budget, workforce and non-goals.
4. Review the direction and each subsequent process result in **Project flow** or **Approvals**. The framework requires a human review before the next process is released. Approve, request changes with a reason, or reject. On the final process, submit your CEO decision and then review the process result.
5. Inspect **Runs** for prompts, sources, team activity and validation history. Use **Finance** and **Observability** in CLI test mode for reported usage and estimates.

Suggested starting direction:

> Explore two narrow B2B SaaS opportunities that a team of one to three people could validate and operate with low ongoing overhead. The target geography is not yet decided: state the market assumed. Treat $500 per month as an unverified operating-budget assumption; payroll is excluded and whether customer acquisition is included remains open. Prefer simple managed services where appropriate. Do not assume customer demand or invent sources. Recommend a small validation experiment before a full build.

## What runs

- **CEO direction** captures your input.
- **Opportunity research** uses Claude CLI's supported web research, followed by a Codex-led analyst team. The leader may answer directly or delegate to one worker under its three-call team allowance. Research must distinguish sources from assumptions.
- **MVP and feasibility** estimates scope, effort, architecture, recurring costs and operational risks.
- **Customer validation and launch** creates measurable low-cost tests and honest outreach drafts.
- **CEO decision** prepares a comparison and asks you to record the decision.

The workspace includes tool-free skills, inherited policy, two clearly labeled assumptions, a SaaS discovery framework bound to process activities, and human stage reviews. No MCP server is configured. The existing Claude CLI is requested with the `sonnet` alias; Codex uses its CLI default. The precise serving model is shown only if the CLI reports it.

These are **real CLI calls**, not the simulator. They can use subscription allowance or incur charges. Claude's workspace setting is a **$2 soft estimate per invocation**, not a hard spending limit; Codex may not report a dollar cost. A process has a maximum of six CLI calls and the workspace allows one concurrent call. The app cannot guarantee a hard USD or output-token cap for these routes. Check your account limits and the workspace's Finance view before and during the run.

If a task blocks or fails, open its run and read the blocker and attempt details. Web research requires successful native web-tool evidence and a matching source link; the workspace will not mark an unsupported answer as verified research. If CLI authentication has expired, sign in normally outside the workspace and refresh detection in **Connections**. Do not interpret a missing cost or missing source as zero cost or verified evidence.
