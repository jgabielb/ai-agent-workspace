import assert from 'node:assert/strict';
import test from 'node:test';
import { installWindowsDirectoryModeCompatibility } from '../server/windows-nodefs.js';

test('Windows ReadOnly directories remain writable in the WASM view without changing file modes', () => {
  const modes: Record<string, number> = { directory: 0o040555, file: 0o100444, link: 0o120777 };
  const runtime = {
    getMode(path: string) { return modes[path]; },
    doGetAttr(operation: () => unknown, _node: unknown) { return operation() as { mode: number; size: number }; },
  };
  installWindowsDirectoryModeCompatibility(runtime, 'win32');
  assert.equal(runtime.getMode('directory'), 0o040755);
  assert.equal(runtime.getMode('file'), 0o100444);
  assert.equal(runtime.getMode('link'), 0o120777);
  assert.deepEqual(runtime.doGetAttr(() => ({ mode: 0o040555, size: 4096 }), {}), { mode: 0o040755, size: 4096 });
  const fileStat = { mode: 0o100444, size: 14 };
  assert.equal(runtime.doGetAttr(() => fileStat, {}), fileStat);
  assert.equal(modes.directory, 0o040555, 'source metadata must remain unchanged');
});

test('compatibility preserves underlying filesystem errors and does not replace write operations', () => {
  const denied = Object.assign(new Error('Access denied by the operating system'), { code: 'EACCES' });
  const write = () => { throw denied; };
  const runtime = {
    getMode(_path: string): number { throw denied; },
    doGetAttr(_operation: () => unknown, _node: unknown): { mode: number } { throw denied; },
    stream_ops: { open: write, write },
  };
  installWindowsDirectoryModeCompatibility(runtime, 'win32');
  assert.throws(() => runtime.getMode('denied'), error => error === denied);
  assert.throws(() => runtime.doGetAttr(() => undefined, {}), error => error === denied);
  assert.equal(runtime.stream_ops.open, write);
  assert.equal(runtime.stream_ops.write, write);
  assert.throws(() => runtime.stream_ops.write(), error => error === denied);
});

test('non-Windows modules are unchanged and repeated installation is idempotent', () => {
  const runtime = { getMode: (_path: string) => 0o040555, doGetAttr: (_read: () => unknown, _node: unknown) => ({ mode: 0o040555 }) };
  const original = runtime.getMode;
  installWindowsDirectoryModeCompatibility(runtime, 'linux');
  assert.equal(runtime.getMode, original);
  installWindowsDirectoryModeCompatibility(runtime, 'win32');
  const patched = runtime.getMode;
  installWindowsDirectoryModeCompatibility(runtime, 'win32');
  assert.equal(runtime.getMode, patched);
  assert.equal(runtime.getMode('directory'), 0o040755);
});
