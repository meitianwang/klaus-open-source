import assert from 'node:assert/strict';
import { linkSync, lstatSync, mkdirSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

// Prefer a real leaf symlink. An unprivileged Windows process can instead
// traverse an NTFS junction to a real file outside the authorized directory.
function linkLeaf(target: string, alias: string): boolean {
  try {
    symlinkSync(target, alias, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    return false;
  }
  assert(lstatSync(alias).isSymbolicLink());
  return true;
}

export function fileAlias(target: string, alias: string): string {
  // A junction back to an ancestor makes recursive cleanup follow a cycle.
  const fromTarget = relative(dirname(target), alias);
  assert(isAbsolute(fromTarget) || fromTarget === '..' || fromTarget.startsWith('..' + sep),
    'The alias must be outside the target directory');
  let path = alias;
  if (!linkLeaf(target, alias)) {
    const directory = alias + '-parent';
    symlinkSync(dirname(target), directory, 'junction');
    path = join(directory, basename(target));
  }
  assert.equal(realpathSync(path), realpathSync(target));
  return path;
}

// Keep the authorized pathname identical. On Windows replace its parent
// with a junction to a separate directory containing the private file.
export function retargetFile(path: string, target: string, outside: string): void {
  unlinkSync(path);
  if (linkLeaf(target, path)) {
    assert.equal(realpathSync(path), realpathSync(target));
  } else {
    const parent = dirname(path);
    const original = parent + '-original';
    // The target may be a neighbour inside the directory being moved.
    mkdirSync(outside);
    const privateFile = join(outside, basename(path));
    linkSync(target, privateFile);
    renameSync(parent, original);
    symlinkSync(outside, parent, 'junction');
    assert.equal(realpathSync(path), realpathSync(privateFile));
  }
}
