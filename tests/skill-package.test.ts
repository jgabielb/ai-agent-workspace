import assert from 'node:assert/strict';
import test from 'node:test';
import { readSkillPackage, type SkillPackageFile } from '../src/skill-package.js';
import { applyCommand } from '../server/engine.js';
import { seedState } from '../server/seed.js';
import { renderTaskPrompt } from '../server/goal-context.js';
import { randomUUID } from 'node:crypto';

const file = (path: string, content: string): SkillPackageFile => {
  const bytes = new TextEncoder().encode(content);
  return { name: path.split('/').at(-1)!, webkitRelativePath: path, size: bytes.length, arrayBuffer: async () => bytes.buffer };
};

test('skill folder preserves nested paths and complete instructions', async () => {
  const skill = await readSkillPackage([file('research/SKILL.md', '---\nname: research\n---\nRead the guide.'), file('research/references/guide.md', 'Cite sources.'), file('research/scripts/check.py', 'print(1)')]);
  assert.equal(skill.folder, 'research');
  assert.match(skill.instructions, /Read the guide/);
  assert.deepEqual(skill.files.map(item => item.path), ['references/guide.md', 'scripts/check.py']);
});

test('skill folder rejects unsafe paths, duplicate names, binary and missing metadata', async () => {
  const root = file('research/SKILL.md', 'Instructions');
  await assert.rejects(readSkillPackage([root, file('research/../outside.txt', 'x')]), /safe relative/);
  await assert.rejects(readSkillPackage([root, file('research/A.md', 'x'), file('research/a.md', 'y')]), /unique/);
  await assert.rejects(readSkillPackage([root, file('research/logo.png', 'x')]), /non-text/);
  await assert.rejects(readSkillPackage([file('research/guide.md', 'x')]), /SKILL.md/);
  await assert.rejects(readSkillPackage([root, { ...file('research/data.txt', 'x'), arrayBuffer: async () => new Uint8Array([255]).buffer }]), /UTF-8/);
});

test('imported package survives publication and supplies its reference to a new run', async () => {
  const pkg = await readSkillPackage([file('research/SKILL.md', 'Use references/guide.md.'), file('research/references/guide.md', 'Verify source dates.')]);
  const state = seedState();
  applyCommand(state, { type: 'skill.import', payload: { id: 'research', name: 'Research', version: '1.0.0', instructions: pkg.instructions, files: pkg.files, required_tools: [] }, idempotency_key: randomUUID() });
  const draft = structuredClone(state.processes[0]); draft.tasks[0].skill_refs = [{ id: 'research', version: '1.0.0' }];
  applyCommand(state, { type: 'process.save', payload: { process: draft }, expected_revision: draft.revision, idempotency_key: randomUUID() });
  applyCommand(state, { type: 'process.publish', payload: { process_id: draft.id }, idempotency_key: randomUUID() });
  const result = applyCommand(state, { type: 'process.start', payload: { process_id: draft.id, input: 'Explore' }, idempotency_key: randomUUID() });
  const task = state.runs.find(run => run.id === result.result.id)!.tasks[0];
  assert.match(renderTaskPrompt(task.context_snapshot!), /references\/guide.md/);
  assert.match(renderTaskPrompt(task.context_snapshot!), /Verify source dates/);
});
