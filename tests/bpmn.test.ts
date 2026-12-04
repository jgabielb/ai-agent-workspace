import assert from 'node:assert/strict';
import test from 'node:test';
import { makeBpmn, readBpmn, type BpmnItem } from '../src/bpmn.js';

const items: BpmnItem[] = [{ id: 'ceo', name: 'CEO & direction', type: 'human' }, { id: 'research', name: 'Research', type: 'agent' }, { id: 'development', name: 'Development', type: 'agent' }, { id: 'marketing', name: 'Marketing', type: 'integration' }];
const edges = [{ id: 'one', source: 'ceo', target: 'research' }, { id: 'two', source: 'research', target: 'development' }, { id: 'three', source: 'research', target: 'marketing' }, { id: 'four', source: 'development', target: 'marketing' }];
test('BPMN round trip preserves an AND join, existing identities, and names', async () => {
  const xml = makeBpmn(items, edges, 'CEO process');
  assert.match(xml, /parallelGateway/);
  const result = await readBpmn(xml, items, edges);
  assert.deepEqual(result.edges.sort((a, b) => a.id.localeCompare(b.id)), [...edges].sort((a, b) => a.id.localeCompare(b.id)));
  assert.equal(result.names.ceo, 'CEO & direction');
});
test('BPMN rejects decisions, event triggers, loops and changed activity types', async () => {
  const xml = makeBpmn(items, edges, 'CEO process');
  await assert.rejects(readBpmn(xml.replace('parallelGateway', 'exclusiveGateway'), items, edges));
  await assert.rejects(readBpmn(xml.replace('<bpmn:startEvent id="Start"/>', '<bpmn:startEvent id="Start"><bpmn:timerEventDefinition /></bpmn:startEvent>'), items, edges));
  await assert.rejects(readBpmn(xml.replace('bpmn:userTask', 'bpmn:serviceTask'), items, edges));
  await assert.rejects(readBpmn(xml.replace('sourceRef="Start" targetRef="', 'sourceRef="End" targetRef="'), items, edges));
});
