import { Category, classifyCommand, CommandVerdict, RANK } from "./classifier";

export type Mode = "readOnly" | "nonDestructive" | "everything";

export interface PolicyConfig {
  mode: Mode;
  /** commands that are always auto-approved, whatever the mode */
  allowList: string[];
  /** commands that are always refused, whatever the mode (wins over everything) */
  blockList: string[];
  /** treat MCP tool calls as this category (default "modify") */
  mcpCategory?: Category;
}

export type Decision = "allow" | "deny" | "ask";

export interface PolicyResult {
  decision: Decision;
  category: Category | "unknown";
  reason: string;
  /** the list entry that decided it, if any */
  matchedRule?: string;
  verdict?: CommandVerdict;
}

const MODE_LIMIT: Record<Mode, number> = { readOnly: RANK.read, nonDestructive: RANK.modify, everything: RANK.destructive };

export const MODE_LABEL: Record<Mode, string> = {
  readOnly: "Read-only",
  nonDestructive: "Non-destructive",
  everything: "Everything",
};

// ---------------------------------------------------------------------------
// List patterns
//
//   git push            token prefix, like Bob's own lists: matches "git push origin main"
//   npm run *           "*" matches any run of characters inside the pattern
//   /^rm -rf \/tmp\//    a JavaScript regular expression between slashes (flags allowed: /.../i)
// ---------------------------------------------------------------------------

export function compilePattern(p: string): (text: string) => boolean {
  const pat = p.trim();
  if (!pat) return () => false;
  const rx = /^\/(.+)\/([a-z]*)$/.exec(pat);
  if (rx) {
    try {
      const re = new RegExp(rx[1], rx[2]);
      return (t) => re.test(t);
    } catch {
      return () => false;
    }
  }
  const norm = (s: string) => s.trim().split(/\s+/).join(" ");
  if (pat.includes("*")) {
    const re = new RegExp("^" + norm(pat).split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "(\\s.*)?$");
    return (t) => re.test(norm(t));
  }
  const want = norm(pat).split(" ");
  return (t) => {
    const got = norm(t).split(" ");
    if (got.length < want.length) return false;
    // compare the program by base name so "/bin/rm" matches "rm"
    const prog = (s: string) => s.replace(/^.*\//, "");
    return want.every((w, i) => (i === 0 ? prog(got[i]) === prog(w) : got[i] === w));
  };
}

function firstMatch(list: string[], texts: string[]): string | undefined {
  for (const p of list) {
    const m = compilePattern(p);
    if (texts.some((t) => m(t))) return p;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Shell commands
// ---------------------------------------------------------------------------

export function evaluateCommand(cmdline: string, cfg: PolicyConfig): PolicyResult {
  const verdict = classifyCommand(cmdline);
  const segTexts = verdict.segments.map((s) => s.argv.join(" "));

  // 1. block list wins over everything; check each segment and the whole line
  const blocked = firstMatch(cfg.blockList, [...segTexts, cmdline]);
  if (blocked) {
    return { decision: "deny", category: verdict.category, reason: `matches block list entry "${blocked}"`, matchedRule: blocked, verdict };
  }

  // 2. unparseable input: only Everything mode lets it through
  if (verdict.unparseable) {
    return cfg.mode === "everything"
      ? { decision: "allow", category: "unknown", reason: "could not parse, allowed by Everything mode", verdict }
      : { decision: "ask", category: "unknown", reason: `could not parse safely (${verdict.problems.join("; ")})`, verdict };
  }

  // 3. pipe-to-shell and hidden text are judged on the whole line, not segments
  const lineLevel = verdict.reason.startsWith("pipes data into") || /hides/.test(verdict.reason);
  if (lineLevel && cfg.mode !== "everything") {
    const allowed = firstMatch(cfg.allowList, [cmdline]);
    if (allowed) return { decision: "allow", category: verdict.category, reason: `matches allow list entry "${allowed}"`, matchedRule: allowed, verdict };
    return { decision: "ask", category: verdict.category, reason: verdict.reason, verdict };
  }

  // 4. every segment must be either on the allow list or within the mode's limit
  const limit = MODE_LIMIT[cfg.mode];
  let allowRule: string | undefined;
  for (const seg of verdict.segments) {
    const text = seg.argv.join(" ");
    const allowed = firstMatch(cfg.allowList, [text]);
    if (allowed) {
      allowRule ??= allowed;
      continue;
    }
    if (RANK[seg.category] > limit) {
      return {
        decision: "ask",
        category: verdict.category,
        reason: `${seg.category} command not allowed in ${MODE_LABEL[cfg.mode]} mode: ${seg.reason}`,
        verdict,
      };
    }
  }
  return {
    decision: "allow",
    category: verdict.category,
    reason: allowRule ? `allowed (allow list "${allowRule}"); ${verdict.reason}` : `${verdict.category} command allowed in ${MODE_LABEL[cfg.mode]} mode: ${verdict.reason}`,
    matchedRule: allowRule,
    verdict,
  };
}

// ---------------------------------------------------------------------------
// Bob tool calls
// ---------------------------------------------------------------------------

/** Bob 2.3 tool names, grouped by what they can do. Unknown tools are treated as "modify". */
const READ_TOOLS = /^(read_file|glob|grep|read_files|list_files|search_files|list_code_definition_names|codebase_search|fetch_instructions|access_mcp_resource|read_.*|list_.*|search_.*|get_.*)$/;
const WORKFLOW_TOOLS = /^(update_todo_list|switch_mode|new_task|attempt_completion|ask_followup_question|use_skill|skill|subagent|run_subagent|todo.*)$/;
const DELETE_TOOLS = /^(delete_file|delete_files|remove_file|delete_.*|remove_.*)$/;
const COMMAND_TOOLS = /^(execute_command|run_command|terminal)$/;

export interface ToolCall {
  tool_name: string;
  tool_input?: Record<string, unknown>;
}

export function evaluateTool(call: ToolCall, cfg: PolicyConfig): PolicyResult {
  const name = call.tool_name ?? "";
  const input = call.tool_input ?? {};

  if (COMMAND_TOOLS.test(name)) {
    const cmd = typeof input.command === "string" ? input.command : "";
    if (!cmd) return { decision: "ask", category: "unknown", reason: "command tool without a command" };
    return evaluateCommand(cmd, cfg);
  }

  // block and allow lists can also name tools, e.g. "tool:mcp__github__delete_repo"
  const toolText = `tool:${name}`;
  const blocked = firstMatch(cfg.blockList, [toolText]);
  if (blocked) return { decision: "deny", category: "unknown", reason: `tool matches block list entry "${blocked}"`, matchedRule: blocked };
  const allowed = firstMatch(cfg.allowList, [toolText]);
  if (allowed) return { decision: "allow", category: "unknown", reason: `tool matches allow list entry "${allowed}"`, matchedRule: allowed };

  let category: Category;
  if (WORKFLOW_TOOLS.test(name)) category = "read";
  else if (DELETE_TOOLS.test(name)) category = "destructive";
  else if (name.startsWith("mcp__") || name === "use_mcp_tool") {
    const inner = String(input.tool_name ?? name);
    category = /(^|[_-])(delete|remove|drop|destroy|purge|wipe|rm)([_-]|$)/i.test(inner) ? "destructive" : /(^|[_-])(get|list|read|search|fetch|query|describe|show|view)([_-]|$)/i.test(inner) ? "read" : cfg.mcpCategory ?? "modify";
  } else if (READ_TOOLS.test(name)) category = "read";
  else category = "modify"; // write_to_file, apply_diff, insert_content, search_and_replace, ...

  return RANK[category] <= MODE_LIMIT[cfg.mode]
    ? { decision: "allow", category, reason: `${category} tool ${name} allowed in ${MODE_LABEL[cfg.mode]} mode` }
    : { decision: "ask", category, reason: `${category} tool ${name} not allowed in ${MODE_LABEL[cfg.mode]} mode` };
}
