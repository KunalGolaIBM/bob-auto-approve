import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyPatch, removePatch } from "../src/bobSettings";

const REAL_BOB_SETTINGS = {
  approval: {
    outsideWorkspaceAllowed: true,
    allowed_permissions: ["read", "mcp", "skill", "todo"],
    allowedExecutors: [{ toolId: "execute_command", approvedCommands: ["cat", "git status", "rm"], deniedCommands: [] }],
    forbiddenApprovalGroups: [],
  },
  hooks: { PreToolUse: [{ matcher: "^execute_command$", hooks: [{ type: "command", command: "node .bob/hooks/mine.mjs" }] }] },
  chat: { something: 1 },
};
const opts = { mode: "nonDestructive" as const, hookCommand: "/home/u/.bob-auto-approve/bin/hook.sh", bobSecurityCheck: "auto" as const, writeOutsideWorkspace: true };

test("patch keeps the user's own hooks and settings", () => {
  const { settings } = applyPatch(REAL_BOB_SETTINGS, opts, {});
  assert.equal(settings.hooks.PreToolUse.length, 2);
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, "node .bob/hooks/mine.mjs");
  assert.equal(settings.hooks.PermissionRequest.length, 1);
  assert.deepEqual(settings.chat, { something: 1 });
  assert.deepEqual(settings.approval.allowedExecutors, REAL_BOB_SETTINGS.approval.allowedExecutors);
  assert.equal(settings.isCommandSecurityEnabled, true);
  const read = settings.approval.permissionOptions.find((o: { groupId: string }) => o.groupId === "read");
  assert.equal(read.enableOutsideWorkspace, true);
});

test("patching twice does not duplicate our hooks", () => {
  const a = applyPatch(REAL_BOB_SETTINGS, opts, {});
  const b = applyPatch(a.settings, { ...opts, mode: "everything" }, a.state);
  assert.equal(b.settings.hooks.PermissionRequest.length, 1);
  assert.equal(b.settings.hooks.PreToolUse.length, 2);
  assert.equal(b.settings.isCommandSecurityEnabled, false);
});

test("remove restores the original settings exactly", () => {
  const a = applyPatch(REAL_BOB_SETTINGS, { ...opts, mode: "everything" }, {});
  const restored = removePatch(a.settings, a.state);
  assert.deepEqual(restored, REAL_BOB_SETTINGS);
});

// ---------------------------------------------------------------------------
// Run the real hook script the way Bob does: JSON on stdin, read stdout and exit code.
// ---------------------------------------------------------------------------
const hookJs = path.join(__dirname, "..", "src", "hook.js");

function runHook(home: string, ev: object) {
  const r = spawnSync(process.execPath, [hookJs], { input: JSON.stringify(ev), env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function withConfig(cfg: object) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baa-"));
  fs.mkdirSync(path.join(home, ".bob-auto-approve"));
  fs.writeFileSync(path.join(home, ".bob-auto-approve", "config.json"), JSON.stringify(cfg));
  return home;
}

const ev = (event: string, command: string) => ({ session_id: "t", cwd: "/w", hook_event_name: event, tool_name: "execute_command", tool_input: { command }, tool_use_id: "x" });

test("hook allows a safe command on PermissionRequest", () => {
  const home = withConfig({ enabled: true, mode: "nonDestructive", allowList: [], blockList: [] });
  const r = runHook(home, ev("PermissionRequest", "npm install && npm test"));
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  assert.match(fs.readFileSync(path.join(home, ".bob-auto-approve", "activity.log"), "utf8"), /npm install/);
});

test("hook stays silent (Bob asks) for a delete in non-destructive mode", () => {
  const home = withConfig({ enabled: true, mode: "nonDestructive", allowList: [], blockList: [] });
  const r = runHook(home, ev("PermissionRequest", "rm -rf dist"));
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
});

test("hook blocks block-list commands on PreToolUse with exit 2", () => {
  const home = withConfig({ enabled: true, mode: "everything", allowList: [], blockList: ["git push --force"] });
  const r = runHook(home, ev("PreToolUse", "git push --force origin main"));
  assert.equal(r.code, 2);
  assert.match(r.err, /block list/);
  assert.equal(runHook(home, ev("PreToolUse", "git push origin main")).code, 0);
});

test("hook does nothing when disabled, and fails open on bad input", () => {
  const home = withConfig({ enabled: false, mode: "everything" });
  assert.equal(runHook(home, ev("PermissionRequest", "rm -rf /")).out, "");
  const bad = spawnSync(process.execPath, [hookJs], { input: "not json", env: { ...process.env, HOME: home }, encoding: "utf8" });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, "");
});
