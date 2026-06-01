/**
 * Command execution on the persistent fork VM.
 *
 * No staging, no per-command file reconstruction, no python/node wrappers —
 * the VM has a real persistent filesystem, so we just run the command. Files
 * created by one command are visible to the next.
 *
 * One targeted routing: python invoked as a child of `sh` (i.e. inside a
 * `cd DIR && python …` compound) can't reach the pyodide↔VFS bridge yet (that
 * needs reentrant child-process RPC servicing in the engine — a tracked
 * follow-up). But python run as the TOP-LEVEL VM command works fully (relative
 * imports, relative file I/O, persistence — all verified). So when a command
 * is exactly `[cd DIR &&] python[3] <simple args>`, we run python directly with
 * `cwd: DIR` instead of letting `sh` spawn it. This is NOT a `-c` rewrite — it
 * reuses the real, proven python execution path. Pipes/subprocess/compound
 * chains are left untouched (they hit the documented gap until the engine fix).
 */

import type { Session } from "./sessions.js";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** True if `s` contains a shell operator outside of quotes. */
function hasUnquotedShellOperator(s: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "|" || c === ";" || c === "<" || c === ">" || c === "`") return true;
    if (c === "&") return true;
    if (c === "$" && s[i + 1] === "(") return true;
  }
  return false;
}

/**
 * Detect `[cd DIR &&] python[3] <simple args>` and return the top-level python
 * command + cwd to run it under. Returns null when the command isn't a simple
 * python invocation (so it runs through the normal path unchanged).
 */
export function routePythonInvocation(
  command: string,
): { command: string; cwd?: string } | null {
  const m = command.match(
    /^\s*(?:cd\s+([^\s|&;<>]+)\s*&&\s*)?(python3?)\b(.*)$/s,
  );
  if (!m) return null;
  const cwd = m[1];
  const pyArgs = m[3];
  // Pipes/compounds run python as an sh child — leave them alone.
  if (hasUnquotedShellOperator(pyArgs)) return null;
  return { command: `${m[2]}${pyArgs}`, cwd };
}

/**
 * Default working directory. /workspace is where the VFS syncs files and where
 * pyodide's FS bridge is mounted, so relative paths + python file I/O resolve
 * against synced files even when a command doesn't carry its own `cd`.
 */
const DEFAULT_CWD = "/workspace";

export async function executeCommand(
  session: Session,
  command: string,
  _timeoutMs?: number,
): Promise<ExecResult> {
  const startTime = Date.now();
  try {
    const routed = routePythonInvocation(command);
    const cwd = routed?.cwd ?? DEFAULT_CWD;
    const cmd = routed?.command ?? command;
    const result = await session.vm.exec(cmd, { cwd });
    return {
      exitCode: result.exitCode ?? 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      durationMs: Date.now() - startTime,
    };
  } catch (err) {
    return {
      exitCode: -1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startTime,
    };
  }
}
