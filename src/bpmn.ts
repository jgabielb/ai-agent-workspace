import { BpmnModdle } from 'bpmn-moddle';
import type { Dependency } from './shared';

export type BpmnItem = { id: string; name: string; type: 'human' | 'agent' | 'integration' | 'process' };
type Shape = { id: string; type: string; name?: string; x: number; y: number; width: number; height: number };
const escapeXml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const itemId = (id: string) => 'Activity_' + Array.from(new TextEncoder().encode(id), byte => byte.toString(16).padStart(2, '0')).join('');

// All joins are explicit parallel gateways: an ordinary BPMN task with multiple
// incoming flows is not the all-predecessors join used by the workspace.
export function makeBpmn(items: BpmnItem[], dependencies: Dependency[], name: string): string {
  if (!items.length) throw new Error('Add at least one process or task before opening BPMN.');
  const shapes: Shape[] = [{ id: 'Start', type: 'startEvent', x: 30, y: 110, width: 36, height: 36 }];
  const flows: { source: string; target: string }[] = [];
  const gateway = (id: string, x: number, y: number) => { shapes.push({ id, type: 'parallelGateway', x, y, width: 50, height: 50 }); return id; };
  const outgoing = new Map(items.map(item => [item.id, dependencies.filter(edge => edge.source === item.id)]));
  const incoming = new Map(items.map(item => [item.id, dependencies.filter(edge => edge.target === item.id)]));
  const roots = items.filter(item => !incoming.get(item.id)!.length), leaves = items.filter(item => !outgoing.get(item.id)!.length);
  if (!roots.length || !leaves.length) throw new Error('The graph must be acyclic before it can be represented in BPMN.');
  const addFlow = (source: string, target: string) => flows.push({ source, target });
  const split = roots.length > 1 ? gateway('StartSplit', 95, 103) : 'Start';
  if (split !== 'Start') addFlow('Start', split);
  items.forEach((item, index) => {
    const x = 200 + index * 270, y = 80 + (index % 2) * 165;
    const target = itemId(item.id), inputs = incoming.get(item.id)!;
    shapes.push({ id: target, type: item.type === 'human' ? 'userTask' : item.type === 'process' ? 'callActivity' : 'serviceTask', name: item.name, x, y, width: 140, height: 80 });
    const join = inputs.length > 1 ? gateway('Join_' + target, x - 75, y + 15) : target;
    if (join !== target) addFlow(join, target);
    if (!inputs.length) addFlow(split, join);
    for (const edge of inputs) addFlow(itemId(edge.source), join);
  });
  const endX = 250 + items.length * 270;
  const endJoin = leaves.length > 1 ? gateway('EndJoin', endX - 100, 103) : 'End';
  shapes.push({ id: 'End', type: 'endEvent', x: endX, y: 110, width: 36, height: 36 });
  for (const item of leaves) addFlow(itemId(item.id), endJoin);
  if (endJoin !== 'End') addFlow(endJoin, 'End');
  const elements = shapes.map(shape => `<bpmn:${shape.type} id="${shape.id}"${shape.name === undefined ? '' : ` name="${escapeXml(shape.name)}"`}/>`).join('\n');
  const sequence = flows.map((flow, index) => `<bpmn:sequenceFlow id="Flow_${index}" sourceRef="${flow.source}" targetRef="${flow.target}"/>`).join('\n');
  const diShapes = shapes.map(shape => `<bpmndi:BPMNShape id="DI_${shape.id}" bpmnElement="${shape.id}"><dc:Bounds x="${shape.x}" y="${shape.y}" width="${shape.width}" height="${shape.height}"/></bpmndi:BPMNShape>`).join('\n');
  const diEdges = flows.map((flow, index) => { const source = shapes.find(shape => shape.id === flow.source)!, target = shapes.find(shape => shape.id === flow.target)!; return `<bpmndi:BPMNEdge id="DI_Flow_${index}" bpmnElement="Flow_${index}"><di:waypoint x="${source.x + source.width}" y="${source.y + source.height / 2}"/><di:waypoint x="${target.x}" y="${target.y + target.height / 2}"/></bpmndi:BPMNEdge>`; }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" id="Definitions_1" targetNamespace="https://agentworkspace.local/bpmn"><bpmn:process id="Process_1" name="${escapeXml(name)}" isExecutable="false">${elements}${sequence}</bpmn:process><bpmndi:BPMNDiagram id="Diagram_1"><bpmndi:BPMNPlane id="Plane_1" bpmnElement="Process_1">${diShapes}${diEdges}</bpmndi:BPMNPlane></bpmndi:BPMNDiagram></bpmn:definitions>`;
}

type Element = { $type: string; id: string; name?: string; sourceRef?: Element; targetRef?: Element; eventDefinitions?: unknown[]; loopCharacteristics?: unknown; extensionElements?: unknown; conditionExpression?: unknown; default?: unknown; $attrs?: Record<string, unknown>; flowElements?: Element[] };
export async function readBpmn(xml: string, items: BpmnItem[], previous: Dependency[]): Promise<{ names: Record<string, string>; edges: Dependency[] }> {
  if (xml.length > 1_000_000 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('BPMN file is too large or contains a prohibited XML declaration.');
  const { rootElement, warnings } = await new BpmnModdle().fromXML(xml);
  if (warnings.length) throw new Error('The BPMN document contains unsupported or invalid content: ' + warnings[0].message);
  const roots = rootElement.rootElements as Element[];
  if (roots.length !== 1 || roots[0].$type !== 'bpmn:Process') throw new Error('Use exactly one BPMN process and no collaborations or external definitions.');
  const process = roots[0];
  const allowedKeys = (value: object, keys: string[]) => Object.keys(value).every(key => key === '$type' || key === '$attrs' || keys.includes(key));
  if (process.extensionElements || Object.keys(process.$attrs ?? {}).length || !allowedKeys(process, ['id', 'name', 'isExecutable', 'flowElements'])) throw new Error('Process extensions, lanes, and other process properties are not supported.');
  const all = process.flowElements ?? [], nodes = all.filter(element => element.$type !== 'bpmn:SequenceFlow'), flows = all.filter(element => element.$type === 'bpmn:SequenceFlow');
  const supported = new Set(['bpmn:StartEvent', 'bpmn:EndEvent', 'bpmn:ParallelGateway', 'bpmn:UserTask', 'bpmn:ServiceTask', 'bpmn:CallActivity']);
  if (nodes.some(node => !supported.has(node.$type) || node.eventDefinitions?.length || node.loopCharacteristics || node.extensionElements || Object.keys(node.$attrs ?? {}).length || !allowedKeys(node, ['id', 'name', 'incoming', 'outgoing', 'gatewayDirection']))) throw new Error('Only plain start/end events, parallel gateways, and existing workspace activities are supported.');
  if (flows.some(flow => !flow.sourceRef || !flow.targetRef || flow.conditionExpression || flow.extensionElements || Object.keys(flow.$attrs ?? {}).length || !allowedKeys(flow, ['id', 'sourceRef', 'targetRef']))) throw new Error('Conditional flows and flow extensions are not supported.');
  const starts = nodes.filter(node => node.$type === 'bpmn:StartEvent'), ends = nodes.filter(node => node.$type === 'bpmn:EndEvent');
  if (starts.length !== 1 || ends.length !== 1) throw new Error('Use exactly one start event and one end event.');
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (byId.size !== nodes.length || flows.some(flow => !byId.has(flow.sourceRef!.id) || !byId.has(flow.targetRef!.id))) throw new Error('Invalid BPMN element references.');
  const incoming = (id: string) => flows.filter(flow => flow.targetRef!.id === id).map(flow => flow.sourceRef!.id);
  const outgoing = (id: string) => flows.filter(flow => flow.sourceRef!.id === id).map(flow => flow.targetRef!.id);
  if (incoming(starts[0].id).length || outgoing(starts[0].id).length !== 1 || incoming(ends[0].id).length !== 1 || outgoing(ends[0].id).length) throw new Error('Start and end events must have one outgoing and one incoming flow respectively.');
  const lookup = new Map(items.map(item => [itemId(item.id), item]));
  const activities = nodes.filter(node => ['bpmn:UserTask', 'bpmn:ServiceTask', 'bpmn:CallActivity'].includes(node.$type));
  if (activities.length !== items.length || activities.some(node => !lookup.has(node.id))) throw new Error('Create or remove activities in the workspace editor; BPMN must retain each existing activity and its ID.');
  for (const node of activities) {
    const item = lookup.get(node.id)!; const expected = item.type === 'human' ? 'bpmn:UserTask' : item.type === 'process' ? 'bpmn:CallActivity' : 'bpmn:ServiceTask';
    if (node.$type !== expected || incoming(node.id).length !== 1 || !outgoing(node.id).length) throw new Error('Activity types must stay unchanged. Multiple incoming flows require an explicit parallel gateway.');
    if (!node.name?.trim()) throw new Error('Every activity needs a name.');
    if (item.type === 'process' && node.name !== item.name) throw new Error('Rename project processes in the process editor.');
  }
  if (nodes.some(node => node.$type === 'bpmn:ParallelGateway' && (!incoming(node.id).length || !outgoing(node.id).length || node.default))) throw new Error('Every parallel gateway must have incoming and outgoing flow.');
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string) => { if (visiting.has(id)) throw new Error('Loops are not supported.'); if (visited.has(id)) return; visiting.add(id); outgoing(id).forEach(visit); visiting.delete(id); visited.add(id); };
  visit(starts[0].id);
  if (visited.size !== nodes.length) throw new Error('All elements must be reachable from the start event.');
  const reachesEnd = (id: string, seen = new Set<string>()): boolean => id === ends[0].id || (!seen.has(id) && (seen.add(id), outgoing(id).some(next => reachesEnd(next, seen))));
  if (nodes.some(node => !reachesEnd(node.id))) throw new Error('Every path must reach the end event.');
  const prior = (id: string): string[] => incoming(id).flatMap(source => lookup.has(source) ? [lookup.get(source)!.id] : byId.get(source)!.$type === 'bpmn:StartEvent' ? [] : prior(source));
  const edges: Dependency[] = [], names: Record<string, string> = {};
  for (const node of activities) { const item = lookup.get(node.id)!; names[item.id] = node.name!.trim(); for (const source of new Set(prior(node.id))) edges.push({ id: previous.find(edge => edge.source === source && edge.target === item.id)?.id ?? crypto.randomUUID(), source, target: item.id }); }
  return { names, edges };
}
