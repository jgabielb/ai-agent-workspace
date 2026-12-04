import { useEffect, useRef, useState } from 'react';
import BpmnModeler from 'bpmn-js/lib/Modeler';
import 'bpmn-js/dist/assets/diagram-js.css';
import 'bpmn-js/dist/assets/bpmn-font/css/bpmn.css';
import { makeBpmn, readBpmn, type BpmnItem } from './bpmn';
import type { Dependency } from './shared';

export function BpmnEditor({ name, items, edges, onApply, onClose }: { name: string; items: BpmnItem[]; edges: Dependency[]; onApply: (result: { names: Record<string, string>; edges: Dependency[] }) => void; onClose: () => void }) {
  const container = useRef<HTMLDivElement>(null); const modeler = useRef<BpmnModeler | null>(null);
  const initial = useRef({ name, items: structuredClone(items), edges: structuredClone(edges) });
  const [error, setError] = useState(''); const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!container.current) return;
    const editor = new BpmnModeler({ container: container.current }); modeler.current = editor; let mounted = true;
    try { void editor.importXML(makeBpmn(initial.current.items, initial.current.edges, initial.current.name)).then(() => { if (mounted) { (editor.get('canvas') as { zoom: (mode: string) => void }).zoom('fit-viewport'); setReady(true); } }).catch((err: Error) => { if (mounted) setError(err.message); }); }
    catch (err) { setError((err as Error).message); }
    return () => { mounted = false; modeler.current = null; editor.destroy(); };
  }, []);
  const xml = async () => { const result = await modeler.current!.saveXML({ format: true }); if (!result.xml) throw new Error('Could not serialize the BPMN diagram.'); return result.xml; };
  const apply = async () => { try { const result = await readBpmn(await xml(), initial.current.items, initial.current.edges); setError(''); onApply(result); } catch (err) { setError((err as Error).message); } };
  const download = async () => { try { const data = await xml(); const url = URL.createObjectURL(new Blob([data], { type: 'application/xml' })); const link = document.createElement('a'); link.href = url; link.download = 'workspace-process.bpmn'; link.click(); URL.revokeObjectURL(url); } catch (err) { setError((err as Error).message); } };
  const upload = async (file?: File) => { if (!file) return; try { if (file.size > 1_000_000) throw new Error('Choose a BPMN file under 1 MB.'); const value = await file.text(); await readBpmn(value, initial.current.items, initial.current.edges); await modeler.current!.importXML(value); (modeler.current!.get('canvas') as { zoom: (mode: string) => void }).zoom('fit-viewport'); setError(''); } catch (err) { setError((err as Error).message); } };
  return <div className="panel subsection"><div className="panel-heading"><h3>BPMN editor · {name}</h3><div className="actions"><button className="button" onClick={onClose}>Close</button><button className="button" disabled={!ready} onClick={() => void download()}>Export .bpmn</button><label className="button" style={{ cursor: 'pointer' }}>Import .bpmn<input type="file" accept=".bpmn,.xml,application/xml,text/xml" hidden onChange={event => { void upload(event.target.files?.[0]); event.target.value = ''; }} /></label><button className="button primary" disabled={!ready} onClick={() => void apply()}>Apply to draft</button></div></div><div className="panel-body"><p className="help">Edit names and connections using start/end events and parallel gateways. Keep all existing activities and their types. Apply updates the draft; save and publish separately. Other BPMN elements are rejected before applying.</p>{error && <div className="blocker" role="alert">{error}</div>}<div ref={container} style={{ height: 520, width: '100%', border: '1px solid #dce4dd', position: 'relative' }} /></div></div>;
}
