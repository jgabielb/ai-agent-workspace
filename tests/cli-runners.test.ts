import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { createCliRunners, parseClaudeResult, parseCodexEvents, type SpawnProcess } from '../server/cli-runners.js';
import type { CliRunnerKind, CliRunnerRequest } from '../src/shared.js';

const SESSION = '11111111-2222-4333-8444-555555555555';
const claudeFixture = (output = 'A useful answer.') => JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: output, session_id: SESSION,
  usage: { input_tokens: 2, cache_creation_input_tokens: 2810, cache_read_input_tokens: 535,
    output_tokens: 25, output_tokens_details: { thinking_tokens: 0 } },
  modelUsage: { 'claude-opus-5-5': { inputTokens: 2 } }, total_cost_usd: 0.023095,
});
const codexFixture = (text = 'A Codex answer.') => [
  { type: 'thread.started', thread_id: SESSION },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } },
  { type: 'turn.completed', usage: { input_tokens: 9075, cached_input_tokens: 0,
    cache_write_input_tokens: 0, output_tokens: 18, reasoning_output_tokens: 0 } },
].map(event => JSON.stringify(event)).join('\n');

test('Claude usage normalization includes disjoint cache input and preserves reported estimate provenance', () => {
  const result = parseClaudeResult(claudeFixture());
  assert.equal(result.status, 'succeeded');
  assert.equal(result.input_tokens, 3347);
  assert.equal(result.cached_input_tokens, 535);
  assert.equal(result.cache_write_tokens, 2810);
  assert.equal(result.output_tokens, 25);
  assert.equal(result.reasoning_tokens, 0);
  assert.equal(result.cost_estimate_usd, '0.023095');
  assert.equal(result.cost_basis, 'cli_reported_estimate');
  assert.equal(result.reported_model, 'claude-opus-5-5');
  assert.equal(result.session_id, SESSION);
});

test('missing Claude cache measurements remain unknown instead of manufacturing complete input totals', () => {
  const result = parseClaudeResult(JSON.stringify({ type: 'result', subtype: 'success', result: 'Answer',
    usage: { input_tokens: 2, output_tokens: 5 } }));
  assert.equal(result.status, 'succeeded');
  assert.equal(result.input_tokens, null);
  assert.equal(result.cached_input_tokens, null);
  assert.equal(result.cache_write_tokens, null);
  assert.equal(result.output_tokens, 5);
  assert.equal(result.reasoning_tokens, null);
  assert.equal(result.cost_estimate_usd, null);
  assert.equal(result.cost_basis, 'unavailable');
  assert.equal(result.reported_model, null);
});

test('Codex input already includes its cache subset and unreported cost/model remain unknown', () => {
  const result = parseCodexEvents(codexFixture());
  assert.equal(result.status, 'succeeded');
  assert.equal(result.output, 'A Codex answer.');
  assert.equal(result.input_tokens, 9075);
  assert.equal(result.cached_input_tokens, 0);
  assert.equal(result.cache_write_tokens, 0);
  assert.equal(result.output_tokens, 18);
  assert.equal(result.reasoning_tokens, 0);
  assert.equal(result.cost_estimate_usd, null);
  assert.equal(result.reported_model, null);
  assert.equal(result.cost_basis, 'unavailable');
  assert.equal(result.session_id, SESSION);
  const missing = parseCodexEvents([
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Partial measurements' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 3 } }),
  ].join('\n'));
  assert.equal(missing.cached_input_tokens, null);
  assert.equal(missing.cache_write_tokens, null);
  assert.equal(missing.reasoning_tokens, null);
});

test('terminal errors, malformed events, missing completion, and empty results cannot become false successes', () => {
  assert.match(parseClaudeResult(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true })).error!, /soft USD estimate threshold/);
  assert.match(parseClaudeResult(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true })).error!, /turn limit/);
  assert.equal(parseClaudeResult('{not json').status, 'failed');
  assert.equal(parseClaudeResult(JSON.stringify({ type: 'result', subtype: 'success', result: '' })).status, 'failed');
  const failedClaude = JSON.parse(claudeFixture()); failedClaude.is_error = true;
  assert.equal(parseClaudeResult(JSON.stringify(failedClaude)).status, 'failed');
  assert.equal(parseCodexEvents(codexFixture() + '\n' + JSON.stringify({ type: 'turn.failed', error: { message: 'hidden diagnostic' } })).status, 'failed');
  assert.equal(parseCodexEvents(codexFixture() + '\n' + JSON.stringify({ type: 'error', message: 'hidden diagnostic' })).status, 'failed');
  assert.equal(parseCodexEvents('invalid-json\n' + codexFixture()).status, 'failed');
  assert.equal(parseCodexEvents(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'No terminal event' } })).status, 'failed');
  assert.equal(parseCodexEvents(JSON.stringify({ type: 'turn.completed', usage: {} })).status, 'failed');
});

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killSignals: (NodeJS.Signals | number | undefined)[] = [];
  readonly pid = 123456;
  input = '';
  constructor(readonly autoCloseOnKill = true) {
    super();
    this.stdin.on('data', chunk => { this.input += String(chunk); });
  }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    if (this.autoCloseOnKill) setImmediate(() => this.close(null));
    return true;
  }
  close(code: number | null = 0): void {
    this.stdout.end(); this.stderr.end(); this.emit('close', code);
  }
}

async function fixture(t: TestContext, implementation: (file: string, args: string[], options: Parameters<SpawnProcess>[2]) => FakeChild) {
  const root = resolve(fileURLToPath(new URL('../.test-data/', import.meta.url)));
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'cli-adapter-'));
  const paths = { claude_cli: join(directory, 'claude.exe'), codex_cli: join(directory, 'codex.exe') };
  // These are inert files; every process is injected and no executable is launched.
  await writeFile(paths.claude_cli, 'test fixture, not an executable');
  await writeFile(paths.codex_cli, 'test fixture, not an executable');
  t.after(async () => {
    const checked = resolve(directory);
    assert.ok(checked.startsWith(root + sep), 'cleanup stays within the dedicated test-data root');
    await rm(checked, { recursive: true, force: true });
  });
  return createCliRunners({ cwd: join(directory, 'jobs'), executablePaths: paths,
    spawnProcess: implementation as unknown as SpawnProcess });
}

function request(runner_kind: CliRunnerKind, values: Partial<CliRunnerRequest> = {}): CliRunnerRequest {
  return { invocation_id: randomUUID(), run_id: randomUUID(), task_run_id: randomUUID(), dispatch_token: randomUUID(),
    runner_kind, prompt: 'Return a concise answer without tools.', requested_model: null, timeout_seconds: 30,
    soft_budget_usd: '0.25', ...values };
}

test('Claude runs with the verified restricted argv, stdin prompt, isolated cwd, and filtered environment', async t => {
  const calls: { args: string[]; options: Parameters<SpawnProcess>[2]; child: FakeChild }[] = [];
  const runners = await fixture(t, (_file, args, options) => {
    const child = new FakeChild(); calls.push({ args, options, child });
    child.stdin.on('finish', () => setImmediate(() => { child.stdout.write(claudeFixture()); child.close(); }));
    return child;
  });
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-fake-test-key-do-not-forward';
  try {
    const req = request('claude_cli', { requested_model: 'claude-opus-5-5', prompt: 'A prompt with shell characters: $(no-op); & |' });
    const result = await runners.run(req);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.process_closed, true);
    assert.equal(result.invocation_id, req.invocation_id);
    assert.equal(result.dispatch_token, req.dispatch_token);
    assert.equal(result.requested_model, 'claude-opus-5-5');
    assert.equal(calls[0].child.input, req.prompt);
    assert.equal(calls[0].options.shell, false);
    assert.equal(calls[0].options.windowsHide, true);
    assert.equal(calls[0].options.env?.OPENAI_API_KEY, undefined);
    assert.match(String(calls[0].options.cwd), /[\\/]jobs[\\/]job-/);
    assert.deepEqual(calls[0].args, ['-p','--output-format','json','--safe-mode','--restricted','--tools','','--strict-mcp-config',
      '--mcp-config','{"mcpServers":{}}','--permission-mode','dontAsk','--permission-prompts','none','--no-session-persistence',
      '--no-chrome','--disable-slash-commands','--max-turns','1','--max-budget-usd','0.25','--model','claude-opus-5-5']);
    assert.ok(!calls[0].args.includes(req.prompt));
    assert.match(result.evidence_hash, /^[a-f0-9]{64}$/);
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous;
  }
});

test('Codex uses read-only isolated execution, disables tools/plugins, and never guesses the actual model', async t => {
  let args: string[] = [];
  const runners = await fixture(t, (_file, actual) => {
    args = actual; const child = new FakeChild();
    child.stdin.on('finish', () => setImmediate(() => { child.stdout.write(codexFixture()); child.close(); }));
    return child;
  });
  const result = await runners.run(request('codex_cli', { requested_model: 'gpt-6-sol' }));
  assert.equal(result.status, 'succeeded');
  assert.equal(result.requested_model, 'gpt-6-sol');
  assert.equal(result.reported_model, null);
  assert.equal(result.cost_estimate_usd, null);
  assert.deepEqual(args, ['--ask-for-approval','never','exec','--ignore-user-config','--skip-git-repo-check','--ephemeral',
    '--sandbox','read-only','--json','--color','never','--disable','shell_tool','--disable','unified_exec','--disable','plugins',
    '--disable','remote_plugin','-c','agents.enabled=false','-c','web_search="disabled"','-c','mcp_servers={}','--model','gpt-6-sol','-']);
  assert.ok(!args.some(value => /dangerously|bypass|resume/.test(value)));
});

test('unverified Codex MCP test profile passes its private bearer only in the child environment', async t => {
  let args: string[] = []; let childEnv: NodeJS.ProcessEnv | undefined;
  const runners = await fixture(t, (_file, actual, options) => {
    args = actual; childEnv = options.env; const child = new FakeChild();
    child.stdin.on('finish', () => setImmediate(() => { child.stdout.write(codexFixture()); child.close(); }));
    return child;
  });
  const bearer = 'A'.repeat(43);
  const result = await runners.run(request('codex_cli'), undefined, { url: 'http://127.0.0.1:43210/mcp', bearer });
  assert.equal(result.status, 'succeeded');
  assert.equal(childEnv?.WORKSPACE_MCP_BEARER, bearer);
  assert.ok(args.some(arg => arg.includes('mcp_servers={workspace={url="http://127.0.0.1:43210/mcp"')));
  assert.ok(args.every(arg => !arg.includes(bearer)));
  assert.ok(args.includes('shell_tool')); assert.ok(args.includes('plugins'));
  await assert.rejects(() => runners.run(request('codex_cli'), undefined, { url: 'https://example.com/mcp', bearer }), /Invalid local MCP/);
  await assert.rejects(() => runners.run(request('claude_cli'), undefined, { url: 'http://127.0.0.1:43210/mcp', bearer }), /limited to/);
});

test('auth probing makes no inference calls and returns no account email or credential text', async t => {
  const calls: string[][] = [];
  const runners = await fixture(t, (file, args) => {
    calls.push(args); const child = new FakeChild();
    child.stdin.on('finish', () => setImmediate(() => {
      if (args[0] === '--version') child.stdout.write(file.endsWith('claude.exe') ? '2.1.292 (Claude Code)' : 'codex-cli 0.159.3');
      else if (args[0] === 'auth') child.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'private@example.test', access_token: 'never-return-me' }));
      else child.stderr.write('Logged in using ChatGPT; account private@example.test');
      child.close();
    }));
    return child;
  });
  const statuses = await runners.probe();
  assert.equal(statuses.length, 2);
  assert.ok(statuses.every(status => status.detected && status.authenticated));
  assert.deepEqual(statuses.map(status => status.version), ['2.1.292', '0.159.3']);
  assert.ok(calls.every(args => args[0] === '--version' || args.join(' ') === 'auth status' || args.join(' ') === 'login status'));
  assert.ok(!JSON.stringify(statuses).includes('private@example.test'));
  assert.ok(!JSON.stringify(statuses).includes('never-return-me'));
});

test('a zero-exit CLI failure is still a failure and output credentials are sanitized', async t => {
  const secret = 'sk-ant-fake-secret-long-enough';
  let response = claudeFixture(`Email private@example.test. Bearer hidden-token. ${secret}`);
  const runners = await fixture(t, (_file, _args) => {
    const child = new FakeChild();
    child.stdin.on('finish', () => setImmediate(() => { child.stdout.write(response); child.close(0); })); return child;
  });
  const success = await runners.run(request('claude_cli'));
  assert.equal(success.status, 'succeeded');
  assert.ok(!JSON.stringify(success).includes('private@example.test'));
  assert.ok(!JSON.stringify(success).includes('hidden-token'));
  assert.ok(!JSON.stringify(success).includes(secret));
  response = JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true,
    result: 'Do not expose diagnostics: private@example.test sk-ant-another-fake-secret' });
  const failure = await runners.run(request('claude_cli'));
  assert.equal(failure.status, 'failed');
  assert.equal(failure.exit_code, 0);
  assert.equal(failure.output, null);
  assert.equal(failure.cost_estimate_usd, null);
  assert.ok(!JSON.stringify(failure).includes('private@example.test'));
  const poisoned = JSON.parse(claudeFixture());
  poisoned.modelUsage = { [secret]: {} };
  assert.equal(parseClaudeResult(JSON.stringify(poisoned)).reported_model, null,
    'a credential-shaped identifier is not persisted as model metadata');
});

test('abort kills only the owned child, waits for its actual close, and retains unknown usage', async t => {
  let resolveSpawn!: (child: FakeChild) => void;
  const spawned = new Promise<FakeChild>(resolveChild => { resolveSpawn = resolveChild; });
  const runners = await fixture(t, () => { const child = new FakeChild(false); resolveSpawn(child); return child; });
  const controller = new AbortController();
  let settled = false;
  const running = runners.run(request('codex_cli'), controller.signal).then(value => { settled = true; return value; });
  const child = await spawned;
  controller.abort();
  await Promise.resolve();
  assert.equal(settled, false, 'cancellation request is not proof that the process ended');
  assert.deepEqual(child.killSignals, ['SIGTERM']);
  child.close(null);
  const result = await running;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.process_closed, true, 'the returned cancellation carries observed child-close evidence');
  assert.equal(result.input_tokens, null);
  assert.equal(result.output_tokens, null);
  assert.equal(result.cost_estimate_usd, null);
  assert.equal(result.cost_basis, 'unavailable');
});

test('timeout and stdout overflow return uncertainty instead of invented zero cost', async t => {
  let resolveSpawn!: (child: FakeChild) => void;
  const spawned = new Promise<FakeChild>(resolveChild => { resolveSpawn = resolveChild; });
  const runners = await fixture(t, () => { const child = new FakeChild(false); resolveSpawn(child); return child; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = runners.run(request('claude_cli'));
  const child = await spawned;
  t.mock.timers.tick(30_001);
  assert.deepEqual(child.killSignals, ['SIGTERM']);
  child.close(null);
  const timeout = await running;
  assert.equal(timeout.status, 'unknown');
  assert.equal(timeout.process_closed, true, 'a closed child can have unknown remote outcome and billing');
  assert.equal(timeout.cost_estimate_usd, null);
  t.mock.timers.reset();

  const oversized = await fixture(t, () => {
    const outputChild = new FakeChild();
    outputChild.stdin.on('finish', () => setImmediate(() => outputChild.stdout.write(Buffer.alloc(2 * 1024 * 1024 + 1, 'x'))));
    return outputChild;
  });
  const overflow = await oversized.run(request('claude_cli'));
  assert.equal(overflow.status, 'unknown');
  assert.equal(overflow.process_closed, true);
  assert.equal(overflow.cost_estimate_usd, null);
  assert.equal(overflow.output, null);
  assert.match(overflow.error ?? '', /output limit/);
});

test('invalid model flags, numeric money, and unbounded timeouts are rejected before spawning', async t => {
  let count = 0;
  const runners = await fixture(t, () => { count++; return new FakeChild(); });
  await assert.rejects(runners.run(request('claude_cli', { requested_model: '--dangerous-flag' })), /model/);
  await assert.rejects(runners.run(request('claude_cli', { requested_model: 'sk-ant-fake-secret-long-enough' })), /model/);
  await assert.rejects(runners.run(request('claude_cli', { soft_budget_usd: 0.25 as unknown as string })), /exact decimal/);
  await assert.rejects(runners.run(request('codex_cli', { timeout_seconds: 0 })), /timeout/);
  assert.equal(count, 0);
});

test('a missing allowlisted executable establishes no spawned process without inventing usage', async () => {
  const missing = resolve(fileURLToPath(new URL('../.test-data/', import.meta.url)), 'missing-' + randomUUID(), 'claude.exe');
  const runners = createCliRunners({ executablePaths: { claude_cli: missing },
    spawnProcess: (() => { throw new Error('A missing executable must not spawn'); }) as SpawnProcess });
  const result = await runners.run(request('claude_cli'));
  assert.equal(result.status, 'failed');
  assert.equal(result.process_closed, true);
  assert.equal(result.input_tokens, null);
  assert.equal(result.cost_estimate_usd, null);
});
