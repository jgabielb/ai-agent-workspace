import assert from 'node:assert/strict';
import test from 'node:test';
import { hasVerifiedWebEvidence, safeWebUrl } from '../server/web-evidence.js';
import type { CliResultRecord } from '../src/shared.js';

test('web evidence links reject unsafe protocols, credentials, private literal addresses, and secret-bearing queries', () => {
  for (const url of ['javascript:alert(1)', 'file:///C:/data', 'https://user:password@example.org/',
    'http://localhost:4317/', 'https://127.0.0.1/', 'http://2130706433/', 'https://10.1.2.3/',
    'https://192.168.1.1/', 'http://[::1]/', 'http://[::ffff:7f00:1]/',
    'https://example.org/?access_token=private', 'https://example.org/?X-Amz-Signature=private',
    'https://example.org/?api-key=private', 'https://example.org/\nunsafe']) assert.equal(safeWebUrl(url), null, url);
  assert.equal(safeWebUrl('https://example.org/docs?section=tools#search'), 'https://example.org/docs?section=tools#search');
});

test('required research needs matching successful tool-result evidence, not answer links or failed calls', () => {
  const evidence: Pick<CliResultRecord, 'web_evidence_status' | 'web_activity' | 'sources'> = {
    web_evidence_status: 'observed', web_activity: [{ id: 'web-1', tool: 'web_search', status: 'succeeded',
      query: 'public documentation', url: null, source_urls: ['https://example.org/docs'], error: null }],
    sources: [{ url: 'https://example.org/docs', title: 'Docs', provenance: 'tool_result' }],
  };
  assert.equal(hasVerifiedWebEvidence(evidence), true);
  assert.equal(hasVerifiedWebEvidence({ ...evidence, web_evidence_status: 'partial' }), true);
  assert.equal(hasVerifiedWebEvidence({ ...evidence, web_evidence_status: 'missing' }), false);
  assert.equal(hasVerifiedWebEvidence({ ...evidence, web_activity: [] }), false);
  assert.equal(hasVerifiedWebEvidence({ ...evidence, web_activity: [{ ...evidence.web_activity![0], status: 'failed' }] }), false);
  assert.equal(hasVerifiedWebEvidence({ ...evidence, sources: [{ ...evidence.sources![0], provenance: 'model_reported' }] }), false);
  assert.equal(hasVerifiedWebEvidence({ ...evidence, sources: [{ ...evidence.sources![0], url: 'https://unrelated.example/' }] }), false);
  assert.equal(hasVerifiedWebEvidence({}), false);
});
