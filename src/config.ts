import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Mode, PolicyConfig } from "./rules/policy";

/** Where the extension keeps its own files. Shared by the extension and the hook script. */
export const HOME_DIR = path.join(os.homedir(), ".bob-auto-approve");
export const CONFIG_FILE = path.join(HOME_DIR, "config.json");
export const LOG_FILE = path.join(HOME_DIR, "activity.log");
export const BIN_DIR = path.join(HOME_DIR, "bin");
export const STATE_FILE = path.join(HOME_DIR, "state.json");

export interface RuntimeConfig extends PolicyConfig {
  enabled: boolean;
  /** log every decision to activity.log */
  log: boolean;
}

export const DEFAULT_CONFIG: RuntimeConfig = {
  enabled: true,
  mode: "nonDestructive",
  allowList: [],
  blockList: [],
  log: true,
};

export function readRuntimeConfig(): RuntimeConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    const mode: Mode = ["readOnly", "nonDestructive", "everything"].includes(raw.mode) ? raw.mode : DEFAULT_CONFIG.mode;
    return {
      enabled: raw.enabled !== false,
      mode,
      allowList: Array.isArray(raw.allowList) ? raw.allowList.filter((x: unknown) => typeof x === "string") : [],
      blockList: Array.isArray(raw.blockList) ? raw.blockList.filter((x: unknown) => typeof x === "string") : [],
      log: raw.log !== false,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

/** Atomic write so the hook never reads a half-written file. */
export function writeJsonAtomic(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function writeRuntimeConfig(cfg: RuntimeConfig) {
  writeJsonAtomic(CONFIG_FILE, cfg);
}
