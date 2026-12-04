import { z } from 'zod';

const verdict = z.enum(['accept', 'reject', 'request_changes', 'insufficient_evidence']);
const textCheck = z.object({ when: z.enum(['contains', 'not_contains']), text: z.string().min(1).max(1000), verdict, reason: z.string().trim().min(1).max(1000) }).strict();
const metricCheck = z.object({ when: z.enum(['metric_above', 'metric_below']), metric_id: z.enum(['deliverable_coverage', 'first_pass_acceptance', 'rework', 'elapsed', 'cli_cost']), threshold: z.number().finite().nonnegative(), verdict, reason: z.string().trim().min(1).max(1000) }).strict();
const fieldName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const itemCheck = z.object({ when: z.literal('items_missing_fields'), items_key: fieldName, required_fields: z.array(fieldName).min(1).max(20), shortlist_key: fieldName.optional(), item_id_field: fieldName.optional(), reference_source_id: z.string().min(1).max(200).optional(), reference_list_key: fieldName.optional(), verdict, reason: z.string().trim().min(1).max(1000) }).strict().superRefine((value, context) => {
  if (!!value.reference_source_id !== !!value.reference_list_key || !!value.item_id_field !== !!(value.shortlist_key || value.reference_source_id) || value.shortlist_key && value.reference_source_id) context.addIssue({ code: 'custom', message: 'Choose either an output shortlist or a named upstream shortlist with an item ID field.' });
  if (new Set(value.required_fields).size !== value.required_fields.length) context.addIssue({ code: 'custom', message: 'Required fields must be unique.' });
});
export const validatorScriptSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
  name: z.string().trim().min(1).max(200),
  checks: z.array(z.union([textCheck, metricCheck, itemCheck])).min(1).max(30),
  otherwise: z.object({ verdict, reason: z.string().trim().min(1).max(1000) }).strict(),
}).strict();
export type ValidatorScript = z.infer<typeof validatorScriptSchema>;

/** A bounded, side-effect-free script evaluated in order against candidate output. */
export function evaluateValidatorScript(script: ValidatorScript, output: string | null, metrics: import('./shared').UnitMetric[] = [], evidence: { source_id: string; output: string }[] = []) {
  const validated = validatorScriptSchema.parse(script);
  for (const check of validated.checks) {
    if ('text' in check) {
      if (!output?.trim()) return { verdict: 'insufficient_evidence' as const, reason: 'The candidate output is empty.' };
      const matches = output.includes(check.text);
      if (check.when === 'contains' ? matches : !matches) return { verdict: check.verdict, reason: check.reason };
    } else if ('metric_id' in check) {
      const metric = metrics.find(item => item.id === check.metric_id);
      if (!metric || metric.value === null || !Number.isFinite(metric.value) || !metric.run_ids.length || (metric.id === 'cli_cost' && (metric.coverage_numerator === undefined || metric.coverage_denominator === undefined || metric.coverage_numerator < metric.coverage_denominator))) return { verdict: 'insufficient_evidence' as const, reason: 'Metric ' + check.metric_id + ' is unavailable or has incomplete coverage.' };
      if (check.when === 'metric_above' ? metric.value > check.threshold : metric.value < check.threshold) return { verdict: check.verdict, reason: check.reason };
    } else {
      if (!output || new TextEncoder().encode(output).length > 128000) return { verdict: 'insufficient_evidence' as const, reason: 'Structured output is missing or exceeds 128 KB.' };
      let document: unknown;
      try { document = JSON.parse(output); } catch { return { verdict: 'insufficient_evidence' as const, reason: 'Structured output is not valid JSON.' }; }
      if (!document || typeof document !== 'object' || Array.isArray(document)) return { verdict: 'insufficient_evidence' as const, reason: 'Structured output must be a JSON object.' };
      const object = document as Record<string, unknown>; const items = object[check.items_key];
      if (!Array.isArray(items) || !items.length || items.length > 100 || items.some(item => !item || typeof item !== 'object' || Array.isArray(item))) return { verdict: 'insufficient_evidence' as const, reason: 'The required items list is missing, empty, or invalid.' };
      if (check.item_id_field && (check.shortlist_key || check.reference_source_id)) {
        let shortlist: unknown;
        if (check.reference_source_id && check.reference_list_key) {
          const sources = evidence.filter(item => item.source_id === check.reference_source_id);
          if (sources.length !== 1 || new TextEncoder().encode(sources[0].output).length > 128000) return { verdict: 'insufficient_evidence' as const, reason: 'The selected upstream shortlist evidence is unavailable or ambiguous.' };
          try { const source = JSON.parse(sources[0].output); shortlist = source && typeof source === 'object' && !Array.isArray(source) ? source[check.reference_list_key] : undefined; } catch { return { verdict: 'insufficient_evidence' as const, reason: 'The selected upstream shortlist is not valid JSON.' }; }
        } else shortlist = object[check.shortlist_key!];
        const ids = items.map(item => (item as Record<string, unknown>)[check.item_id_field!]);
        if (!Array.isArray(shortlist) || !shortlist.length || shortlist.length > 100 || shortlist.some(id => typeof id !== 'string' || !id.trim()) || new Set(shortlist).size !== shortlist.length || ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) return { verdict: 'insufficient_evidence' as const, reason: 'Shortlist or item identifiers are missing or invalid.' };
        if (shortlist.some(id => !ids.includes(id)) || ids.some(id => !shortlist.includes(id))) return { verdict: check.verdict, reason: check.reason + ' The shortlist and estimates do not match.' };
      }
      const missing = items.some(item => check.required_fields.some(field => { const value = (item as Record<string, unknown>)[field]; return typeof value !== 'string' && typeof value !== 'number' || typeof value === 'string' && !value.trim() || typeof value === 'number' && !Number.isFinite(value); }));
      if (missing) return { verdict: check.verdict, reason: check.reason };
    }
  }
  return validated.otherwise;
}
