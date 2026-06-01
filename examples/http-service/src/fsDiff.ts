/**
 * FS change tracking for command execution.
 *
 * Detects files CREATED/MODIFIED/DELETED by a running command and reports them
 * back to Convex so they sync to R2. The AFTER-state comes from a NATIVE kernel
 * directory walk (vm.readdirRecursive) — not a guest `find` exec, which cost a
 * full WASM-coreutils boot (~seconds) per call. The BEFORE-state is the
 * in-memory manifest the service already maintains, so no scan is needed for
 * it. Small files are captured inline; large directories are flagged for replay.
 */

import type { Session } from "./sessions.js";

export interface FsChange {
  path: string;
  type: "added" | "modified" | "deleted";
  size: number;
  skipped?: boolean;
}

export interface CapturedFile {
  path: string;
  content: string; // base64-encoded
}

const LARGE_DIR_PATTERNS = [
  /\/node_modules(\/|$)/,
  /\bnode_modules(\/|$)/,
  /\/\.venv(\/|$)/,
  /\b\.venv(\/|$)/,
  /\/target(\/|$)/,
  /\/\.git(\/|$)/,
];

const MAX_CAPTURE_FILE_SIZE = 1 * 1024 * 1024; // 1MB
const MAX_TOTAL_CAPTURE_SIZE = 4 * 1024 * 1024; // 4MB
// /workspace is the canonical project dir (where the VFS syncs files and where
// runtime-created files land). /home/user was a legacy scan root; dropped here
// since the agent's cwd and every synced file live under /workspace.
const SCAN_ROOT = "/workspace";
const SCAN_EXCLUDE = ["node_modules", ".git", ".venv", "target"];
const SCAN_MAX_DEPTH = 6;

function isLargeDir(path: string): boolean {
  return LARGE_DIR_PATTERNS.some((p) => p.test(path));
}

interface DirEntry {
  type: "file" | "directory";
  path: string;
  size: number;
}

// AFTER-state: enumerate /workspace via the kernel's NATIVE directory walk
// (vm.readdirRecursive = readdir+stat RPCs, ~ms) instead of shelling a guest
// `find`, which ran as a full WASM-coreutils execution (a V8 isolate boot,
// ~seconds). Behavior for the diff/capture downstream is unchanged.
export async function scanWorkspace(
  session: Session,
  fallback?: Map<string, DirEntry>,
): Promise<Map<string, DirEntry>> {
  const map = new Map<string, DirEntry>();
  try {
    const entries: Array<{ path: string; type: string; size: number }> =
      await session.vm.readdirRecursive(SCAN_ROOT, {
        maxDepth: SCAN_MAX_DEPTH,
        exclude: SCAN_EXCLUDE,
      });
    for (const e of entries) {
      if (e.type === "file") {
        map.set(e.path, { type: "file", path: e.path, size: e.size });
      }
    }
    return map;
  } catch {
    // If the native walk fails (readdirRecursive unavailable, or a file vanished
    // mid-walk), DO NOT return an empty map: diffing the before-state against an
    // empty after-state would mark every known file "deleted" and wrongly wipe
    // it from the VFS. Fall back to the before-state so this round is a safe
    // no-op (no false deletes, no false captures).
    return fallback ? new Map(fallback) : map;
  }
}

// BEFORE-state built from the in-memory manifest the service already keeps
// current (set on every /fs/write and after every exec, in app.ts), scoped to
// /workspace so it lines up 1:1 with scanWorkspace's AFTER-state. This removes
// the second `find` exec entirely — the before-state needs no scan.
export function manifestToMap(session: Session): Map<string, DirEntry> {
  const map = new Map<string, DirEntry>();
  for (const [path, size] of session.fileManifest) {
    if (path.startsWith(SCAN_ROOT)) {
      map.set(path, { type: "file", path, size });
    }
  }
  return map;
}

export function computeDiff(
  before: Map<string, DirEntry>,
  after: Map<string, DirEntry>,
): FsChange[] {
  const changes: FsChange[] = [];

  for (const [path, entry] of after) {
    const skipped = isLargeDir(path);
    const prev = before.get(path);
    if (!prev) {
      changes.push({ path, type: "added", size: entry.size, skipped });
    } else if (prev.size !== entry.size) {
      changes.push({ path, type: "modified", size: entry.size, skipped });
    }
  }

  for (const [path, entry] of before) {
    if (!after.has(path)) {
      changes.push({
        path,
        type: "deleted",
        size: entry.size,
        skipped: isLargeDir(path),
      });
    }
  }

  return changes;
}

export async function captureFiles(
  session: Session,
  changes: FsChange[],
): Promise<{
  capturedFiles: CapturedFile[];
  hasUnsyncedChanges: boolean;
  unsyncedReason?: string;
}> {
  const capturedFiles: CapturedFile[] = [];
  let totalSize = 0;
  let hasUnsyncedChanges = false;
  let unsyncedReason: string | undefined;

  for (const change of changes) {
    if (change.type === "deleted") continue;

    if (change.skipped) {
      hasUnsyncedChanges = true;
      unsyncedReason = `Large directory changes detected (${change.path})`;
      continue;
    }

    if (change.size > MAX_CAPTURE_FILE_SIZE) {
      hasUnsyncedChanges = true;
      unsyncedReason = `File too large to capture: ${change.path} (${change.size} bytes)`;
      continue;
    }

    if (totalSize >= MAX_TOTAL_CAPTURE_SIZE) {
      hasUnsyncedChanges = true;
      unsyncedReason = "Total capture size exceeded 4MB";
      break;
    }

    try {
      // Read the file straight off the persistent FS (handles binary).
      const bytes: Uint8Array = await session.vm.readFile(change.path);
      const b64 = Buffer.from(bytes).toString("base64");
      capturedFiles.push({ path: change.path, content: b64 });
      totalSize += bytes.byteLength;
    } catch {
      // File may have been removed between diff and capture — skip it.
    }
  }

  return { capturedFiles, hasUnsyncedChanges, unsyncedReason };
}
