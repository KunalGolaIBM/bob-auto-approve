/**
 * Bob hook handler. Bob runs this as a command hook and pipes one JSON event on stdin.
 *
 *   PreToolUse        -> if the call matches the block list, exit 2 (Bob blocks it). Otherwise say nothing.
 *   PermissionRequest -> answer allow / deny for the user, or say nothing so Bob shows its card.
 *
 * Any error makes us print nothing and exit 0, so Bob falls back to its normal prompt ("fail open"
 * to a human, never to an approval).
 */
import * as fs from "fs";
import { LOG_FILE, readRuntimeConfig } from "./config";
import { evaluateTool, PolicyConfig, ToolCall } from "./rules/policy";

interface HookEvent extends ToolCall {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_use_id?: string;
  decision?: string;
}

const MAX_LOG_BYTES = 2 * 1024 * 1024;

function log(entry: Record<string, unknown>) {
  try {
    try {
      if (fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + ".1");
    } catch {
      /* no log yet */
    }
    fs.appendFileSync(LOG_FILE, JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
  } catch {
    /* logging must never break the hook */
  }
}

async function readStdin(): Promise<string> {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

export async function handle(raw: string): Promise<{ stdout?: string; stderr?: string; exitCode: number }> {
  const ev: HookEvent = JSON.parse(raw);
  const cfg = readRuntimeConfig();
  if (!cfg.enabled) return { exitCode: 0 };
  const policy: PolicyConfig = { mode: cfg.mode, allowList: cfg.allowList, blockList: cfg.blockList };
  const result = evaluateTool(ev, policy);
  const summary = {
    event: ev.hook_event_name,
    tool: ev.tool_name,
    command: typeof ev.tool_input?.command === "string" ? ev.tool_input.command : undefined,
    path: typeof ev.tool_input?.path === "string" ? ev.tool_input.path : undefined,
    mode: cfg.mode,
    decision: result.decision,
    category: result.category,
    reason: result.reason,
    cwd: ev.cwd,
  };

  if (ev.hook_event_name === "PreToolUse") {
    // only the block list acts here; everything else waits for PermissionRequest
    if (result.decision === "deny") {
      if (cfg.log) log(summary);
      return { stderr: `Blocked by Bob Auto-Approve: ${result.reason}`, exitCode: 2 };
    }
    return { exitCode: 0 };
  }

  if (ev.hook_event_name === "PermissionRequest") {
    if (cfg.log) log(summary);
    if (result.decision === "ask") return { exitCode: 0 };
    const decision =
      result.decision === "allow"
        ? { behavior: "allow" }
        : { behavior: "deny", message: `Blocked by Bob Auto-Approve: ${result.reason}` };
    return {
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } }),
      exitCode: 0,
    };
  }

  if (ev.hook_event_name === "PermissionResolved" && cfg.log) {
    log({ event: "PermissionResolved", tool: ev.tool_name, command: summary.command, outcome: ev.decision });
  }
  return { exitCode: 0 };
}

if (require.main === module) {
  readStdin()
    .then(handle)
    .then((r) => {
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      process.exitCode = r.exitCode;
    })
    .catch((e) => {
      log({ event: "error", error: String(e?.stack ?? e) });
      process.exitCode = 0;
    });
}
