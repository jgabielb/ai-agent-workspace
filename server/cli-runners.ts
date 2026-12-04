import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, delimiter, isAbsolute, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import Decimal from 'decimal.js';
import { safeWebUrl } from './web-evidence.js';
import type { CliResultRecord, CliRunnerKind, CliRunnerRequest, CliRunnerStatus } from '../src/shared.js';

const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_RESULT_CHARS = 128 * 1024;
const MODEL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,120}$/;
const VERSION = /\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/;
const RUNNERS: CliRunnerKind[] = ['claude_cli', 'codex_cli'];
const NAMES: Record<CliRunnerKind, string> = { claude_cli: 'Claude Code', codex_cli: 'Codex CLI' };
const FILENAMES: Record<CliRunnerKind, string> = { claude_cli: 'claude.exe', codex_cli: 'codex.exe' };

type SpawnOptions = SpawnOptionsWithoutStdio & { stdio: ['pipe', 'pipe', 'pipe'] };
export type SpawnProcess = (executable: string, args: string[], options: SpawnOptions) => ChildProcessWithoutNullStreams;
export interface CliRunnerOptions {
  cwd?: string;
  executablePaths?: Partial<Record<CliRunnerKind, string>>;
  spawnProcess?: SpawnProcess;
}
export interface UnverifiedMcpTestEndpoint { url: string; bearer: string; }
/** Test-only profile; never put the bearer into command arguments or persisted configuration. */
export function codexMcpTestProfile(endpoint: UnverifiedMcpTestEndpoint) {
  let url: URL;
  try { url = new URL(endpoint.url); } catch { throw new Error('Invalid local MCP endpoint.'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/mcp' || url.search || url.hash || url.username || url.password || !/^[A-Za-z0-9_-]{43}$/.test(endpoint.bearer)) throw new Error('Invalid local MCP endpoint.');
  return { config: `mcp_servers={workspace={url="${url.href}",bearer_token_env_var="WORKSPACE_MCP_BEARER"}}`, bearer: endpoint.bearer };
}
export interface ParsedCliResult {
  status: 'succeeded' | 'failed';
  output: string | null;
  reported_model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  cost_estimate_usd: string | null;
  cost_basis: 'cli_reported_estimate' | 'unavailable';
  session_id: string | null;
  error: string | null;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function modelName(value: unknown): string | null {
  return typeof value === 'string' && MODEL_TOKEN.test(value) && sanitizeCliText(value) === value ? value : null;
}
function sessionId(value: unknown): string | null {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value) ? value : null;
}
function estimate(value: unknown): string | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  try {
    const amount = new Decimal(String(value));
    return amount.isFinite() && !amount.isNegative() ? amount.toFixed() : null;
  } catch { return null; }
}

/** Do not persist CLI diagnostics or trace events. Sanitize the selected result text too. */
export function sanitizeCliText(value: string, max = MAX_RESULT_CHARS): string {
  const clean = value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted-email]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{15,})\b/g, '[redacted-secret]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-token]')
    .replace(/((?:["']?)(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|oauth[_-]?token|session[_-]?token|token|api[_-]?key|authorization|client[_-]?secret|password)(?:["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi, '$1"[redacted]"');
  return clean.length <= max ? clean : clean.slice(0, max) + '\n[output truncated]';
}

function parsedBase(): ParsedCliResult {
  return { status: 'failed', output: null, reported_model: null, input_tokens: null, output_tokens: null,
    cached_input_tokens: null, cache_write_tokens: null, reasoning_tokens: null, cost_estimate_usd: null,
    cost_basis: 'unavailable', session_id: null, error: null };
}

export function parseClaudeResult(raw: string): ParsedCliResult {
  const result = parsedBase();
  let response: Record<string, unknown> | null;
  try { response = object(JSON.parse(raw.replace(/^\uFEFF/, '').trim())); }
  catch { result.error = 'Claude CLI returned malformed result JSON.'; return result; }
  if (!response) { result.error = 'Claude CLI returned an invalid result object.'; return result; }
  const usage = object(response.usage);
  const baseInput = count(usage?.input_tokens);
  result.cached_input_tokens = count(usage?.cache_read_input_tokens);
  result.cache_write_tokens = count(usage?.cache_creation_input_tokens);
  result.output_tokens = count(usage?.output_tokens);
  result.reasoning_tokens = count(object(usage?.output_tokens_details)?.thinking_tokens
    ?? usage?.reasoning_output_tokens ?? usage?.reasoning_tokens);
  if (baseInput !== null && result.cached_input_tokens !== null && result.cache_write_tokens !== null) {
    const total = baseInput + result.cached_input_tokens + result.cache_write_tokens;
    result.input_tokens = Number.isSafeInteger(total) ? total : null;
  }
  result.cost_estimate_usd = estimate(response.total_cost_usd);
  if (result.cost_estimate_usd !== null) result.cost_basis = 'cli_reported_estimate';
  const perModel = object(response.modelUsage);
  const reportedModels = perModel ? Object.keys(perModel) : [];
  result.reported_model = reportedModels.length === 1 ? modelName(reportedModels[0])
    : reportedModels.length === 0 ? modelName(response.model) : null;
  result.session_id = sessionId(response.session_id);
  if (response.type !== 'result' || response.is_error === true || (response.subtype !== undefined && response.subtype !== 'success')) {
    result.error = response.subtype === 'error_max_budget_usd' ? 'Claude stopped after reaching its configured soft USD estimate threshold.'
      : response.subtype === 'error_max_turns' ? 'Claude stopped after reaching the configured turn limit.'
        : 'Claude CLI reported an unsuccessful result.';
    return result;
  }
  if (typeof response.result !== 'string' || !response.result.trim()) {
    result.error = 'Claude CLI completed without a usable text result.';
    return result;
  }
  result.status = 'succeeded'; result.output = sanitizeCliText(response.result);
  return result;
}

export function parseClaudeWebEvents(raw: string): ParsedCliResult & { web_research_requested: true; web_evidence_status: 'observed' | 'missing'; web_activity: import('../src/shared.js').CliWebActivity[]; sources: import('../src/shared.js').CliWebSource[]; reported_models: string[] } {
  const calls = new Map<string, import('../src/shared.js').CliWebActivity>();
  let final: Record<string, unknown> | null = null, primary: string | null = null, invalid = false;
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    let event: Record<string, unknown> | null;
    try { event = object(JSON.parse(line)); } catch { invalid = true; continue; }
    if (!event) { invalid = true; continue; }
    if (event.type === 'system' && event.subtype === 'init') {
      primary = modelName(event.model);
      if (!Array.isArray(event.tools) || event.tools.some(t => t !== 'WebSearch' && t !== 'WebFetch')) invalid = true;
    }
    if (event.type === 'result') final = event;
    const message = object(event.message);
    if (!Array.isArray(message?.content)) continue;
    for (const entry of message.content) {
      const part = object(entry); if (!part) continue;
      if (event.type === 'assistant' && part.type === 'tool_use' && typeof part.id === 'string') {
        const input = object(part.input); const tool = part.name === 'WebSearch' ? 'web_search' : part.name === 'WebFetch' ? 'web_fetch' : null;
        if (!tool) { invalid = true; continue; }
        calls.set(part.id, { id: part.id, tool, status: 'unknown', query: typeof input?.query === 'string' ? sanitizeCliText(input.query, 500) : null,
          url: safeWebUrl(input?.url), source_urls: [], error: null });
      }
      if (event.type === 'user' && part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
        const call = calls.get(part.tool_use_id); if (!call) continue;
        call.status = part.is_error === true ? 'failed' : 'succeeded';
        const content = typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '');
        const urls = content.match(/https?:\/\/[^\s<>"')\]]+/g) ?? [];
        call.source_urls = [...new Set(urls.map(safeWebUrl).filter((u): u is string => u !== null))].slice(0, 64);
        if (call.status === 'succeeded' && call.url && !call.source_urls.includes(call.url)) call.source_urls.unshift(call.url);
        if (call.status === 'failed') call.error = 'The web tool reported an error.';
      }
    }
  }
  const parsed = final ? parseClaudeResult(JSON.stringify(final)) : parsedBase();
  if (invalid || !final) { parsed.status = 'failed'; parsed.error = 'Claude returned incomplete or unsupported web-tool evidence.'; }
  if (primary) parsed.reported_model = primary;
  const models = Object.keys(object(final?.modelUsage) ?? {}).map(modelName).filter((x): x is string => x !== null);
  const activity = [...calls.values()].slice(0, 128);
  const sources = [...new Set(activity.filter(x => x.status === 'succeeded').flatMap(x => x.source_urls))].slice(0, 64)
    .map(url => ({ url, title: null, provenance: 'tool_result' as const }));
  return { ...parsed, web_research_requested: true, web_evidence_status: sources.length ? 'observed' : 'missing', web_activity: activity, sources, reported_models: models };
}

export function parseCodexEvents(raw: string): ParsedCliResult {
  const result = parsedBase();
  const messages = new Map<string, string>();
  const models = new Set<string>();
  let completed = 0, malformed = false, reportedFailure = false;
  for (const line of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event: Record<string, unknown> | null;
    try { event = object(JSON.parse(line)); } catch { malformed = true; continue; }
    if (!event || typeof event.type !== 'string') { malformed = true; continue; }
    const model = modelName(event.model); if (model) models.add(model);
    if (event.type === 'error' || event.type === 'turn.failed') reportedFailure = true;
    if (event.type === 'thread.started') result.session_id = sessionId(event.thread_id);
    if (event.type === 'item.completed') {
      const item = object(event.item);
      if (item?.type === 'agent_message' && typeof item.text === 'string') {
        messages.set(typeof item.id === 'string' ? item.id : 'message-' + messages.size, item.text);
      }
      const itemModel = modelName(item?.model); if (itemModel) models.add(itemModel);
    }
    if (event.type === 'turn.completed') {
      completed++;
      const usage = object(event.usage);
      // Codex's input total already contains cached input; never add that subset.
      result.input_tokens = count(usage?.input_tokens);
      result.output_tokens = count(usage?.output_tokens);
      result.cached_input_tokens = count(usage?.cached_input_tokens);
      result.cache_write_tokens = count(usage?.cache_write_input_tokens ?? usage?.cache_write_tokens);
      result.reasoning_tokens = count(usage?.reasoning_output_tokens ?? usage?.reasoning_tokens);
    }
  }
  result.reported_model = models.size === 1 ? [...models][0] : null;
  const output = [...messages.values()].join('\n\n').trim();
  if (malformed) result.error = 'Codex CLI returned malformed event data.';
  else if (reportedFailure) result.error = 'Codex CLI reported a failed turn.';
  else if (completed !== 1) result.error = 'Codex CLI did not provide one unambiguous completed turn.';
  else if (!output) result.error = 'Codex CLI completed without a usable agent message.';
  else if (result.input_tokens !== null && result.cached_input_tokens !== null && result.cached_input_tokens > result.input_tokens) {
    result.error = 'Codex CLI reported inconsistent token counters.';
  } else { result.status = 'succeeded'; result.output = sanitizeCliText(output); }
  // Subscription/API invoicing cannot be inferred from token counters or an alias.
  return result;
}

function safeEnvironment(): NodeJS.ProcessEnv {
  const allowed = new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','HOME','USERPROFILE',
    'APPDATA','LOCALAPPDATA','HOMEDRIVE','HOMEPATH','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMDATA',
    'LANG','LC_ALL','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR']);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (allowed.has(key.toUpperCase()) && value !== undefined) env[key] = value;
  env.NO_COLOR = '1'; env.TERM = 'dumb';
  // In particular, do not pass provider API keys, NODE_OPTIONS, or plugin/config overrides.
  return env;
}

async function resolveExecutable(kind: CliRunnerKind, configured?: string): Promise<string | null> {
  const filename = FILENAMES[kind];
  const local = process.env.LOCALAPPDATA;
  const known = local ? kind === 'claude_cli'
    ? join(local, 'Microsoft', 'WinGet', 'Packages', 'Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe', filename)
    : join(local, 'Programs', 'OpenAI', 'Codex', 'bin', filename) : null;
  const candidates = configured ? [configured] : [known, ...(process.env.PATH ?? '').split(delimiter)
    .filter(path => path.trim()).map(path => join(path.replace(/^"|"$/g, ''), filename))];
  for (const candidate of candidates) {
    if (!candidate || !isAbsolute(candidate) || basename(candidate).toLowerCase() !== filename) continue;
    try {
      await access(candidate, constants.R_OK);
      if ((await stat(candidate)).isFile()) return await realpath(candidate);
    } catch { /* A missing candidate is not diagnostic content for the GUI. */ }
  }
  return null;
}

interface CapturedProcess {
  stdout: string; stderr: string; exitCode: number | null; evidenceHash: string;
  stopReason: 'abort' | 'timeout' | 'output_limit' | 'spawn_error' | null;
}

export function createCliRunners(options: CliRunnerOptions = {}) {
  const spawnProcess = options.spawnProcess ?? ((file, args, spawnOptions) => spawn(file, args, spawnOptions));
  const jobRoot = resolve(options.cwd ?? join(process.cwd(), '.data', 'cli-jobs'));

  async function isolatedDirectory(): Promise<{ root: string; directory: string }> {
    await mkdir(jobRoot, { recursive: true, mode: 0o700 });
    const root = await realpath(jobRoot);
    return { root, directory: await mkdtemp(join(root, 'job-')) };
  }

  async function execute(file: string, args: string[], prompt: string, timeoutMs: number, signal?: AbortSignal, testMcpBearer?: string): Promise<CapturedProcess> {
    const location = await isolatedDirectory();
    try {
      return await new Promise<CapturedProcess>((resolveResult) => {
        const stdoutHash = createHash('sha256'), stderrHash = createHash('sha256');
        const stdout: Buffer[] = [], stderr: Buffer[] = [];
        let stdoutBytes = 0, stderrBytes = 0, reason: CapturedProcess['stopReason'] = null;
        let child: ChildProcessWithoutNullStreams;
        let closed = false, timeout: ReturnType<typeof setTimeout> | undefined, escalation: ReturnType<typeof setTimeout> | undefined;
        const stop = (why: NonNullable<CapturedProcess['stopReason']>) => {
          if (closed || reason) return;
          reason = why;
          try { child.kill('SIGTERM'); } catch { /* Preserve uncertainty; never kill unrelated processes. */ }
          escalation = setTimeout(() => { if (!closed) { try { child.kill('SIGKILL'); } catch { /* Wait for actual close. */ } } }, 2_000);
          escalation.unref();
        };
        const abort = () => stop('abort');
        const finish = (code: number | null) => {
          if (closed) return;
          closed = true;
          if (timeout) clearTimeout(timeout); if (escalation) clearTimeout(escalation);
          signal?.removeEventListener('abort', abort);
          const evidenceHash = createHash('sha256').update('stdout:').update(stdoutHash.digest())
            .update('stderr:').update(stderrHash.digest()).digest('hex');
          resolveResult({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
            exitCode: code, evidenceHash, stopReason: reason });
        };
        try {
          child = spawnProcess(file, args, { cwd: location.directory, shell: false, windowsHide: true,
            stdio: ['pipe','pipe','pipe'], env: { ...safeEnvironment(), ...(testMcpBearer ? { WORKSPACE_MCP_BEARER: testMcpBearer } : {}) } });
        } catch { reason = 'spawn_error'; finish(null); return; }
        child.stdout.on('data', (value: Buffer | string) => {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          stdoutHash.update(chunk);
          const remaining = MAX_STDOUT_BYTES - stdoutBytes;
          if (remaining > 0) stdout.push(chunk.subarray(0, remaining));
          stdoutBytes += chunk.length;
          if (stdoutBytes > MAX_STDOUT_BYTES) stop('output_limit');
        });
        child.stderr.on('data', (value: Buffer | string) => {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          stderrHash.update(chunk);
          const remaining = MAX_STDERR_BYTES - stderrBytes;
          if (remaining > 0) stderr.push(chunk.subarray(0, remaining));
          stderrBytes += chunk.length;
          if (stderrBytes > MAX_STDERR_BYTES) stop('output_limit');
        });
        child.on('error', () => { reason ??= 'spawn_error'; });
        child.once('close', (code: number | null) => finish(code));
        child.stdin.on('error', () => { /* EPIPE is followed by child close; diagnostics remain private. */ });
        timeout = setTimeout(() => stop('timeout'), timeoutMs); timeout.unref();
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) stop('abort');
        if (!reason) child.stdin.end(prompt); else child.stdin.end();
      });
    } finally {
      const checked = resolve(location.directory);
      if (checked.startsWith(location.root + sep)) await rm(checked, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function probeOne(kind: CliRunnerKind): Promise<CliRunnerStatus> {
    const checked_at = new Date().toISOString();
    const file = await resolveExecutable(kind, options.executablePaths?.[kind]);
    if (!file) return { runner_kind: kind, name: NAMES[kind], detected: false, authenticated: null, version: null,
      message: 'CLI executable was not found in the supported installation locations.', checked_at };
    try {
      const version = await execute(file, ['--version'], '', 8_000);
      const versionText = version.stdout + '\n' + version.stderr;
      const parsedVersion = versionText.match(VERSION)?.[0] ?? null;
      const auth = await execute(file, kind === 'claude_cli' ? ['auth', 'status'] : ['login', 'status'], '', 8_000);
      let authenticated: boolean | null = null, auth_method: string | null = null;
      if (!auth.stopReason) {
        if (kind === 'claude_cli') {
          try {
            const info = object(JSON.parse(auth.stdout.trim()));
            authenticated = typeof info?.loggedIn === 'boolean' ? info.loggedIn : null;
            if (authenticated) auth_method = info?.authMethod === 'claude.ai' ? 'claude.ai' : 'existing CLI login';
          } catch { /* The raw diagnostic can include account identity; never return it. */ }
        } else {
          const text = auth.stdout + '\n' + auth.stderr;
          if (/logged in using chatgpt/i.test(text)) { authenticated = true; auth_method = 'ChatGPT'; }
          else if (/logged in using (?:an? )?api key/i.test(text)) { authenticated = true; auth_method = 'API key'; }
          else if (/not logged in|not authenticated|please (?:log|sign) in/i.test(text)) authenticated = false;
        }
      }
      if (auth.exitCode !== 0 && authenticated === true) authenticated = null;
      return { runner_kind: kind, name: NAMES[kind], detected: true, authenticated, version: parsedVersion,
        web_research_supported: kind === 'claude_cli' && parsedVersion === '2.1.292',
        web_research_message: kind === 'claude_cli' && parsedVersion === '2.1.292' ? 'Restricted web research is supported.' : 'Web research is not verified for this CLI version; use the supported Claude CLI.',
        auth_method, checked_at, message: authenticated === true ? 'CLI detected with an existing login.'
          : authenticated === false ? 'CLI detected; sign in through its normal terminal login.'
            : 'CLI detected; authentication status could not be verified.' };
    } catch {
      return { runner_kind: kind, name: NAMES[kind], detected: true, authenticated: null, version: null,
        message: 'CLI detected; a bounded status check could not complete.', checked_at };
    }
  }

  async function run(request: CliRunnerRequest, signal?: AbortSignal, unverifiedTestEndpoint?: UnverifiedMcpTestEndpoint): Promise<CliResultRecord> {
    if (!RUNNERS.includes(request.runner_kind)) throw new Error('Unsupported CLI runner.');
    if (typeof request.prompt !== 'string' || !request.prompt.trim() || Buffer.byteLength(request.prompt) > 128 * 1024) throw new Error('CLI prompt is missing or exceeds the supported size.');
    if (request.requested_model !== null && modelName(request.requested_model) === null) throw new Error('CLI model must be a supported model identifier.');
    if (!Number.isInteger(request.timeout_seconds) || request.timeout_seconds < 30 || request.timeout_seconds > 300) throw new Error('CLI timeout must be between 30 and 300 seconds.');
    if (typeof request.soft_budget_usd !== 'string' || !/^(0|[1-9][0-9]*)(\.[0-9]{1,18})?$/.test(request.soft_budget_usd)
      || new Decimal(request.soft_budget_usd).lt('0.01') || new Decimal(request.soft_budget_usd).gt('5')) throw new Error('CLI soft budget must be an exact decimal between 0.01 and 5.00.');
    const started = performance.now();
    const base: CliResultRecord = { id: randomUUID(), invocation_id: request.invocation_id, run_id: request.run_id,
      task_run_id: request.task_run_id, runner_kind: request.runner_kind, dispatch_token: request.dispatch_token,
      status: 'failed', output: null, requested_model: request.requested_model, reported_model: null, input_tokens: null,
      output_tokens: null, cached_input_tokens: null, cache_write_tokens: null, reasoning_tokens: null,
      cost_estimate_usd: null, cost_basis: 'unavailable', session_id: null, recorded_at: new Date().toISOString(),
      duration_ms: 0, error: null, exit_code: null, evidence_hash: createHash('sha256').update('').digest('hex'), process_closed: false };
    const file = await resolveExecutable(request.runner_kind, options.executablePaths?.[request.runner_kind]);
    if (!file) { base.error = 'CLI executable is unavailable; no CLI was started.'; base.process_closed = true; return base; }
    if (signal?.aborted) { base.status = 'cancelled'; base.error = 'CLI request was cancelled before process creation.'; base.process_closed = true; return base; }
    if (request.web_research && request.runner_kind !== 'claude_cli') throw new Error('Web research is not supported by this runner.');
    const web = request.web_research === true;
    if (unverifiedTestEndpoint && (request.runner_kind !== 'codex_cli' || web)) throw new Error('This MCP test profile is limited to text-only Codex CLI tests.');
    const mcpTest = unverifiedTestEndpoint ? codexMcpTestProfile(unverifiedTestEndpoint) : undefined;
    if (web && (!Number.isInteger(request.max_turns) || request.max_turns! < 2 || request.max_turns! > 12)) throw new Error('Web research turns must be between 2 and 12.');
    const args = request.runner_kind === 'claude_cli' ? [
      '-p','--output-format',web ? 'stream-json' : 'json', ...(web ? ['--verbose'] : []),'--safe-mode','--restricted','--tools',web ? 'WebSearch,WebFetch' : '',
      ...(web ? ['--allowedTools','WebSearch,WebFetch'] : []),'--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
      '--permission-mode','dontAsk','--permission-prompts','none','--no-session-persistence','--no-chrome','--disable-slash-commands',
      '--max-turns',web ? String(request.max_turns) : '1','--max-budget-usd',new Decimal(request.soft_budget_usd).toFixed(),
    ] : [
      '--ask-for-approval','never','exec','--ignore-user-config','--skip-git-repo-check','--ephemeral','--sandbox','read-only',
      '--json','--color','never','--disable','shell_tool','--disable','unified_exec','--disable','plugins','--disable','remote_plugin',
      '-c','agents.enabled=false','-c','web_search="disabled"','-c',mcpTest?.config ?? 'mcp_servers={}',
    ];
    if (request.requested_model) args.push('--model', request.requested_model);
    if (request.runner_kind === 'codex_cli') args.push('-');
    try {
      const captured = await execute(file, args, request.prompt, request.timeout_seconds * 1_000, signal, mcpTest?.bearer);
      const parsed = request.runner_kind === 'claude_cli' ? web ? parseClaudeWebEvents(captured.stdout) : parseClaudeResult(captured.stdout) : parseCodexEvents(captured.stdout);
      Object.assign(base, parsed);
      base.exit_code = captured.exitCode; base.evidence_hash = captured.evidenceHash; base.process_closed = true;
      if (captured.stopReason) {
        base.status = captured.stopReason === 'abort' ? 'cancelled' : captured.stopReason === 'spawn_error' ? 'failed' : 'unknown';
        base.output = null;
        base.error = captured.stopReason === 'abort' ? 'CLI process was cancelled; usage may be incomplete.'
          : captured.stopReason === 'timeout' ? 'CLI process exceeded its timeout; completion and usage may be incomplete.'
            : captured.stopReason === 'output_limit' ? 'CLI process exceeded its output limit; completion and usage may be incomplete.'
              : 'CLI process could not be started or completed normally.';
      } else if (captured.exitCode !== 0) {
        base.status = 'failed'; base.output = null; base.error = parsed.error ?? 'CLI process exited unsuccessfully; diagnostic details were withheld.';
      }
    } catch {
      base.status = 'failed'; base.error = 'CLI process setup failed; diagnostic details were withheld.';
    }
    base.duration_ms = Math.max(0, Math.round(performance.now() - started));
    base.recorded_at = new Date().toISOString();
    return base;
  }
  return { probe: async () => Promise.all(RUNNERS.map(probeOne)), run };
}
