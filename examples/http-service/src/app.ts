/**
 * agent-os fork HTTP Service — Hono App
 *
 * Wraps the agent-os fork's PERSISTENT VM in a Daytona-compatible HTTP API.
 * Same endpoint contract as the original stateless service, but backed by a
 * real persistent filesystem so code-created files survive across commands.
 *
 * Endpoints:
 *   GET  /health                       — Health check
 *   GET  /v1/installed-tools           — Capability reporting (for routing)
 *   POST /session                      — Create session (boots VM)
 *   DELETE /session/:id                — Destroy session (disposes VM)
 *   GET  /sessions                     — List sessions
 *   POST /toolbox/process/execute      — Daytona-compatible exec endpoint
 *   POST /toolbox/process/execute-async — Async exec with webhook callback
 *   POST /fs/write                     — Write file to VM
 *   POST /fs/read                      — Read file from VM
 *   POST /fs/snapshot                  — File manifest
 */

import crypto from "node:crypto";
import { posix as pathPosix } from "node:path";
import { Hono } from "hono";
import { authMiddleware } from "./auth.js";
import {
  createSession,
  getSession,
  getOrCreateSession,
  destroySession,
  listSessions,
  type Session,
} from "./sessions.js";
import { executeCommand } from "./execute.js";
import { scanWorkspace, manifestToMap, computeDiff, captureFiles } from "./fsDiff.js";
import { getInstalledCommands, getDeploymentVersion } from "./installedTools.js";

const app = new Hono();

app.use("*", authMiddleware());

app.onError((err, c) => {
  console.error("[agentos-fork] Error:", err.message, err.stack);
  return c.json(
    {
      error: err.message,
      stack: process.env.NODE_ENV !== "production" ? err.stack : undefined,
    },
    500,
  );
});

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

app.get("/health", (c) => {
  return c.json({
    status: "ok",
    service: "agentos-service-fork",
    sessions: listSessions().length,
    uptime: process.uptime(),
  });
});

// ---------------------------------------------------------------------------
// Capability reporting — used by Convex dynamic routing to know which
// commands are runnable on this agent-os deployment.
// ---------------------------------------------------------------------------

app.get("/v1/installed-tools", (c) => {
  return c.json({
    tools: getInstalledCommands(),
    version: getDeploymentVersion(),
  });
});

// ---------------------------------------------------------------------------
// Session management
// ---------------------------------------------------------------------------

app.post("/session", async (c) => {
  const body = await c.req.json<{ sessionId: string }>();
  if (!body.sessionId) {
    return c.json({ error: "sessionId is required" }, 400);
  }

  const session = await createSession(body.sessionId);
  return c.json({
    sessionId: session.id,
    createdAt: session.createdAt,
  });
});

app.delete("/session/:id", (c) => {
  const id = c.req.param("id");
  const destroyed = destroySession(id);
  return c.json({ success: destroyed });
});

app.get("/sessions", (c) => {
  return c.json({ sessions: listSessions() });
});

// ---------------------------------------------------------------------------
// Daytona-compatible toolbox endpoint
// ---------------------------------------------------------------------------

app.post("/toolbox/process/execute", async (c) => {
  const body = await c.req.json<{ command: string; timeout?: number }>();

  if (!body.command) {
    return c.json({ error: "command is required" }, 400);
  }

  const sessionId = c.req.header("X-Session-Id") ?? "default";
  const session = await getOrCreateSession(sessionId);

  // BEFORE-state from the in-memory manifest (kept current on every /fs/write
  // and after every exec) — no filesystem scan needed.
  const fsBefore = manifestToMap(session);

  // Execute command on the persistent VM
  const result = await executeCommand(session, body.command, body.timeout);

  // AFTER-state via a native kernel directory walk (replaces the `find` exec).
  // Pass fsBefore as the fallback so a walk failure is a safe no-op, never a
  // false "everything deleted".
  const fsAfter = await scanWorkspace(session, fsBefore);
  const changes = computeDiff(fsBefore, fsAfter);

  // Capture small changed files (created by the running code)
  const { capturedFiles, hasUnsyncedChanges, unsyncedReason } =
    changes.length > 0
      ? await captureFiles(session, changes)
      : { capturedFiles: [], hasUnsyncedChanges: false, unsyncedReason: undefined };

  // Update file manifest
  for (const change of changes) {
    if (change.type === "deleted") {
      session.fileManifest.delete(change.path);
    } else {
      session.fileManifest.set(change.path, change.size);
    }
  }

  return c.json({
    exitCode: result.exitCode,
    // `result` keeps the legacy Daytona single-field shape for compatibility.
    result: result.exitCode === 0 ? result.stdout : result.stderr || result.stdout,
    // Unmerged streams so callers do not lose stdout when a command exits
    // non-zero (the collapse above drops it whenever stderr is non-empty).
    stdout: result.stdout,
    stderr: result.stderr,
    fsChanges: changes.length > 0 ? changes : undefined,
    capturedFiles: capturedFiles.length > 0 ? capturedFiles : undefined,
    hasUnsyncedChanges: hasUnsyncedChanges || undefined,
    unsyncedReason,
  });
});

// ---------------------------------------------------------------------------
// Async toolbox endpoint
// ---------------------------------------------------------------------------

app.post("/toolbox/process/execute-async", async (c) => {
  const body = await c.req.json<{
    command: string;
    callbackUrl: string;
    webhookSecret: string;
    timeout?: number;
  }>();

  if (!body.command || !body.callbackUrl || !body.webhookSecret) {
    return c.json(
      { error: "command, callbackUrl, and webhookSecret are required" },
      400,
    );
  }

  const sessionId = c.req.header("X-Session-Id") ?? "default";
  const session = await getOrCreateSession(sessionId);

  const startTime = Date.now();
  executeAndCallback(session, body, startTime).catch((err) => {
    console.error("[execute-async] Background execution failed:", err);
  });

  return c.json({ accepted: true });
});

// ---------------------------------------------------------------------------
// File operations — backed by the persistent VM's real filesystem
// ---------------------------------------------------------------------------

app.post("/fs/write", async (c) => {
  const body = await c.req.json<{
    sessionId: string;
    path: string;
    content: string;
  }>();

  if (!body.sessionId || !body.path || body.content === undefined) {
    return c.json({ error: "sessionId, path, and content are required" }, 400);
  }

  const session = await getOrCreateSession(body.sessionId);

  // Normalize the path: the VM rejects non-normalized paths (e.g. the
  // `/home/user/project//main.py` double-slash produced by joining a project
  // dir with a leading-slash virtual path).
  const filePath = pathPosix.normalize(body.path);

  // Write straight into the persistent FS, creating parent dirs as needed.
  const dir = filePath.substring(0, filePath.lastIndexOf("/"));
  if (dir && dir !== "") {
    try {
      await session.vm.mkdir(dir, { recursive: true });
    } catch {
      // Directory may already exist — mkdir is treated as idempotent.
    }
  }
  await session.vm.writeFile(filePath, body.content);
  session.fileManifest.set(filePath, Buffer.byteLength(body.content));

  return c.json({ success: true, path: filePath });
});

app.post("/fs/read", async (c) => {
  const body = await c.req.json<{ sessionId: string; path: string }>();

  if (!body.sessionId || !body.path) {
    return c.json({ error: "sessionId and path are required" }, 400);
  }

  const session = getSession(body.sessionId);
  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }

  try {
    const bytes: Uint8Array = await session.vm.readFile(
      pathPosix.normalize(body.path),
    );
    // Return UTF-8 text (matches the previous contract). Callers needing
    // binary fidelity use the base64-capturedFiles path on execute.
    const content = Buffer.from(bytes).toString("utf-8");
    return c.json({ content, path: body.path });
  } catch {
    return c.json({ error: `File not found: ${body.path}` }, 404);
  }
});

app.post("/fs/snapshot", async (c) => {
  const body = await c.req.json<{ sessionId: string }>();

  if (!body.sessionId) {
    return c.json({ error: "sessionId is required" }, 400);
  }

  const session = getSession(body.sessionId);
  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }

  const manifest = Array.from(session.fileManifest.entries()).map(
    ([path, size]) => ({ path, size }),
  );

  return c.json({
    sessionId: session.id,
    files: manifest,
    totalFiles: manifest.length,
  });
});

// ---------------------------------------------------------------------------
// Async execution helper
// ---------------------------------------------------------------------------

function computeHmac(body: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(body).digest("hex");
}

async function executeAndCallback(
  session: Session,
  opts: {
    command: string;
    callbackUrl: string;
    webhookSecret: string;
    timeout?: number;
  },
  startTime: number,
): Promise<void> {
  let resultPayload: Record<string, unknown>;
  try {
    const fsBefore = manifestToMap(session);
    const result = await executeCommand(session, opts.command, opts.timeout);
    const fsAfter = await scanWorkspace(session, fsBefore);
    const changes = computeDiff(fsBefore, fsAfter);
    const { capturedFiles, hasUnsyncedChanges } =
      changes.length > 0
        ? await captureFiles(session, changes)
        : { capturedFiles: [], hasUnsyncedChanges: false };

    resultPayload = {
      exitCode: result.exitCode,
      // `result` keeps the legacy Daytona single-field shape; stdout/stderr are
      // the unmerged streams so stdout is not lost on a non-zero exit.
      result: result.exitCode === 0 ? result.stdout : result.stderr || result.stdout,
      stdout: result.stdout,
      stderr: result.stderr,
      fsChanges: changes.length > 0 ? changes : undefined,
      capturedFiles: capturedFiles.length > 0 ? capturedFiles : undefined,
      hasUnsyncedChanges: hasUnsyncedChanges || undefined,
      durationMs: Date.now() - startTime,
    };
  } catch (err) {
    resultPayload = {
      exitCode: -1,
      result: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startTime,
    };
  }

  const bodyJson = JSON.stringify(resultPayload);
  const signature = computeHmac(bodyJson, opts.webhookSecret);

  try {
    const res = await fetch(opts.callbackUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": signature,
      },
      body: bodyJson,
    });

    if (!res.ok) {
      console.error(
        `[execute-async] Webhook callback failed (${res.status}):`,
        await res.text().catch(() => "unknown"),
      );
    }
  } catch (err) {
    console.error(
      "[execute-async] Webhook callback error:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

export default app;
