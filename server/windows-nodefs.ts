import { NodeFS } from '@electric-sql/pglite/nodefs';

type PGliteInstance = Parameters<NodeFS['init']>[0];
type EmscriptenOptions = Parameters<NodeFS['init']>[1];
type StatWithMode = { mode: number; [key: string]: unknown };
interface NodeFsRuntime {
  getMode(path: string): number;
  doGetAttr(operation: () => unknown, node: unknown): StatWithMode;
}

const patchedRuntimes = new WeakSet<object>();
const FILE_TYPE_MASK = 0o170000;
const DIRECTORY = 0o040000;
const OWNER_WRITE = 0o200;

function directoryMode(mode: number): number {
  // Windows directory ReadOnly is a shell/customization attribute. It does not
  // deny file creation as a POSIX directory's missing write bit would. The real
  // fs open/write/mkdir operations continue to enforce the operating-system ACL.
  return (mode & FILE_TYPE_MASK) === DIRECTORY ? mode | OWNER_WRITE : mode;
}

/** Patch one WASM module's NODEFS view, never node:fs or on-disk attributes. */
export function installWindowsDirectoryModeCompatibility(runtime: unknown, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') return;
  if (!runtime || typeof runtime !== 'object') throw new Error('PGlite NODEFS is unavailable.');
  if (patchedRuntimes.has(runtime)) return;
  const nodefs = runtime as NodeFsRuntime;
  if (typeof nodefs.getMode !== 'function' || typeof nodefs.doGetAttr !== 'function') {
    throw new Error('PGlite NODEFS does not expose the expected Windows compatibility hooks.');
  }
  const getMode = nodefs.getMode;
  const doGetAttr = nodefs.doGetAttr;
  nodefs.getMode = function (path: string): number {
    return directoryMode(getMode.call(this, path));
  };
  nodefs.doGetAttr = function (operation: () => unknown, node: unknown): StatWithMode {
    const stat = doGetAttr.call(this, operation, node);
    return (stat.mode & FILE_TYPE_MASK) === DIRECTORY ? { ...stat, mode: directoryMode(stat.mode) } : stat;
  };
  patchedRuntimes.add(runtime);
}

/** NODEFS persistence with Windows directory-attribute compatibility. */
export class WindowsNodeFS extends NodeFS {
  override async init(pg: PGliteInstance, options: EmscriptenOptions) {
    return super.init(pg, {
      ...options,
      // NodeFS.init appends its own mount hook after these hooks. Normalize the
      // directory view before the root node's mode is cached by that mount.
      preRun: [
        ...(options.preRun ?? []),
        mod => installWindowsDirectoryModeCompatibility(mod.NODEFS),
      ],
    });
  }
}
