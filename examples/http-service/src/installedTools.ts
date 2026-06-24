/**
 * Capability reporting for the fork-based agentos service.
 *
 * Single source of truth for which software packages are loaded into the
 * agent-os fork VM. Convex's dynamic routing layer queries
 * GET /v1/installed-tools (in app.ts) and uses the result to decide which
 * commands route to agent-os versus Daytona.
 *
 * Unlike the old (stateless) service, the fork runs a PERSISTENT VM per
 * session with a real unified filesystem, so files created by one command
 * are visible to every later command and every runtime (python/node/shell).
 *
 * Adding a new software package: import it, add it to LOADED_SOFTWARE,
 * redeploy. The capability cache picks it up on the next call.
 */

import common from "@rivet-dev/agent-os-common";
import curl from "@rivet-dev/agent-os-curl";
import fd from "@rivet-dev/agent-os-fd";
import file from "@rivet-dev/agent-os-file";
import git from "@rivet-dev/agent-os-git";
import jq from "@rivet-dev/agent-os-jq";
import ripgrep from "@rivet-dev/agent-os-ripgrep";
import tree from "@rivet-dev/agent-os-tree";
import unzip from "@rivet-dev/agent-os-unzip";
import wget from "@rivet-dev/agent-os-wget";
import yq from "@rivet-dev/agent-os-yq";

// ---------------------------------------------------------------------------
// Software loaded into every VM
// ---------------------------------------------------------------------------

/**
 * `common` bundles coreutils + sed + grep + gawk + findutils + diffutils +
 * tar + gzip — so wc/find/ls/cat etc. operate on agent-written files
 * natively on the persistent FS (no per-command file staging needed).
 *
 * curl/git/wget are `permissionTier: "full"` commands. They only run when the
 * session is booted with an explicit permission policy AND a host
 * `moduleAccessCwd` (see sessions.ts). Without that wiring the shell resolves a
 * base-FS command stub but the WASM module never loads, so exec fails with
 * "failed to execute command '<cmd>': Bad address (os error 21)".
 */
export const LOADED_SOFTWARE = [
  common,
  curl,
  git,
  wget,
  jq,
  ripgrep,
  tree,
  fd,
  file,
  unzip,
  yq,
];

// ---------------------------------------------------------------------------
// Bootstrap commands — always available regardless of LOADED_SOFTWARE
// ---------------------------------------------------------------------------

/**
 * Commands available on every agent-os VM as part of the runtime, not as a
 * software package. python3 + node are bootstrap; pip3 and npm ship with
 * Python and Node respectively.
 */
const BOOTSTRAP_COMMANDS = ["python3", "python", "pip3", "node", "npm", "npx"] as const;

// ---------------------------------------------------------------------------
// Enumerate installed commands
// ---------------------------------------------------------------------------

interface WasmCommandLike {
  name?: string;
  commands?: Array<{ name: string }>;
}

/**
 * Enumerate every command name available inside the VM by inspecting
 * LOADED_SOFTWARE plus the bootstrap list. Returns a deduplicated, sorted
 * list. Used by GET /v1/installed-tools.
 */
export function getInstalledCommands(): string[] {
  const cmds = new Set<string>(BOOTSTRAP_COMMANDS);

  // LOADED_SOFTWARE may contain individual packages or arrays-of-packages
  // (meta-packages like `common`). Flatten one level then read each package's
  // declared commands array.
  const flat: WasmCommandLike[] = [];
  for (const item of LOADED_SOFTWARE) {
    if (Array.isArray(item)) flat.push(...(item as WasmCommandLike[]));
    else flat.push(item as WasmCommandLike);
  }

  for (const pkg of flat) {
    for (const cmd of pkg.commands ?? []) {
      if (cmd?.name) cmds.add(cmd.name);
    }
  }

  return [...cmds].sort();
}

/**
 * Deployment version stamp — used by Convex to detect when this service has
 * redeployed and invalidate the capability cache. Railway provides
 * RAILWAY_DEPLOYMENT_ID in production; falls back to a process-stable string.
 */
export function getDeploymentVersion(): string {
  return (
    process.env.RAILWAY_DEPLOYMENT_ID ??
    process.env.RAILWAY_GIT_COMMIT_SHA ??
    `fork-${process.env.npm_package_version ?? "dev"}`
  );
}
