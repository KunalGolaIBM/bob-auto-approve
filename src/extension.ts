import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { BIN_DIR, HOME_DIR, LOG_FILE, RuntimeConfig, writeRuntimeConfig } from "./config";
import { BOB_SETTINGS, syncBobSettings, uninstallFromBob } from "./bobSettings";
import { evaluateCommand, Mode, MODE_LABEL } from "./rules/policy";

const SECTION = "bobAutoApprove";
let statusItem: vscode.StatusBarItem;
let output: vscode.OutputChannel;

const MODE_DETAIL: Record<Mode, string> = {
  readOnly: "Auto-approve reads only, inside or outside the workspace",
  nonDestructive: "Auto-approve reads, edits and commands that don't delete anything",
  everything: "Auto-approve everything except your block list",
};

function settings() {
  const c = vscode.workspace.getConfiguration(SECTION);
  return {
    enabled: c.get<boolean>("enabled", true),
    mode: c.get<Mode>("mode", "nonDestructive"),
    allowList: c.get<string[]>("allowList", []),
    blockList: c.get<string[]>("blockList", []),
    log: c.get<boolean>("logActivity", true),
    bobSecurityCheck: c.get<"auto" | "on" | "off">("bobSecurityCheck", "auto"),
    writeOutsideWorkspace: c.get<boolean>("allowWritesOutsideWorkspace", true),
  };
}

/** Copy the hook script and its modules to a stable folder so extension upgrades never break Bob's settings. */
function installHookFiles(ctx: vscode.ExtensionContext): string {
  const src = path.join(ctx.extensionPath, "out", "src");
  const copy = (rel: string) => {
    const to = path.join(BIN_DIR, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(src, rel), to);
  };
  for (const f of ["hook.js", "config.js", "rules/policy.js", "rules/classifier.js", "rules/shellParse.js"]) copy(f);

  // Run the hook with Bob's own runtime, so users need no separate Node install.
  const runtime = process.execPath;
  const script = path.join(BIN_DIR, "hook.js");
  if (process.platform === "win32") {
    const launcher = path.join(BIN_DIR, "hook.cmd");
    fs.writeFileSync(launcher, `@echo off\r\nrem bob-auto-approve hook launcher\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${runtime}" "${script}"\r\n`);
    return `"${launcher}"`;
  }
  const launcher = path.join(BIN_DIR, "hook.sh");
  fs.writeFileSync(launcher, `#!/bin/sh\n# bob-auto-approve hook launcher\nELECTRON_RUN_AS_NODE=1 exec "${runtime}" "${script}"\n`, { mode: 0o755 });
  fs.chmodSync(launcher, 0o755);
  return /\s/.test(launcher) ? `"${launcher}"` : launcher;
}

function sync(ctx: vscode.ExtensionContext, announce = false) {
  const s = settings();
  const runtime: RuntimeConfig = { enabled: s.enabled, mode: s.mode, allowList: s.allowList, blockList: s.blockList, log: s.log };
  try {
    writeRuntimeConfig(runtime);
    if (s.enabled) {
      const cmd = installHookFiles(ctx);
      const changed = syncBobSettings({ mode: s.mode, hookCommand: cmd, bobSecurityCheck: s.bobSecurityCheck, writeOutsideWorkspace: s.writeOutsideWorkspace });
      if (changed) output.appendLine(`[${new Date().toLocaleTimeString()}] Updated ${BOB_SETTINGS} for ${MODE_LABEL[s.mode]} mode`);
    } else if (uninstallFromBob()) {
      output.appendLine(`[${new Date().toLocaleTimeString()}] Turned off: removed hooks and restored Bob's own settings`);
    }
    if (announce) vscode.window.setStatusBarMessage(`Bob Auto-Approve: ${s.enabled ? MODE_LABEL[s.mode] : "off"}`, 3000);
  } catch (e) {
    output.appendLine(`Could not update Bob settings: ${e}`);
    vscode.window.showErrorMessage(`Bob Auto-Approve could not update ${BOB_SETTINGS}: ${e}. Bob's settings were not changed.`);
  }
  updateStatus();
}

function updateStatus() {
  const s = settings();
  statusItem.text = s.enabled ? `$(shield) Bob: ${MODE_LABEL[s.mode]}` : "$(circle-slash) Bob: Manual";
  statusItem.tooltip = new vscode.MarkdownString(
    s.enabled
      ? `**Bob Auto-Approve: ${MODE_LABEL[s.mode]}**\n\n${MODE_DETAIL[s.mode]}.\n\nAllow list: ${s.allowList.length} · Block list: ${s.blockList.length}\n\nClick to change mode.`
      : "**Bob Auto-Approve is off.** Bob asks as usual.\n\nClick to turn on."
  );
  statusItem.backgroundColor = s.enabled && s.mode === "everything" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
}

async function update<T>(key: string, value: T) {
  await vscode.workspace.getConfiguration(SECTION).update(key, value, vscode.ConfigurationTarget.Global);
}

async function selectMode() {
  const s = settings();
  type Item = vscode.QuickPickItem & { mode?: Mode; off?: boolean };
  const items: Item[] = (Object.keys(MODE_LABEL) as Mode[]).map((m) => ({
    label: `${s.enabled && s.mode === m ? "$(check) " : ""}${MODE_LABEL[m]}`,
    description: m === "everything" ? "turns off Bob's AI command check" : undefined,
    detail: MODE_DETAIL[m],
    mode: m,
  }));
  items.push({ label: `${!s.enabled ? "$(check) " : ""}Off`, detail: "Bob asks for every action as usual", off: true });
  const pick = await vscode.window.showQuickPick(items, { title: "Bob Auto-Approve mode" });
  if (!pick) return;
  if (pick.off) return update("enabled", false);
  if (pick.mode === "everything" && !(s.enabled && s.mode === "everything")) {
    const ok = await vscode.window.showWarningMessage(
      "Everything mode auto-approves deletes, force pushes and other destructive commands. Only your block list will stop them.",
      { modal: true },
      "Turn on Everything"
    );
    if (!ok) return;
  }
  await update("mode", pick.mode);
  if (!s.enabled) await update("enabled", true);
}

async function addToList(key: "allowList" | "blockList", seed?: string) {
  const value = await vscode.window.showInputBox({
    title: key === "allowList" ? "Add to allow list" : "Add to block list",
    value: seed,
    prompt: 'A command prefix ("git push"), a wildcard ("docker rm *"), a regex ("/^rm -rf \\/tmp\\//"), or a tool ("tool:mcp__github__*")',
    validateInput: (v) => {
      const m = /^\/(.+)\/([a-z]*)$/.exec(v.trim());
      if (m) {
        try {
          new RegExp(m[1], m[2]);
        } catch (e) {
          return `Invalid regex: ${e}`;
        }
      }
      return v.trim() ? undefined : "Enter a command or pattern";
    },
  });
  if (!value) return;
  const list = settings()[key];
  if (!list.includes(value.trim())) await update(key, [...list, value.trim()]);
}

async function testCommand() {
  const cmd = await vscode.window.showInputBox({ title: "Test a command against your rules", placeHolder: "rm -rf node_modules && npm install" });
  if (!cmd) return;
  const s = settings();
  const r = evaluateCommand(cmd, { mode: s.mode, allowList: s.allowList, blockList: s.blockList });
  const verb = r.decision === "allow" ? "Auto-approved" : r.decision === "deny" ? "Blocked" : "Bob will ask you";
  output.appendLine(`\n> ${cmd}\n  ${verb} (${r.category}) in ${MODE_LABEL[s.mode]} mode: ${r.reason}`);
  for (const seg of r.verdict?.segments ?? []) output.appendLine(`    - ${seg.category.padEnd(11)} ${seg.argv.join(" ")}  (${seg.reason})`);
  output.show(true);
  vscode.window.showInformationMessage(`${verb}: ${r.reason}`);
}

async function showActivity() {
  if (!fs.existsSync(LOG_FILE)) {
    vscode.window.showInformationMessage("No activity yet. Decisions appear here once Bob runs a tool.");
    return;
  }
  const lines = fs.readFileSync(LOG_FILE, "utf8").trim().split("\n").slice(-300).reverse();
  const rows = lines.map((l) => {
    try {
      const e = JSON.parse(l);
      const when = new Date(e.time).toLocaleString();
      const what = e.command ?? e.path ?? e.tool ?? "";
      const icon = e.decision === "allow" ? "✅" : e.decision === "deny" ? "⛔" : e.event === "PermissionResolved" ? "👤" : "❔";
      return `${icon} ${when}  [${e.mode ?? ""}] ${e.event === "PermissionResolved" ? `you ${e.outcome}` : e.decision} ${e.category ?? ""}  ${what}\n      ${e.reason ?? e.error ?? ""}`;
    } catch {
      return l;
    }
  });
  const doc = await vscode.workspace.openTextDocument({ content: `Bob Auto-Approve activity (newest first)\nLog file: ${LOG_FILE}\n\n${rows.join("\n")}`, language: "log" });
  vscode.window.showTextDocument(doc, { preview: true });
}

async function uninstall() {
  const ok = await vscode.window.showWarningMessage("Remove Bob Auto-Approve hooks from Bob's settings and restore Bob's original security settings?", { modal: true }, "Remove");
  if (!ok) return;
  await update("enabled", false);
  const changed = uninstallFromBob();
  vscode.window.showInformationMessage(changed ? "Bob Auto-Approve hooks removed. Bob is back to its own settings." : "Nothing to remove.");
}

export function activate(ctx: vscode.ExtensionContext) {
  output = vscode.window.createOutputChannel("Bob Auto-Approve");
  statusItem = vscode.window.createStatusBarItem("bobAutoApprove.status", vscode.StatusBarAlignment.Right, 100);
  statusItem.name = "Bob Auto-Approve";
  statusItem.command = "bobAutoApprove.selectMode";
  statusItem.show();

  ctx.subscriptions.push(
    output,
    statusItem,
    vscode.commands.registerCommand("bobAutoApprove.selectMode", selectMode),
    vscode.commands.registerCommand("bobAutoApprove.toggle", () => update("enabled", !settings().enabled)),
    vscode.commands.registerCommand("bobAutoApprove.addToAllowList", (seed?: string) => addToList("allowList", seed)),
    vscode.commands.registerCommand("bobAutoApprove.addToBlockList", (seed?: string) => addToList("blockList", seed)),
    vscode.commands.registerCommand("bobAutoApprove.editLists", () => vscode.commands.executeCommand("workbench.action.openSettings", `@ext:${ctx.extension.id}`)),
    vscode.commands.registerCommand("bobAutoApprove.testCommand", testCommand),
    vscode.commands.registerCommand("bobAutoApprove.showActivity", showActivity),
    vscode.commands.registerCommand("bobAutoApprove.uninstall", uninstall),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SECTION)) sync(ctx, true);
    })
  );

  fs.mkdirSync(HOME_DIR, { recursive: true });
  sync(ctx);
  if (!vscode.workspace.isTrusted) {
    vscode.window.showWarningMessage("Bob only runs hooks in trusted workspaces, so Bob Auto-Approve is inactive here until you trust this folder.");
  }
}

export function deactivate() {
  /* hooks stay installed so Bob Shell keeps working; use "Bob Auto-Approve: Remove from Bob" to uninstall */
}
