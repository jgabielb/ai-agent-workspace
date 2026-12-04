# CEO-led SaaS organization

This example describes the intended organization and workflow for a company developing SaaS products with low initial investment and a small workforce.

## Organization

```mermaid
flowchart TD
    CEO[CEO: sets direction and reviews decisions]
    CEO --> Research[Research unit]
    CEO --> Development[Development unit]
    CEO --> Marketing[Marketing unit]
```

The CEO provides the company direction. Each unit owns its own processes and operates under applicable organizational policies.

| Unit | Responsibility | Example process |
|---|---|---|
| CEO | Set direction, define boundaries, and make decisions | Company direction and review |
| Research | Find and evaluate feasible SaaS opportunities | Opportunity research |
| Development | Estimate implementation effort, cost, and complexity | Technical and financial estimation |
| Marketing | Prepare draft campaigns for promising ideas | Marketing campaign design |

## Project, processes, and tasks

A **project** groups related processes. Each **process** contains one or more tasks. A project-level graph should connect processes and show how work moves between units.

```mermaid
flowchart LR
    Direction[CEO direction] --> Research[Research process]
    Research --> Development[Development estimation process]
    Development --> Marketing[Marketing campaign process]
    Marketing --> Review[CEO review]
```

1. **CEO direction:** Establish the objective, target market, and any budget or workforce boundaries.
2. **Research process:** Search for feasible ideas, cite sources, and identify assumptions and risks.
3. **Development estimation process:** Assess each candidate's MVP scope, complexity, estimated costs, staffing, and uncertainty.
4. **Marketing process:** Prepare draft campaigns for promising candidates, including audience, message, channels, and low-budget tests.
5. **CEO review:** Review the evidence, estimates, and campaigns and decide what should proceed.

Each process would have its own tasks and responsible unit. The CEO's direction should be inherited as goal context across the project. A connected process should receive the relevant output from its predecessor, together with the direction and applicable constraints.

## Policies and human decisions

Policies follow the applicable organizational and execution scopes. A unit or process can narrow inherited constraints, but should not broaden a mandatory parent constraint. Goal context provides business direction; it does not itself grant permissions or budgets.

The CEO can participate as a human decision-maker: providing initial direction, reviewing proposals, and approving or rejecting later actions. An approval should identify exactly what is being reviewed.

## Current prototype status

The current **CEO-led SaaS company test** is an approximation: it represents the teams as agents and tasks within one process. It does not yet create separate organizational units, assign a process to each unit, or execute a graph of connected processes. Parent-process links currently inherit goal context; they do not start child processes.

The existing test's latest recorded failure stopped the research task at Claude's configured soft cost-estimate threshold. A revised process version was published with more focused research instructions; a later result was not available at the time of the last check.
