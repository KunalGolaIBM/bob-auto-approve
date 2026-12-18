/**
 * A small, dependency-free POSIX-ish shell parser.
 *
 * It is not a full shell. Its job is to find every simple command a command
 * line would run, so the classifier can judge each one. It understands:
 *   - quoting ('...', "...", $'...') and backslash escapes
 *   - control operators: |  |&  ||  &&  ;  &  newline
 *   - redirections: > >> >| < << <<< <> &> &>> 2> 2>> 2>&1 N>&M
 *   - command substitution $(...) and `...` (also inside double quotes)
 *   - process substitution <(...) and >(...)
 *   - subshells ( ... ) and groups { ...; }
 *
 * Anything it cannot make sense of sets `unparseable`, and callers must treat
 * that as "needs a human".
 */

export interface Redirect {
  op: string; // e.g. ">", ">>", "<", "2>", "&>", "<<", "<<<"
  target: string; // file name or fd ("&1"), or heredoc delimiter
}

export interface SimpleCommand {
  /** argv after removing leading VAR=value assignments */
  argv: string[];
  /** leading VAR=value assignments */
  assignments: string[];
  redirects: Redirect[];
  /** original text of this segment, for logs */
  text: string;
}

export interface ParseResult {
  commands: SimpleCommand[];
  /** true when the input could not be parsed safely */
  unparseable: boolean;
  /** human-readable reasons when unparseable */
  problems: string[];
}

const MAX_DEPTH = 8;

type Tok =
  | { t: "word"; v: string; raw: string }
  | { t: "op"; v: string }
  | { t: "redir"; v: string };

interface LexOut {
  toks: Tok[];
  /** inner command strings from $(), ``, <(), >() found while lexing */
  substitutions: string[];
  problems: string[];
}

const REDIR_OPS = ["&>>", ">>|", "<<<", "<<-", "&>", ">>", ">|", "<<", "<>", ">&", "<&", ">", "<"];
const CTRL_OPS = ["|&", "||", "&&", ";;", "|", ";", "&", "\n"];

/** Read a balanced $( ... ) body starting after "$(". Returns [body, nextIndex]. */
function readParenBody(s: string, i: number): [string, number] | null {
  let depth = 1;
  let j = i;
  while (j < s.length) {
    const c = s[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "'") {
      const k = s.indexOf("'", j + 1);
      if (k < 0) return null;
      j = k + 1;
      continue;
    }
    if (c === '"') {
      // skip a double-quoted string, honouring escapes
      j++;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      if (j >= s.length) return null;
      j++;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return [s.slice(i, j), j + 1];
    }
    j++;
  }
  return null;
}

function lex(s: string): LexOut {
  const toks: Tok[] = [];
  const substitutions: string[] = [];
  const problems: string[] = [];
  let i = 0;
  let word = "";
  let raw = "";
  let inWord = false;

  const flush = () => {
    if (inWord) {
      toks.push({ t: "word", v: word, raw });
      word = "";
      raw = "";
      inWord = false;
    }
  };

  while (i < s.length) {
    const c = s[i];

    // comments start only at a word boundary
    if (c === "#" && !inWord) {
      const nl = s.indexOf("\n", i);
      i = nl < 0 ? s.length : nl;
      continue;
    }

    if (c === " " || c === "\t" || c === "\r") {
      flush();
      i++;
      continue;
    }

    if (c === "\\") {
      if (s[i + 1] === "\n") {
        i += 2; // line continuation
        continue;
      }
      word += s[i + 1] ?? "";
      raw += s.slice(i, i + 2);
      inWord = true;
      i += 2;
      continue;
    }

    if (c === "'") {
      const k = s.indexOf("'", i + 1);
      if (k < 0) {
        problems.push("unterminated single quote");
        return { toks, substitutions, problems };
      }
      word += s.slice(i + 1, k);
      raw += s.slice(i, k + 1);
      inWord = true;
      i = k + 1;
      continue;
    }

    if (c === "$" && s[i + 1] === "'") {
      // ANSI-C quoting; decode only the simple escapes, flag the rest
      let j = i + 2;
      let out = "";
      while (j < s.length && s[j] !== "'") {
        if (s[j] === "\\") {
          const e = s[j + 1];
          const map: Record<string, string> = { n: "\n", t: "\t", "\\": "\\", "'": "'", '"': '"' };
          if (e in map) out += map[e];
          else {
            problems.push("ANSI-C escape sequence hides characters");
            out += e;
          }
          j += 2;
        } else out += s[j++];
      }
      if (j >= s.length) {
        problems.push("unterminated $' quote");
        return { toks, substitutions, problems };
      }
      word += out;
      raw += s.slice(i, j + 1);
      inWord = true;
      i = j + 1;
      continue;
    }

    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "\\" && j + 1 < s.length) {
          const e = s[j + 1];
          word += "$`\"\\\n".includes(e) ? (e === "\n" ? "" : e) : "\\" + e;
          j += 2;
          continue;
        }
        if (s[j] === "$" && s[j + 1] === "(" && s[j + 2] !== "(") {
          const body = readParenBody(s, j + 2);
          if (!body) {
            problems.push("unterminated $( in double quotes");
            return { toks, substitutions, problems };
          }
          substitutions.push(body[0]);
          word += "$(…)";
          j = body[1];
          continue;
        }
        if (s[j] === "`") {
          const k = s.indexOf("`", j + 1);
          if (k < 0) {
            problems.push("unterminated backtick");
            return { toks, substitutions, problems };
          }
          substitutions.push(s.slice(j + 1, k));
          word += "`…`";
          j = k + 1;
          continue;
        }
        word += s[j++];
      }
      if (j >= s.length) {
        problems.push("unterminated double quote");
        return { toks, substitutions, problems };
      }
      raw += s.slice(i, j + 1);
      inWord = true;
      i = j + 1;
      continue;
    }

    // $(( arithmetic )) is harmless text; $( command ) is a substitution
    if (c === "$" && s[i + 1] === "(") {
      if (s[i + 2] === "(") {
        const end = s.indexOf("))", i + 3);
        if (end < 0) {
          problems.push("unterminated arithmetic expansion");
          return { toks, substitutions, problems };
        }
        word += s.slice(i, end + 2);
        raw += s.slice(i, end + 2);
        inWord = true;
        i = end + 2;
        continue;
      }
      const body = readParenBody(s, i + 2);
      if (!body) {
        problems.push("unterminated $(");
        return { toks, substitutions, problems };
      }
      substitutions.push(body[0]);
      word += "$(…)";
      raw += s.slice(i, body[1]);
      inWord = true;
      i = body[1];
      continue;
    }

    if (c === "`") {
      const k = s.indexOf("`", i + 1);
      if (k < 0) {
        problems.push("unterminated backtick");
        return { toks, substitutions, problems };
      }
      substitutions.push(s.slice(i + 1, k));
      word += "`…`";
      raw += s.slice(i, k + 1);
      inWord = true;
      i = k + 1;
      continue;
    }

    // process substitution <( ... ) / >( ... )
    if ((c === "<" || c === ">") && s[i + 1] === "(" && !inWord) {
      const body = readParenBody(s, i + 2);
      if (!body) {
        problems.push("unterminated process substitution");
        return { toks, substitutions, problems };
      }
      substitutions.push(body[0]);
      // an output process substitution >(cmd) receives data, so it is a command too
      toks.push({ t: "word", v: c + "(…)", raw: s.slice(i, body[1]) });
      i = body[1];
      continue;
    }

    // fd-prefixed redirections like 2> or 1>> : only when the word so far is digits
    if ((c === ">" || c === "<") && inWord && /^\d+$/.test(raw)) {
      const op = REDIR_OPS.find((o) => s.startsWith(o, i))!;
      toks.push({ t: "redir", v: raw + op });
      word = "";
      raw = "";
      inWord = false;
      i += op.length;
      continue;
    }

    const redir = REDIR_OPS.find((o) => s.startsWith(o, i));
    if (redir) {
      flush();
      toks.push({ t: "redir", v: redir });
      i += redir.length;
      continue;
    }

    const ctrl = CTRL_OPS.find((o) => s.startsWith(o, i));
    if (ctrl) {
      flush();
      toks.push({ t: "op", v: ctrl });
      i += ctrl.length;
      continue;
    }

    if ((c === "(" || c === ")") && !inWord) {
      toks.push({ t: "op", v: c });
      i++;
      continue;
    }

    // variable indirection / parameter transformations that hide text
    if (c === "$" && s[i + 1] === "{") {
      const end = s.indexOf("}", i + 2);
      if (end < 0) {
        problems.push("unterminated ${");
        return { toks, substitutions, problems };
      }
      const inner = s.slice(i + 2, end);
      if (/^!/.test(inner) || /@[PQEAa]$/.test(inner)) problems.push("parameter expansion that hides text");
      word += s.slice(i, end + 1);
      raw += s.slice(i, end + 1);
      inWord = true;
      i = end + 1;
      continue;
    }

    word += c;
    raw += c;
    inWord = true;
    i++;
  }
  flush();
  return { toks, substitutions, problems };
}

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "in", "case", "esac", "function", "!", "{", "}", "[[", "]]", "time", "select"]);

function splitCommands(toks: Tok[], text: string): { cmds: SimpleCommand[]; heredocs: string[]; problems: string[] } {
  const cmds: SimpleCommand[] = [];
  const heredocs: string[] = [];
  const problems: string[] = [];
  let cur: SimpleCommand = { argv: [], assignments: [], redirects: [], text: "" };
  const parts: string[] = [];

  const push = () => {
    if (cur.argv.length || cur.redirects.length || cur.assignments.length) {
      cur.text = parts.join(" ");
      cmds.push(cur);
    }
    cur = { argv: [], assignments: [], redirects: [], text: "" };
    parts.length = 0;
  };

  let forHeader = false; // inside "for x in a b c" the words are data, not a command
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k];
    if (tk.t === "op") {
      if (tk.v === "\n" || tk.v === ";") forHeader = false;
      push();
      continue;
    }
    if (tk.t === "redir") {
      const next = toks[k + 1];
      if (!next || next.t !== "word") {
        problems.push(`redirection ${tk.v} without a target`);
        continue;
      }
      cur.redirects.push({ op: tk.v, target: next.v });
      parts.push(tk.v + next.raw);
      if (tk.v === "<<" || tk.v === "<<-") heredocs.push(next.v);
      k++;
      continue;
    }
    // word
    if (forHeader) continue;
    if (cur.argv.length === 0 && KEYWORDS.has(tk.v)) {
      if (tk.v === "for" || tk.v === "select" || tk.v === "case") forHeader = true;
      continue;
    }
    if (cur.argv.length === 0 && ASSIGN_RE.test(tk.v)) {
      cur.assignments.push(tk.v);
      parts.push(tk.raw);
      continue;
    }
    cur.argv.push(tk.v);
    parts.push(tk.raw);
  }
  push();
  void text;
  return { cmds, heredocs, problems };
}

/** Remove heredoc bodies so they are not parsed as commands. Returns [stripped, bodies]. */
function stripHeredocs(s: string): [string, string[]] {
  const bodies: string[] = [];
  const re = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g;
  let out = s;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = re.exec(out)) && guard++ < 20) {
    const delim = m[3];
    const lineEnd = out.indexOf("\n", m.index);
    if (lineEnd < 0) break;
    const endRe = new RegExp(`\\n[\\t ]*${delim}[\\t ]*(\\n|$)`);
    const rest = out.slice(lineEnd);
    const em = endRe.exec(rest);
    if (!em) break;
    bodies.push(rest.slice(1, em.index));
    out = out.slice(0, lineEnd) + rest.slice(em.index + em[0].length - (em[1] ? 1 : 0));
    re.lastIndex = m.index + m[0].length;
  }
  return [out, bodies];
}

export function parseShell(input: string, depth = 0): ParseResult {
  if (depth > MAX_DEPTH) return { commands: [], unparseable: true, problems: ["nesting too deep"] };
  const [stripped] = stripHeredocs(input);
  const lx = lex(stripped);
  const problems = [...lx.problems];
  const sp = splitCommands(lx.toks, stripped);
  problems.push(...sp.problems);
  const commands = [...sp.cmds];
  let unparseable = lx.problems.some((p) => p.startsWith("unterminated"));

  for (const sub of lx.substitutions) {
    const r = parseShell(sub, depth + 1);
    commands.push(...r.commands);
    problems.push(...r.problems);
    unparseable ||= r.unparseable;
  }
  return { commands, unparseable, problems };
}
