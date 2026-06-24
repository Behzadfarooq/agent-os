/**
 * Session management — each session wraps a PERSISTENT agent-os fork VM.
 *
 * Unlike the old stateless service, the VM lives for the whole session: a
 * file written by `/fs/write` OR created by running code (python/node/shell)
 * persists across every later command and is visible to every runtime. This
 * is what makes "build an app that saves data and reads it back" work.
 *
 * Sessions are keyed by ID and auto-cleaned (VM disposed) after inactivity.
 */

import { resolve } from "node:path";
import { AgentOs } from "@rivet-dev/agent-os-core";
import { LOADED_SOFTWARE } from "./installedTools.js";

/**
 * Host directory whose node_modules the VM uses to resolve `permissionTier:
 * "full"` command modules (curl/git/wget). Points at this service's package
 * root (examples/http-service), which depends on the @rivet-dev/agent-os-*
 * command packages. NOTE: verify this resolves to the dir holding the deployed
 * node_modules in the built image before trusting it in production.
 */
const MODULE_ACCESS_CWD = resolve(import.meta.dirname, "..");

// Bound memory so the container can't OOM. Each session holds a full agent-os
// VM + a native sidecar subprocess (hundreds of MB), so an UNBOUNDED Map of
// these is what exhausted Railway. Two limits, both env-tunable so they can be
// matched to the container's RAM WITHOUT a rebuild:
//   - SESSION_TTL_MS: dispose a VM after this much idle time.
//   - MAX_LIVE_SESSIONS: hard cap on resident VMs; booting a new one first
//     evicts the least-recently-active (LRU) so we never exceed the cap.
const SESSION_TTL_MS =
  Number(process.env.AGENTOS_SESSION_TTL_MIN ?? 10) * 60 * 1000; // default 10 min
const MAX_LIVE_SESSIONS = Number(process.env.AGENTOS_MAX_LIVE_SESSIONS ?? 4);

export interface Session {
  id: string;
  /** The persistent fork VM instance (AgentOs). */
  vm: any;
  createdAt: number;
  lastActiveAt: number;
  /** Tracks files known to the VM (path → size). Used by /fs/snapshot. */
  fileManifest: Map<string, number>;
}

const sessions = new Map<string, Session>();
/** In-flight VM creations, so concurrent calls for one session share one VM. */
const pending = new Map<string, Promise<Session>>();

// Cleanup timer — dispose VMs whose sessions have gone idle.
if (typeof setInterval !== "undefined") {
  setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastActiveAt > SESSION_TTL_MS) {
        sessions.delete(id);
        disposeQuietly(session);
        console.log(`[sessions] Cleaned up expired session ${id}`);
      }
    }
  }, 60_000);
}

function disposeQuietly(session: Session): void {
  try {
    session.vm?.dispose?.();
  } catch (err) {
    console.error(`[sessions] dispose failed for ${session.id}:`, err);
  }
}

/**
 * Evict least-recently-active sessions until we're strictly below the cap, so
 * booting a new VM keeps resident VMs <= MAX_LIVE_SESSIONS. The active session
 * (most recent lastActiveAt) is never the victim, so an in-flight conversation
 * isn't torn out from under itself. Evicting a VM only drops its in-memory FS;
 * files are re-synced from the VFS on the next command, so it's safe.
 */
function evictToCap(): void {
  while (sessions.size >= MAX_LIVE_SESSIONS) {
    let victimId: string | undefined;
    let oldest = Infinity;
    for (const [id, s] of sessions) {
      if (s.lastActiveAt < oldest) {
        oldest = s.lastActiveAt;
        victimId = id;
      }
    }
    if (!victimId) break;
    const victim = sessions.get(victimId);
    sessions.delete(victimId);
    if (victim) disposeQuietly(victim);
    console.log(
      `[sessions] Evicted LRU session ${victimId} to stay within MAX_LIVE_SESSIONS=${MAX_LIVE_SESSIONS}`,
    );
  }
}

export async function createSession(sessionId: string): Promise<Session> {
  // Tear down any existing VM with the same ID before booting a fresh one.
  const existing = sessions.get(sessionId);
  if (existing) {
    sessions.delete(sessionId);
    disposeQuietly(existing);
  }

  // Collapse concurrent boots of the same session onto one VM creation.
  const inflight = pending.get(sessionId);
  if (inflight) return inflight;

  const boot = (async () => {
    // Make room BEFORE booting so resident VMs never transiently exceed the cap.
    evictToCap();
    // Full-tier commands (curl/git/wget) require an explicit permission policy
    // AND a host moduleAccessCwd; the native sidecar otherwise defaults to deny
    // and full-tier command modules don't resolve (exec → "Bad address"). The
    // policy grants network (curl/wget) plus fs/childProcess/process/env.
    const vm = await AgentOs.create({
      software: LOADED_SOFTWARE,
      permissions: {
        fs: "allow",
        network: "allow",
        childProcess: "allow",
        process: "allow",
        env: "allow",
      },
      moduleAccessCwd: MODULE_ACCESS_CWD,
    });
    // Ensure the canonical project dir exists so it's usable as a default cwd
    // before any file is written into it.
    try {
      await vm.mkdir("/workspace", { recursive: true });
    } catch {
      // Already exists — fine.
    }
    const session: Session = {
      id: sessionId,
      vm,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      fileManifest: new Map(),
    };
    sessions.set(sessionId, session);
    return session;
  })();

  pending.set(sessionId, boot);
  try {
    return await boot;
  } finally {
    pending.delete(sessionId);
  }
}

export function getSession(sessionId: string): Session | undefined {
  const session = sessions.get(sessionId);
  if (session) {
    session.lastActiveAt = Date.now();
  }
  return session;
}

export async function getOrCreateSession(sessionId: string): Promise<Session> {
  return (
    getSession(sessionId) ??
    pending.get(sessionId) ??
    (await createSession(sessionId))
  );
}

export function destroySession(sessionId: string): boolean {
  const session = sessions.get(sessionId);
  if (!session) return false;
  sessions.delete(sessionId);
  disposeQuietly(session);
  return true;
}

export function listSessions(): Array<{
  id: string;
  createdAt: number;
  lastActiveAt: number;
}> {
  return Array.from(sessions.values()).map((s) => ({
    id: s.id,
    createdAt: s.createdAt,
    lastActiveAt: s.lastActiveAt,
  }));
}
