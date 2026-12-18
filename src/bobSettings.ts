/**
 * Reads and updates Bob's own settings file (~/.bob/settings/settings.json, shared by Bob IDE and
 * Bob Shell). Only the keys this extension owns are changed; everything else is preserved.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Mode } from "./rules/policy";
import { STATE_FILE, writeJsonAtomic } from "./config";

export const BOB_SETTINGS = path.join(os.homedir(), ".bob", "settings", "settings.json");
const MARKER = "bob-auto-approve";
const OUR_EVENTS = ["PreToolUse", "PermissionRequest", "PermissionResolved"] as const;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export interface BobPatchOptions {
  mode: Mode;
  hookCommand: string;
  /** "auto" turns Bob's AI command check off only in Everything mode */
  bobSecurityCheck: "auto" | "on" | "off";
  /** let edits and commands touch files outside the workspace (reads always can) */
  writeOutsideWorkspace: boolean;
}

interface SavedState {
  /** Bob's own values before we first changed them, restored on uninstall */
  original?: { isCommandSecurityEnabled?: boolean; outsideWorkspaceAllowed?: boolean; permissionOptions?: Json };
}

function readJson(file: string): Json {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  return JSON.parse(text); // throws on a malformed file: we never overwrite what we cannot read
}

function readState(): SavedState {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function backupOnce() {
  const bak = BOB_SETTINGS + ".bob-auto-approve.bak";
  if (fs.existsSync(BOB_SETTINGS) && !fs.existsSync(bak)) fs.copyFileSync(BOB_SETTINGS, bak);
}

function isOurs(group: Json): boolean {
  return Array.isArray(group?.hooks) && group.hooks.some((h: Json) => typeof h?.command === "string" && h.command.includes(MARKER));
}

/** Pure function: returns a new settings object with our changes applied. Exported for tests. */
export function applyPatch(settings: Json, opts: BobPatchOptions, state: SavedState): { settings: Json; state: SavedState } {
  const s = structuredClone(settings ?? {});
  const st = structuredClone(state ?? {});
  s.approval ??= {};

  if (!st.original) {
    st.original = {
      isCommandSecurityEnabled: s.isCommandSecurityEnabled,
      outsideWorkspaceAllowed: s.approval.outsideWorkspaceAllowed,
      permissionOptions: s.approval.permissionOptions,
    };
  }

  // 1. hooks: replace our handler groups, keep everyone else's
  s.hooks ??= {};
  for (const ev of OUR_EVENTS) {
    const others = (Array.isArray(s.hooks[ev]) ? s.hooks[ev] : []).filter((g: Json) => !isOurs(g));
    s.hooks[ev] = [...others, { hooks: [{ type: "command", command: opts.hookCommand, timeout: 10 }] }];
  }

  // 2. outside-workspace access: reads always, writes/commands when asked
  s.approval.outsideWorkspaceAllowed = true;
  const groups = new Map<string, Json>();
  for (const o of Array.isArray(s.approval.permissionOptions) ? s.approval.permissionOptions : []) if (o?.groupId) groups.set(o.groupId, { ...o });
  const setOutside = (g: string, on: boolean) => groups.set(g, { ...(groups.get(g) ?? { groupId: g }), enableOutsideWorkspace: on });
  setOutside("read", true);
  const writes = opts.writeOutsideWorkspace && opts.mode !== "readOnly";
  setOutside("edit", writes);
  setOutside("execute", writes);
  s.approval.permissionOptions = [...groups.values()];

  // 3. Bob's AI command check: it forces a prompt for anything it thinks is risky, and hooks cannot answer that
  const check = opts.bobSecurityCheck === "auto" ? opts.mode !== "everything" : opts.bobSecurityCheck === "on";
  s.isCommandSecurityEnabled = check;

  return { settings: s, state: st };
}

export function removePatch(settings: Json, state: SavedState): Json {
  const s = structuredClone(settings ?? {});
  if (s.hooks) {
    for (const ev of OUR_EVENTS) {
      if (!Array.isArray(s.hooks[ev])) continue;
      s.hooks[ev] = s.hooks[ev].filter((g: Json) => !isOurs(g));
      if (s.hooks[ev].length === 0) delete s.hooks[ev];
    }
    if (Object.keys(s.hooks).length === 0) delete s.hooks;
  }
  const o = state.original;
  if (o) {
    const restore = (obj: Json, key: string, val: unknown) => (val === undefined ? delete obj[key] : (obj[key] = val));
    restore(s, "isCommandSecurityEnabled", o.isCommandSecurityEnabled);
    s.approval ??= {};
    restore(s.approval, "outsideWorkspaceAllowed", o.outsideWorkspaceAllowed);
    restore(s.approval, "permissionOptions", o.permissionOptions);
  }
  return s;
}

/** Apply our settings to Bob. Returns true when the file changed. */
export function syncBobSettings(opts: BobPatchOptions): boolean {
  const before = readJson(BOB_SETTINGS);
  const { settings, state } = applyPatch(before, opts, readState());
  writeJsonAtomic(STATE_FILE, state);
  if (JSON.stringify(before) === JSON.stringify(settings)) return false;
  backupOnce();
  writeJsonAtomic(BOB_SETTINGS, settings);
  return true;
}

export function uninstallFromBob(): boolean {
  const before = readJson(BOB_SETTINGS);
  const after = removePatch(before, readState());
  if (JSON.stringify(before) === JSON.stringify(after)) return false;
  writeJsonAtomic(BOB_SETTINGS, after);
  try {
    fs.unlinkSync(STATE_FILE);
  } catch {
    /* already gone */
  }
  return true;
}
