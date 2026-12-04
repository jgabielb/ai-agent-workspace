import type { CliResultRecord } from '../src/shared.js';

/** Reject unsafe protocols, embedded credentials, and obvious local-address evidence links. */
export function safeWebUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1' || host === '::' || host.startsWith('::ffff:') || host.startsWith('fe80:') || /^f[cd][a-f0-9]{2}:/.test(host)) return null;
    const ipv4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
    if (ipv4) {
      const a = Number(ipv4[1]), b = Number(ipv4[2]);
      if (a === 0 || a === 10 || a === 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a >= 224) return null;
    }
    if ([...url.searchParams.keys()].some(key => /token|api.?key|^key$|password|secret|authorization|signature|credential/i.test(key))) return null;
    return url.href;
  } catch { return null; }
}

/** A model's statement or a reported URL alone cannot establish that a web tool ran. */
export function hasVerifiedWebEvidence(result: Pick<CliResultRecord, 'web_evidence_status' | 'web_activity' | 'sources'>): boolean {
  if (!['observed', 'partial'].includes(result.web_evidence_status ?? '') || !Array.isArray(result.web_activity) || !Array.isArray(result.sources)) return false;
  const observed = new Set(result.web_activity.filter(activity => activity?.status === 'succeeded'
    && ['web_search', 'web_fetch'].includes(activity.tool)).flatMap(activity => Array.isArray(activity.source_urls)
      ? activity.source_urls.map(safeWebUrl).filter((url): url is string => url !== null) : []));
  return result.sources.some(source => source?.provenance === 'tool_result' && observed.has(safeWebUrl(source.url) ?? ''));
}
