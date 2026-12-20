import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readBounded, writeAtomic } from '../visuals/data';

export interface NovelStudioProject {
  id: string;
  sessionId: string;
  projectDir: string;
  title: string;
  view?: 'manuscript' | 'world' | 'plot' | 'prose';
  chapter?: string;
  version: number;
  updatedAtMs: number;
}

export class NovelStudioStore {
  readonly root: string;
  private readonly current = new Map<string, string>();

  constructor(configRoot: string) {
    this.root = join(configRoot, 'novel-studio');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  private directory(id: unknown): string {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
      throw new Error('Invalid novel studio workspace id.');
    }
    return join(this.root, id);
  }

  private saveManifest(project: NovelStudioProject): void {
    writeAtomic(join(this.directory(project.id), 'project.json'), { ...project });
  }

  open(
    owner: string,
    options: {
      id?: unknown;
      projectDir: string;
      title?: string;
      view?: 'manuscript' | 'world' | 'plot' | 'prose';
      chapter?: string;
    },
  ): NovelStudioProject {
    if (options.id !== undefined) {
      const existing = this.load(options.id, owner);
      const updated: NovelStudioProject = {
        ...existing,
        projectDir: options.projectDir || existing.projectDir,
        title: options.title?.trim() || existing.title,
        view: options.view ?? existing.view,
        chapter: options.chapter ?? existing.chapter,
        updatedAtMs: Date.now(),
      };
      this.saveManifest(updated);
      this.current.set(owner, updated.id);
      return updated;
    }

    const byDir = this.list(owner).find(item => item.projectDir === options.projectDir);
    if (byDir) {
      const updated: NovelStudioProject = {
        ...byDir,
        title: options.title?.trim() || byDir.title,
        view: options.view ?? byDir.view,
        chapter: options.chapter ?? byDir.chapter,
        updatedAtMs: Date.now(),
      };
      this.saveManifest(updated);
      this.current.set(owner, updated.id);
      return updated;
    }

    const project: NovelStudioProject = {
      id: randomUUID(),
      sessionId: owner,
      projectDir: options.projectDir,
      title: options.title?.trim() || basename(options.projectDir) || 'Novel Studio',
      view: options.view,
      chapter: options.chapter,
      version: 1,
      updatedAtMs: Date.now(),
    };
    mkdirSync(this.directory(project.id), { mode: 0o700 });
    this.saveManifest(project);
    this.current.set(owner, project.id);
    return project;
  }

  resolveId(owner: string, id?: unknown): string {
    return this.load(id ?? this.current.get(owner) ?? this.list(owner)[0]?.id, owner).id;
  }

  load(id: unknown, owner: string): NovelStudioProject {
    const project = JSON.parse(readBounded(join(this.directory(id), 'project.json'))) as NovelStudioProject;
    if (project.id !== id || project.sessionId !== owner) {
      throw new Error('Novel Studio workspace not found in this chat.');
    }
    return project;
  }

  bump(
    id: string,
    owner: string,
    patch: { title?: string; view?: 'manuscript' | 'world' | 'plot' | 'prose'; chapter?: string } = {},
  ): NovelStudioProject {
    const project = this.load(id, owner);
    const next: NovelStudioProject = {
      ...project,
      title: patch.title?.trim() || project.title,
      view: patch.view ?? project.view,
      chapter: patch.chapter ?? project.chapter,
      version: project.version + 1,
      updatedAtMs: Date.now(),
    };
    this.saveManifest(next);
    return next;
  }

  list(owner: string): NovelStudioProject[] {
    return readdirSync(this.root)
      .flatMap(id => {
        try {
          return [this.load(id, owner)];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  exists(id: unknown, owner: string): boolean {
    try {
      this.load(id, owner);
      return true;
    } catch {
      return false;
    }
  }

  discard(id: string, owner: string): void {
    this.load(id, owner);
    rmSync(this.directory(id), { recursive: true, force: true });
    if (this.current.get(owner) === id) this.current.delete(owner);
  }

  releaseSession(owner: string): void {
    this.current.delete(owner);
  }
}
