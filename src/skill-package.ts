export interface SkillPackageFile { name: string; size: number; webkitRelativePath: string; arrayBuffer(): Promise<ArrayBuffer>; }

/** Import a selected directory as bounded text; paths are relative to its SKILL.md. */
export async function readSkillPackage(files: SkillPackageFile[]) {
  if (!files.length || files.length > 21 || files.reduce((total, file) => total + file.size, 0) > 100000) throw new Error('Choose a skill folder with at most 21 files totaling 100 KB.');
  const normalized = files.map(file => ({ file, path: file.webkitRelativePath.replaceAll('\\', '/') }));
  const roots = normalized.filter(item => /^[^/]+\/SKILL\.md$/i.test(item.path));
  if (roots.length !== 1) throw new Error('The selected folder must contain exactly one top-level SKILL.md.');
  const root = roots[0].path.split('/')[0];
  const seen = new Set<string>();
  const text = async (file: SkillPackageFile) => {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
    catch { throw new Error('Skill packages must contain UTF-8 text files.'); }
  };
  const supporting: { path: string; content: string }[] = [];
  for (const item of normalized) {
    if (!item.path.startsWith(root + '/')) throw new Error('All files must belong to the selected skill folder.');
    const relative = item.path.slice(root.length + 1);
    if (!relative || relative.length > 240 || !/^[a-zA-Z0-9_. /-]+$/.test(relative) || relative.split('/').some(part => !part || part === '.' || part === '..') || seen.has(relative.toLowerCase())) throw new Error('Skill file paths must be unique, safe relative paths.');
    seen.add(relative.toLowerCase());
    if (item === roots[0]) continue;
    if (!/\.(md|txt|json|ya?ml|csv|xml|js|py)$/i.test(relative)) throw new Error('Unsupported non-text skill file: ' + relative);
    supporting.push({ path: relative, content: await text(item.file) });
  }
  return { folder: root, instructions: await text(roots[0].file), files: supporting.sort((a, b) => a.path.localeCompare(b.path)) };
}
