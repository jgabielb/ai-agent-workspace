import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  cleanGoal, contextHash, createProcessContext, createTaskContext, MAX_CLI_PROMPT_BYTES,
  MAX_GOAL_ANCESTORS, MAX_GOAL_CHARS, pinGoalAncestry, promptHash, renderTaskPrompt,
  validateProcessGoals, validatePromptSize,
} from '../server/goal-context.js';
import { seedState } from '../server/seed.js';
import type { ProcessDefinition, ProcessVersion, State } from '../src/shared.js';

function draft(state: State, id: string, goal: string, parent: string | null = null): ProcessDefinition {
  const process = structuredClone(state.processes[0]);
  process.id = id; process.name = 'Process ' + id; process.goal = goal; process.parent_process_id = parent;
  process.published_version = null; process.versions = []; process.revision = 1;
  state.processes.push(process);
  return process;
}

/** A local publication fixture pins goals exactly once, without involving CLI execution. */
function publish(state: State, process: ProcessDefinition): ProcessVersion {
  const version: ProcessVersion = {
    version: process.versions.length + 1, name: process.name, description: process.description,
    project_id: process.project_id, goal: process.goal, parent_process_id: process.parent_process_id ?? null,
    goal_ancestry: pinGoalAncestry(state, process), tasks: structuredClone(process.tasks), edges: structuredClone(process.edges),
    constraints: structuredClone(process.constraints), published_at: '2026-11-16T12:00:00.000Z', content_hash: '',
  };
  version.content_hash = contextHash({ ...version, content_hash: undefined });
  process.versions.push(version); process.published_version = version.version;
  return version;
}

function invalidConfiguration(error: unknown): boolean {
  return (error as Error & { code?: string }).code === 'INVALID_CONFIGURATION';
}

function goalBlock(prompt: string): Record<string, unknown> {
  const start = prompt.indexOf('Pinned process goal context (ancestors ordered root to immediate parent):\n');
  assert.ok(start >= 0);
  const contentStart = prompt.indexOf('\n', start) + 1;
  const end = prompt.indexOf('\n\nLocal task objective:', contentStart);
  assert.ok(end > contentStart);
  return JSON.parse(prompt.slice(contentStart, end)) as Record<string, unknown>;
}

test('child publication flattens the selected published parent ancestry, never newer drafts or grandparents', () => {
  const state = seedState();
  const root = draft(state, 'root', 'Original root objective');
  const rootV1 = publish(state, root);
  const parent = draft(state, 'parent', 'Published parent objective', root.id);
  const parentV1 = publish(state, parent);
  root.goal = 'New root objective that parent has not adopted';
  publish(state, root);
  parent.goal = 'Unpublished replacement parent objective';
  const child = draft(state, 'child', 'Own child objective', parent.id);
  const ancestry = pinGoalAncestry(state, child);

  assert.deepEqual(ancestry.map(entry => entry.process_id), [root.id, parent.id]);
  assert.deepEqual(ancestry.map(entry => entry.goal), ['Original root objective', 'Published parent objective']);
  assert.deepEqual(ancestry.map(entry => entry.process_version), [rootV1.version, parentV1.version]);
  assert.equal(ancestry[0].content_hash, rootV1.content_hash);
  assert.equal(ancestry[1].content_hash, parentV1.content_hash);
  ancestry[0].goal = 'Mutated result outside the publisher';
  assert.equal(parentV1.goal_ancestry![0].goal, 'Original root objective', 'the returned array is not an alias of parent history');
  assert.equal(pinGoalAncestry(state, child)[0].goal, 'Original root objective');
});

test('goal parent links reject self-reference, cycles, missing parents, unpublished parents, and other projects', () => {
  const scenarios = [
    (state: State, child: ProcessDefinition) => { child.parent_process_id = child.id; },
    (state: State, child: ProcessDefinition) => {
      const parent = draft(state, 'cyclic-parent', 'Parent objective', child.id);
      child.parent_process_id = parent.id;
    },
    (_state: State, child: ProcessDefinition) => { child.parent_process_id = 'does-not-exist'; },
    (state: State, child: ProcessDefinition) => { child.parent_process_id = draft(state, 'unpublished-parent', 'Parent objective').id; },
    (state: State, child: ProcessDefinition) => {
      const parent = draft(state, 'cross-project-parent', 'Parent objective');
      parent.project_id = 'another-project'; publish(state, parent); child.parent_process_id = parent.id;
    },
  ];
  for (const arrange of scenarios) {
    const state = seedState(); const child = draft(state, 'child', 'Own goal'); arrange(state, child);
    const before = structuredClone(state);
    assert.throws(() => pinGoalAncestry(state, child), invalidConfiguration);
    assert.ok(validateProcessGoals(state, child).length > 0);
    assert.deepEqual(state, before, 'rejected context compilation cannot partially change stored definitions');
  }
});

test('published ancestry rejects forged links, repeated process identities, and a child appearing in its own path', () => {
  const state = seedState();
  const root = draft(state, 'root', 'Root objective'); publish(state, root);
  const child = draft(state, 'child', 'Child objective', root.id);
  const valid = publish(state, child);
  const inconsistent = structuredClone(valid); inconsistent.parent_process_id = 'different-parent';
  assert.throws(() => createProcessContext(child.id, inconsistent, 'Run objective'), invalidConfiguration);
  const repeated = structuredClone(valid); repeated.goal_ancestry!.push(structuredClone(repeated.goal_ancestry![0]));
  assert.throws(() => createProcessContext(child.id, repeated, 'Run objective'), invalidConfiguration);
  const self = structuredClone(valid); self.goal_ancestry![0].process_id = child.id; self.parent_process_id = child.id;
  assert.throws(() => createProcessContext(child.id, self, 'Run objective'), invalidConfiguration);
});

test('the maximum parent depth is admitted exactly and the next level is rejected without dropping a goal', () => {
  const state = seedState(); let parent: ProcessDefinition | null = null;
  for (let index = 0; index <= MAX_GOAL_ANCESTORS; index++) {
    const process = draft(state, 'depth-' + index, 'Complete goal for depth ' + index, parent?.id ?? null);
    const version = publish(state, process);
    assert.equal(version.goal_ancestry!.length, index);
    parent = process;
  }
  const tooDeep = draft(state, 'too-deep', 'Goal that must not be silently omitted', parent!.id);
  assert.throws(() => pinGoalAncestry(state, tooDeep), invalidConfiguration);
  assert.equal(parent!.versions[0].goal_ancestry!.length, MAX_GOAL_ANCESTORS);
});

test('goal bounds measure UTF-8 bundle size and reject excess without truncating otherwise valid goals', () => {
  assert.equal(cleanGoal('a'.repeat(MAX_GOAL_CHARS)).length, MAX_GOAL_CHARS);
  assert.throws(() => cleanGoal('a'.repeat(MAX_GOAL_CHARS + 1)), invalidConfiguration);
  const unicodeGoal = '🙂'.repeat(1500); const asciiGoal = 'a'.repeat(unicodeGoal.length);
  assert.ok(unicodeGoal.length <= MAX_GOAL_CHARS);
  assert.ok(Buffer.byteLength(unicodeGoal, 'utf8') > Buffer.byteLength(asciiGoal, 'utf8'));
  const ascii = seedState(); let asciiParent: ProcessDefinition | null = null;
  for (let index = 0; index < 6; index++) {
    const process = draft(ascii, 'ascii-' + index, asciiGoal, asciiParent?.id ?? null);
    publish(ascii, process); asciiParent = process;
  }
  const unicode = seedState(); let unicodeParent: ProcessDefinition | null = null; let rejected = false;
  for (let index = 0; index < 6; index++) {
    const process = draft(unicode, 'unicode-' + index, unicodeGoal, unicodeParent?.id ?? null);
    try { publish(unicode, process); unicodeParent = process; }
    catch (error) { assert.ok(invalidConfiguration(error)); rejected = true; break; }
  }
  assert.equal(rejected, true, 'equal character counts do not imply equal UTF-8 admission size');
  assert.equal(unicodeParent!.versions[0].goal, unicodeGoal);
  assert.ok(unicodeParent!.versions[0].goal_ancestry!.every(entry => entry.goal === unicodeGoal));
});

test('legacy fallback identifies its source and does not claim historical explicit goals or ancestry', () => {
  const state = seedState(); const version = structuredClone(state.processes[0].versions[0]);
  delete version.goal; delete version.parent_process_id; delete version.goal_ancestry;
  const description = createProcessContext(state.processes[0].id, version, 'A separate run objective');
  assert.equal(description.process.goal_source, 'description');
  assert.equal(description.process.goal, version.description.trim());
  assert.deepEqual(description.ancestors, []);
  assert.equal(description.run_objective, 'A separate run objective');
  version.description = '';
  const name = createProcessContext(state.processes[0].id, version, 'Another run');
  assert.equal(name.process.goal_source, 'name');
  assert.equal(name.process.goal, version.name);
  version.goal = 'Explicit goal';
  const explicit = createProcessContext(state.processes[0].id, version, 'Another run');
  assert.equal(explicit.process.goal_source, 'explicit');
  assert.equal(explicit.process.goal, 'Explicit goal');
});

test('task contexts preserve separate parent, process, run, task, input, and feedback fields in the exact prompt', () => {
  const state = seedState();
  const root = draft(state, 'root', 'Serve customers fairly.\nPreserve uncertainty.'); publish(state, root);
  const child = draft(state, 'child', 'Compare two approaches without inventing evidence.', root.id);
  const version = publish(state, child);
  const runObjective = 'Run objective: compare opção A and B.\nDo not lose this final line.';
  const processContext = createProcessContext(child.id, version, runObjective);
  const task = structuredClone(version.tasks[0]);
  task.description = 'Local task objective: identify assumptions.';
  task.instructions = '  Exact task instructions\r\nwith spaces and λ.  ';
  task.agent_snapshot = structuredClone(state.agents[0]);
  task.agent_snapshot.instructions = 'Exact reusable instructions: café.';
  const input = '  Dependency result\r\nKeep exact whitespace and 漢字.  ';
  const feedback = '  Review feedback\nPreserve the original process goal.  ';
  const context = createTaskContext(processContext, task, input, feedback, true);
  const prompt = renderTaskPrompt(context);
  const pinned = goalBlock(prompt);
  assert.deepEqual(pinned.ancestors, processContext.ancestors);
  assert.deepEqual(pinned.process, processContext.process);
  assert.equal(pinned.run_objective, runObjective);
  assert.ok(prompt.includes(task.description));
  assert.ok(prompt.includes(task.instructions));
  assert.ok(prompt.includes(task.agent_snapshot.instructions));
  assert.ok(prompt.includes(input));
  assert.ok(prompt.includes(feedback));
  assert.match(prompt, /input was truncated.*pinned goals and the run objective above remain complete/);
  assert.equal(promptHash(prompt), createHash('sha256').update(Buffer.from(prompt, 'utf8')).digest('hex'));
  assert.notEqual(promptHash(prompt), promptHash(prompt + '\n'), 'the fingerprint binds exact bytes, not approximate meaning');
});

test('rework changes the attempt context hash while goals stay pinned and task snapshots do not alias live inputs', () => {
  const state = seedState(); const process = draft(state, 'root', 'Immutable process goal');
  const version = publish(state, process);
  const pinned = createProcessContext(process.id, version, 'Immutable run objective');
  const task = structuredClone(version.tasks[0]);
  const initial = createTaskContext(pinned, task, 'Original business input');
  const rework = createTaskContext(pinned, task, 'Original business input', 'Add a counterexample.');
  assert.notEqual(initial.context_hash, rework.context_hash);
  assert.equal(initial.process_context.context_hash, rework.process_context.context_hash);
  assert.notEqual(promptHash(renderTaskPrompt(initial)), promptHash(renderTaskPrompt(rework)));
  const before = structuredClone(initial);
  pinned.process.goal = 'A later mutation outside the snapshot'; task.instructions = 'Changed draft instructions';
  version.goal = 'A changed version fixture';
  assert.deepEqual(initial, before, 'created task evidence retains its immutable copy of the supplied context');
  const { context_hash: _hash, ...content } = initial;
  assert.equal(contextHash(content), initial.context_hash);
});

test('context hashes are key-order stable and ancestry-order sensitive', () => {
  assert.equal(contextHash({ process: { goal: 'G', name: 'N' }, run: 'R' }), contextHash({ run: 'R', process: { name: 'N', goal: 'G' } }));
  assert.notEqual(contextHash({ ancestry: ['root', 'parent'] }), contextHash({ ancestry: ['parent', 'root'] }));
});

test('complete prompt validation admits the exact UTF-8 limit and rejects one extra byte without truncation', () => {
  const exact = '🙂'.repeat(MAX_CLI_PROMPT_BYTES / 4);
  assert.equal(Buffer.byteLength(exact, 'utf8'), MAX_CLI_PROMPT_BYTES);
  assert.doesNotThrow(() => validatePromptSize(exact));
  assert.throws(() => validatePromptSize(exact + 'x'), invalidConfiguration);
  assert.equal(exact.length, MAX_CLI_PROMPT_BYTES / 2);
});
