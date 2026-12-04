import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createStore, type WorkspaceStore } from '../server/store.js';
import { promptHash } from '../server/goal-context.js';
import type { LocalCommand, ProcessDefinition } from '../src/shared.js';

test('published ancestor goals and exact CLI prompt survive disk reopen without re-reading parent edits', async () => {
  const testRoot = resolve(fileURLToPath(new URL('../.test-data/', import.meta.url)));
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(resolve(testRoot, 'goal-context-'));
  let store: WorkspaceStore | undefined;
  try {
    store = await createStore(directory);
    const command = async (type: LocalCommand['type'], payload: Record<string, unknown>, expected_revision?: number) => store!.execute({ type, payload, expected_revision, idempotency_key: randomUUID() });
    const save = async (process: ProcessDefinition) => command('process.save', { process }, process.revision);
    let parent = structuredClone((await store.getState()).processes[0]);
    parent.goal = 'Make personal AI work understandable and reviewable.';
    await save(parent);
    await command('process.publish', { process_id: parent.id });
    await command('cli.configure', { enabled: true, prepare_compatible_profiles: true });
    const created = await command('cli.create_example', {});
    let child = structuredClone(created.state.processes.find(p => p.id === created.result.id)!);
    child.goal = 'Design the smallest useful context-inheritance experiment.';
    child.parent_process_id = parent.id;
    await save(child);
    await command('process.publish', { process_id: child.id });
    const started = await command('process.start', { process_id: child.id, input: 'Demonstrate how one task contributes to the wider goal.' });
    const runId = started.result.run_id!;
    for (let i = 0; i < 20; i++) {
      await store.advance(new Date(Date.now() + i * 1_000));
      const run = (await store.getState()).runs.find(r => r.id === runId)!;
      if (run.tasks[0].attempts.some(a => a.invocations.some(v => v.status === 'prepared'))) break;
    }
    const request = await store.claimCli('fixture-worker', ['claude_cli', 'codex_cli']);
    assert.ok(request);
    let run = (await store.getState()).runs.find(r => r.id === runId)!;
    const invocation = run.tasks[0].attempts[0].invocations[0];
    assert.ok(invocation.prompt_snapshot);
    assert.equal(invocation.prompt_snapshot, request.prompt);
    assert.equal(invocation.prompt_hash, promptHash(request.prompt));
    assert.ok(request.prompt.includes(parent.goal));
    assert.ok(request.prompt.includes(child.goal));
    const captured = structuredClone({ context: run.context_snapshot, task: run.tasks[0].context_snapshot,
      attempt: run.tasks[0].attempts[0].context_snapshot, invocation });

    parent = structuredClone((await store.getState()).processes.find(p => p.id === parent.id)!);
    parent.goal = 'A later parent goal must not rewrite an existing child run.';
    await save(parent);
    await command('process.publish', { process_id: parent.id });
    await store.close(); store = undefined;
    store = await createStore(directory);
    run = (await store.getState()).runs.find(r => r.id === runId)!;
    assert.deepEqual({ context: run.context_snapshot, task: run.tasks[0].context_snapshot,
      attempt: run.tasks[0].attempts[0].context_snapshot, invocation: run.tasks[0].attempts[0].invocations[0] }, captured);
    assert.equal(run.context_snapshot!.ancestors[0].goal, 'Make personal AI work understandable and reviewable.');
    assert.equal(await store.recoverCli('restarted-fixture-worker'), true);
    assert.equal(await store.claimCli('restarted-fixture-worker', ['claude_cli', 'codex_cli']), null);
    assert.equal((await store.getState()).cli_results!.length, 0, 'no actual CLI or fabricated result was used by this test');
  } finally {
    if (store) await store.close();
    const checked = resolve(directory);
    assert.ok(checked.startsWith(testRoot + sep), 'cleanup must stay in the dedicated test-data directory');
    await rm(checked, { recursive: true, force: true });
  }
});
