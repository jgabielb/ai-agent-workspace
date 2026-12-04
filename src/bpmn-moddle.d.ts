declare module 'bpmn-moddle' {
  export class BpmnModdle {
    fromXML(xml: string): Promise<{ rootElement: { rootElements: unknown[] }; warnings: { message: string }[] }>;
  }
}
