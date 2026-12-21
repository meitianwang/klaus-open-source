import { remotePreviewSessionDir } from './files';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { goalOwnedRoot } from '../sessions/goal-objectives';
import { isDraftWorkspaceScopeId, pathInside } from './workspaces';
import { localScratchDirPath } from './session-init';
import { sessionVisualizationsDir } from './visualizations';

export interface ConversationMediaScopeDeps {
  configRoot: string;
  prepareSessionMedia: (sessionId: string) => Promise<boolean>;
  resolveSessionDirectory: (sessionId: string) => string;
  extraRoots: (sessionId: string) => string[];
  producedBySession: (path: string, sessionId: string) => boolean;
  /**
   * Host-recorded execution conversations whose workspace roots and artifact
   * ledgers a coordinator conversation (such as a Bot or Bot group member) may
   * render as read-only media.
   */
  associatedSessions?: (sessionId: string) => readonly string[] | Promise<readonly string[]>;
}

async function pathMatchesRoots(path: string, roots: readonly string[]): Promise<boolean> {
  for (const root of roots) {
    if (!root || root.startsWith('ssh://')) continue;
    try { if (pathInside(path, await realpath(root))) return true; } catch { /* Optional roots may not exist yet. */ }
  }
  return false;
}

function sshLocalScratchRoot(deps: ConversationMediaScopeDeps, sessionId: string, bound: string): string[] {
  if (!sessionId || sessionId.startsWith('__') || isDraftWorkspaceScopeId(sessionId) || !bound.startsWith('ssh://')) return [];
  try { return [localScratchDirPath(sessionId, deps.configRoot)]; } catch { return []; }
}

function candidateAssociatedRoots(deps: ConversationMediaScopeDeps, associatedId: string): string[] {
  const roots = [
    goalOwnedRoot(deps.configRoot, associatedId),
    remotePreviewSessionDir(deps.configRoot, associatedId),
    join(deps.configRoot, 'widgets', associatedId),
    sessionVisualizationsDir(deps.configRoot, associatedId),
  ];
  try {
    const bound = deps.resolveSessionDirectory(associatedId);
    roots.push(bound, ...sshLocalScratchRoot(deps, associatedId, bound));
  } catch { /* Unbound or malformed IDs add no root. */ }
  try { roots.push(...deps.extraRoots(associatedId)); } catch { /* Optional extra roots may be absent. */ }
  return roots;
}

/** The single authorization policy used by every klaus-media file request. */
export function createConversationMediaScope(deps: ConversationMediaScopeDeps) {
  return async (path: string, sessionId: string): Promise<boolean> => {
    if (isDraftWorkspaceScopeId(sessionId)) {
      let roots: string[];
      try {
        roots = [deps.resolveSessionDirectory(sessionId), ...deps.extraRoots(sessionId), remotePreviewSessionDir(deps.configRoot, sessionId)];
      } catch { return false; }
      return pathMatchesRoots(path, roots);
    }
    const roots = [join(deps.configRoot, 'media')];
    // Goal submissions copy their attachments into a per-conversation owned
    // directory; the owning conversation may show those images back.
    if (sessionId) roots.push(goalOwnedRoot(deps.configRoot, sessionId));
    const primaryPrepared = Boolean(sessionId) && await deps.prepareSessionMedia(sessionId);
    if (primaryPrepared) {
      const bound = deps.resolveSessionDirectory(sessionId);
      roots.push(
        bound,
        ...sshLocalScratchRoot(deps, sessionId, bound),
        ...deps.extraRoots(sessionId),
        join(deps.configRoot, 'uploads'),
        remotePreviewSessionDir(deps.configRoot, sessionId),
        join(deps.configRoot, 'widgets', sessionId),
        // Markdown images and inline pages share this conversation-owned output
        // directory. Excluding it here rejects the image bytes even when the
        // file-preview service has already accepted the very same path.
        sessionVisualizationsDir(deps.configRoot, sessionId),
      );
      if (path.endsWith('.digram.json')) roots.push(join(deps.configRoot, 'digram'));
    }
    if (await pathMatchesRoots(path, roots)) return true;
    // Tool paths and files selected in the trusted viewer remain showable outside
    // the roots. Each ledger entry is one canonical file, so no directory or write
    // capability is widened by it.
    if (sessionId && deps.producedBySession(path, sessionId)) return true;
    if (primaryPrepared && deps.associatedSessions) {
      const seen = new Set<string>([sessionId]);
      for (const associatedId of await deps.associatedSessions(sessionId)) {
        if (!associatedId || seen.has(associatedId) || isDraftWorkspaceScopeId(associatedId)) continue;
        seen.add(associatedId);
        const matchesAssociated = deps.producedBySession(path, associatedId)
          || await pathMatchesRoots(path, candidateAssociatedRoots(deps, associatedId));
        if (matchesAssociated && await deps.prepareSessionMedia(associatedId)) return true;
      }
    }
    return false;
  };
}

export interface ConversationMediaLifecycle {
  /**
   * Live engine session unloaded on idle or before rebuilding a stale binding.
   * Keep conversation media capabilities valid: the conversation still owns its
   * workspace binding, persisted history, and artifact ledger, and MediaFiles
   * rechecks createConversationMediaScope on every request.
   */
  onSessionClosed: (sessionId: string) => void;
  /** Conversation permanently deleted; revoke all file and preview capabilities. */
  onSessionDeleted: (sessionId: string) => void;
  /** Conversation rebound to another workspace directory; revoke prior capabilities. */
  onSessionWorkdirChanged: (sessionId: string) => void;
  /** Workspace or worktree directory detached; revoke capabilities for affected conversations. */
  onDirectoryDetached: (sessionId: string) => void;
}

export function createConversationMediaLifecycle(
  media: { revokeSession: (sessionId: string) => void },
  options?: { dependentSessions?: (sessionId: string) => readonly string[] },
): ConversationMediaLifecycle {
  const revokeWithDependents = (sessionId: string): void => {
    media.revokeSession(sessionId);
    for (const dependentId of options?.dependentSessions?.(sessionId) ?? []) {
      if (dependentId && dependentId !== sessionId) media.revokeSession(dependentId);
    }
  };
  return {
    onSessionClosed: () => {},
    onSessionDeleted: revokeWithDependents,
    onSessionWorkdirChanged: revokeWithDependents,
    onDirectoryDetached: revokeWithDependents,
  };
}

