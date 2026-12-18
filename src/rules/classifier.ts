import { parseShell, SimpleCommand } from "./shellParse";

/**
 * read        : only looks at things (ls, cat, git status, kubectl get)
 * modify      : creates or changes things but does not remove them (npm install, mkdir, git commit)
 * destructive : deletes, wipes, force-overwrites history, or runs code it cannot inspect
 *               (rm, git reset --hard, DROP TABLE, curl ... | sh)
 */
export type Category = "read" | "modify" | "destructive";

export const RANK: Record<Category, number> = { read: 0, modify: 1, destructive: 2 };
export const maxCat = (a: Category, b: Category): Category => (RANK[a] >= RANK[b] ? a : b);

export interface Verdict {
  category: Category;
  /** true when we did not recognise the program and fell back to a default */
  unknown?: boolean;
  reason: string;
}

export interface SegmentVerdict extends Verdict {
  text: string;
  argv: string[];
}

export interface CommandVerdict {
  category: Category;
  segments: SegmentVerdict[];
  unparseable: boolean;
  problems: string[];
  reason: string;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const READ_ONLY = new Set([
  "ls", "ll", "la", "dir", "cat", "bat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "fd", "wc", "uniq", "cut", "tr", "diff", "cmp", "comm", "file", "stat", "du", "df", "pwd", "echo", "printf", "which",
  "whereis", "type", "whoami", "id", "groups", "uname", "hostname", "date", "cal", "printenv", "ps", "pgrep", "uptime", "free",
  "vm_stat", "tree", "realpath", "dirname", "basename", "readlink", "md5", "md5sum", "sha1sum", "sha256sum", "sha512sum",
  "shasum", "cksum", "xxd", "hexdump", "od", "strings", "column", "nl", "fold", "fmt", "paste", "join", "expand", "rev",
  "tac", "man", "help", "info", "history", "true", "false", "test", "[", "sleep", "lsof", "netstat", "ss", "ifconfig",
  "ping", "dig", "nslookup", "host", "traceroute", "whois", "cd", "pushd", "popd", "export", "unset", "set", "alias",
  "local", "declare", "read", "wait", "jobs", "seq", "yes", "base64", "jq", "nproc", "arch", "sw_vers", "system_profiler",
  "locale", "tput", "clear", "getconf", "mdfind", "mdls", "sysctl", "lscpu", "lsblk", "lsusb", "env", "zcat", "zgrep",
  "zless", "gzcat", "bzcat", "xzcat", "otool", "nm", "ldd", "objdump", "codesign", "spctl", "pbpaste",
  "security", "defaults", "launchctl", "brew", "npm", "yarn", "pnpm", "pip", "pip3", "git", "docker", "kubectl", "oc",
]);
// note: the last few names are only read-only for some subcommands; they are handled
// by dedicated rules below before this table is consulted.

const DELETE_PROGRAMS = new Set(["rm", "rmdir", "unlink", "shred", "srm", "trash", "wipefs", "fdisk", "diskutil", "format"]);
const POWER_PROGRAMS = new Set(["shutdown", "reboot", "halt", "poweroff", "init"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);
const INTERPRETERS = new Set(["python", "python3", "node", "ruby", "perl", "php", "deno", "bun"]);

const DESTRUCTIVE_SQL = /\b(drop\s+(table|database|schema|index|view|user|tablespace)|truncate(\s+table)?\s+\w|delete\s+from\b|alter\s+table\s+\S+\s+drop\b)/i;
const DESTRUCTIVE_VERB = /(^|[-_])(delete|rm|remove|destroy|purge|terminate|uninstall|drop|prune|wipe|erase|nuke|del|rb|rmi|deregister)([-_]|$)/i;
const READ_VERB = /^(get|list|ls|describe|show|view|info|status|logs?|inspect|search|top|version|explain|cat|diff|whoami|config-view|history|outdated|audit|why|query|lookup|check|help)$/i;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const base = (p: string) => p.replace(/^.*\//, "");
const hasFlag = (argv: string[], ...flags: string[]) =>
  argv.some((a) => flags.includes(a) || flags.some((f) => /^-[A-Za-z]$/.test(f) && /^-[A-Za-z]+$/.test(a) && !a.startsWith("--") && a.includes(f[1])));
const firstNonFlag = (argv: string[], from = 1) => {
  for (let i = from; i < argv.length; i++) if (!argv[i].startsWith("-")) return { v: argv[i], i };
  return undefined;
};
const isVersionOrHelp = (argv: string[]) =>
  argv.length === 2 && ["--version", "-v", "-V", "--help", "-h", "version", "help"].includes(argv[1]);

const R = (reason: string): Verdict => ({ category: "read", reason });
const M = (reason: string): Verdict => ({ category: "modify", reason });
const D = (reason: string): Verdict => ({ category: "destructive", reason });

/** Classify a nested command line (bash -c "...", xargs rm, find -exec ...) */
function nested(cmdline: string, depth: number): Verdict {
  const v = classifyCommand(cmdline, depth + 1);
  if (v.unparseable) return D("runs a nested command we could not parse");
  return { category: v.category, reason: v.reason };
}
function nestedArgv(argv: string[], depth: number): Verdict {
  if (argv.length === 0) return M("wrapper with no command");
  return classifySimple({ argv, assignments: [], redirects: [], text: argv.join(" ") }, depth + 1);
}

// ---------------------------------------------------------------------------
// Program-specific rules
// ---------------------------------------------------------------------------

function gitRule(argv: string[]): Verdict {
  // skip global options like -C dir, -c k=v, --no-pager
  let i = 1;
  while (i < argv.length && argv[i].startsWith("-")) i += ["-C", "-c", "--git-dir", "--work-tree"].includes(argv[i]) ? 2 : 1;
  const sub = argv[i];
  const rest = argv.slice(i + 1);
  if (!sub) return R("git");
  switch (sub) {
    case "status": case "log": case "diff": case "show": case "rev-parse": case "ls-files": case "ls-tree": case "blame":
    case "describe": case "shortlog": case "grep": case "cat-file": case "rev-list": case "merge-base": case "show-ref":
    case "whatchanged": case "count-objects": case "check-ignore": case "help": case "version": case "var": case "name-rev":
      return R(`git ${sub}`);
    case "branch":
      if (hasFlag(rest, "-d", "-D", "--delete")) return D("git branch delete");
      if (hasFlag(rest, "-m", "-M", "-c", "-C", "--move", "--copy", "-u", "--set-upstream-to") || firstNonFlag(rest, 0)) return M("git branch create/rename");
      return R("git branch list");
    case "tag":
      if (hasFlag(rest, "-d", "--delete")) return D("git tag delete");
      return rest.length === 0 || hasFlag(rest, "-l", "--list") ? R("git tag list") : M("git tag create");
    case "remote":
      if (["remove", "rm", "prune"].includes(rest[0])) return D(`git remote ${rest[0]}`);
      return !rest[0] || rest[0] === "-v" || rest[0] === "show" || rest[0] === "get-url" ? R("git remote show") : M("git remote change");
    case "stash":
      if (["drop", "clear"].includes(rest[0])) return D(`git stash ${rest[0]}`);
      return ["list", "show"].includes(rest[0]) ? R(`git stash ${rest[0]}`) : M("git stash");
    case "config":
      if (hasFlag(rest, "--unset", "--unset-all", "--remove-section")) return M("git config unset");
      return hasFlag(rest, "--get", "--get-all", "--list", "-l", "--get-regexp") || rest.filter((a) => !a.startsWith("-")).length <= 1
        ? R("git config read") : M("git config write");
    case "reset":
      return hasFlag(rest, "--hard", "--merge", "--keep") ? D("git reset --hard discards work") : M("git reset");
    case "clean":
      return hasFlag(rest, "-n", "--dry-run") ? R("git clean dry run") : D("git clean deletes untracked files");
    case "push":
      if (hasFlag(rest, "-f", "--force", "--force-with-lease", "--force-if-includes", "--mirror", "--prune")) return D("git force push");
      if (hasFlag(rest, "-d", "--delete") || rest.some((a) => /^\+/.test(a) || /^:[^:]/.test(a))) return D("git push deletes or force-updates a ref");
      return M("git push");
    case "checkout":
      if (hasFlag(rest, "-f", "--force") || rest.includes("--") || rest.includes(".")) return D("git checkout discards local changes");
      return M("git checkout");
    case "switch":
      return hasFlag(rest, "-f", "--force", "--discard-changes") ? D("git switch discards changes") : M("git switch");
    case "restore":
      return hasFlag(rest, "--staged", "-S") && !hasFlag(rest, "--worktree", "-W") ? M("git restore --staged") : D("git restore discards changes");
    case "rm": return hasFlag(rest, "--cached") ? M("git rm --cached") : D("git rm deletes files");
    case "filter-branch": case "filter-repo": return D(`git ${sub} rewrites history`);
    case "reflog": return rest[0] === "expire" || rest[0] === "delete" ? D("git reflog expire") : R("git reflog");
    case "gc": return hasFlag(rest, "--prune") || rest.some((a) => a.startsWith("--prune=")) ? D("git gc --prune") : M("git gc");
    case "update-ref": return hasFlag(rest, "-d") ? D("git update-ref -d") : M("git update-ref");
    case "worktree":
      if (["remove", "prune"].includes(rest[0])) return D(`git worktree ${rest[0]}`);
      return rest[0] === "list" ? R("git worktree list") : M("git worktree");
    case "rebase": case "commit": case "merge": case "pull": case "fetch": case "add": case "mv": case "cherry-pick":
    case "revert": case "am": case "apply": case "init": case "clone": case "submodule": case "notes": case "bisect":
    case "lfs": case "sparse-checkout":
      return M(`git ${sub}`);
    default:
      return { category: "modify", unknown: true, reason: `git ${sub}` };
  }
}

function packageManagerRule(prog: string, argv: string[]): Verdict {
  const sub = firstNonFlag(argv)?.v;
  if (!sub) return R(prog);
  if (/^(uninstall|remove|rm|un|r|unlink|purge|autoremove|prune|cache-clean|dedupe-remove)$/.test(sub) || (sub === "cache" && ["clean", "purge", "rm"].includes(argv[argv.indexOf(sub) + 1])))
    return D(`${prog} ${sub}`);
  if (/^(list|ls|ll|la|view|info|show|outdated|search|config|why|explain|audit|doctor|help|version|-v|--version|freeze|check|home|docs|bugs|repo|root|bin|prefix|whoami|ping|env|deps|leaves|desc|tap-info|services list|fund|query)$/.test(sub)) {
    if (sub === "config" && ["set", "delete", "rm", "edit"].includes(argv[argv.indexOf(sub) + 1])) return M(`${prog} config change`);
    if (sub === "audit" && argv.includes("fix")) return M(`${prog} audit fix`);
    return R(`${prog} ${sub}`);
  }
  return M(`${prog} ${sub}`);
}

function containerRule(prog: string, argv: string[]): Verdict {
  const words = argv.slice(1).filter((a) => !a.startsWith("-"));
  if (words.some((w) => DESTRUCTIVE_VERB.test(w))) return D(`${prog} ${words.slice(0, 2).join(" ")}`);
  if (prog === "docker" || prog === "podman") {
    if (words[0] === "system" && words[1] === "prune") return D(`${prog} system prune`);
    if (["ps", "images", "logs", "inspect", "version", "info", "stats", "top", "history", "diff", "port", "search", "events"].includes(words[0])) return R(`${prog} ${words[0]}`);
    if (words[0] && ["container", "image", "volume", "network", "context", "compose", "builder"].includes(words[0]) && words[1] && /^(ls|list|inspect|ps|logs|config|top|images|version)$/.test(words[1])) return R(`${prog} ${words[0]} ${words[1]}`);
    if (words[0] === "compose" && words[1] === "down" && hasFlag(argv, "-v", "--volumes", "--rmi")) return D("docker compose down removes volumes/images");
    return M(`${prog} ${words[0] ?? ""}`.trim());
  }
  // kubectl / oc / helm
  if (words[0] && READ_VERB.test(words[0])) return R(`${prog} ${words[0]}`);
  if (prog === "kubectl" || prog === "oc") {
    if (words[0] === "config" && words[1] && /^(view|get-contexts|current-context|get-clusters)$/.test(words[1])) return R(`${prog} config ${words[1]}`);
    if (words[0] === "drain") return D(`${prog} drain`);
    if (words[0] === "apply" && hasFlag(argv, "--prune")) return D(`${prog} apply --prune`);
    if (words[0] === "replace" && hasFlag(argv, "--force")) return D(`${prog} replace --force`);
    if (["auth", "api-resources", "api-versions", "cluster-info", "projects", "project", "whoami", "version", "rollout"].includes(words[0] ?? "") && (words[0] !== "rollout" || ["status", "history"].includes(words[1] ?? ""))) return R(`${prog} ${words[0]}`);
  }
  return M(`${prog} ${words[0] ?? ""}`.trim());
}

function cloudCliRule(prog: string, argv: string[]): Verdict {
  const words = argv.slice(1).filter((a) => !a.startsWith("-"));
  if (prog === "terraform" || prog === "tofu") {
    if (words[0] === "destroy" || hasFlag(argv, "-destroy")) return D(`${prog} destroy`);
    if (words[0] === "state" && ["rm", "replace-provider"].includes(words[1] ?? "")) return D(`${prog} state ${words[1]}`);
    if (["plan", "show", "validate", "fmt", "output", "version", "providers", "graph"].includes(words[0] ?? "")) return R(`${prog} ${words[0]}`);
    if (words[0] === "state" && ["list", "show", "pull"].includes(words[1] ?? "")) return R(`${prog} state ${words[1]}`);
    return M(`${prog} ${words[0] ?? ""}`.trim());
  }
  if (prog === "aws" && words[0] === "s3" && ["rm", "rb"].includes(words[1] ?? "")) return D(`aws s3 ${words[1]}`);
  if (prog === "aws" && words[0] === "s3" && words[1] === "sync" && hasFlag(argv, "--delete")) return D("aws s3 sync --delete");
  if (words.some((w) => DESTRUCTIVE_VERB.test(w))) return D(`${prog} ${words.find((w) => DESTRUCTIVE_VERB.test(w))}`);
  if (words.some((w) => /^(describe|get|list|show|ls|info|whoami|version|help|account|target|logs?)([-_].*)?$/i.test(w)) && !words.some((w) => /^(create|update|put|set|start|stop|run|deploy|apply|attach|detach|modify|add|copy|cp|mv|sync|push|login|logout)([-_].*)?$/i.test(w)))
    return R(`${prog} ${words.slice(0, 3).join(" ")}`);
  return M(`${prog} ${words.slice(0, 2).join(" ")}`.trim());
}

function sqlRule(prog: string, argv: string[]): Verdict {
  const joined = argv.slice(1).join(" ");
  if (DESTRUCTIVE_SQL.test(joined)) return D(`${prog} runs destructive SQL`);
  if (/\b(insert\s+into|update\s+\S+\s+set|create\s+|alter\s+|grant\s+|revoke\s+)/i.test(joined)) return M(`${prog} changes data`);
  if (/\b(select|show|describe|explain|list)\b/i.test(joined) || /^\s*\\(d|l|dt|du|dn|conninfo)/.test(joined)) return R(`${prog} query`);
  if (prog === "db2" && /\b(list|get|describe|connect|terminate|values)\b/i.test(joined)) return R("db2 query");
  // interactive session or script file: we cannot see what it will run
  return { category: "modify", unknown: true, reason: `${prog} session or script` };
}

// ---------------------------------------------------------------------------
// Main simple-command classifier
// ---------------------------------------------------------------------------

export function classifySimple(cmd: SimpleCommand, depth = 0): Verdict {
  let v = classifyArgv(cmd.argv, depth);

  // output redirection to a real file turns a read into a write
  for (const r of cmd.redirects) {
    if (/^(\d*>>?\|?|&>>?|>&|<>)$/.test(r.op) || r.op === ">|") {
      if (/^&?\d$/.test(r.target) || r.target === "&-" || r.target === "/dev/null" || r.target === "/dev/stdout" || r.target === "/dev/stderr" || r.target === "/dev/tty") continue;
      if (/^\/dev\/(disk|sd|nvme|rdisk|hd)/.test(r.target)) v = { category: "destructive", reason: `writes to raw device ${r.target}` };
      else if (RANK[v.category] < RANK.modify) v = { category: "modify", reason: `${v.reason}, writes to ${r.target}` };
    }
  }
  if (cmd.argv.length === 0 && cmd.redirects.some((r) => r.op.includes(">"))) {
    // "> file" alone truncates the file
    const t = cmd.redirects.find((r) => r.op.includes(">"))!.target;
    if (t !== "/dev/null") return { category: "modify", reason: `truncates ${t}` };
  }
  return v;
}

function classifyArgv(argv: string[], depth: number): Verdict {
  if (argv.length === 0) return R("no command");
  if (depth > 6) return D("nesting too deep");
  const prog = base(argv[0]);
  const rest = argv.slice(1);

  if (isVersionOrHelp(argv)) return R(`${prog} ${argv[1]}`);

  // ---- wrappers that run another command --------------------------------
  if (prog === "sudo" || prog === "doas") {
    let i = 1;
    while (i < argv.length && argv[i].startsWith("-")) i += ["-u", "-g", "-C", "-h", "-p", "-U", "-r", "-t"].includes(argv[i]) ? 2 : 1;
    const inner = nestedArgv(argv.slice(i), depth);
    return { category: maxCat(inner.category, "modify"), reason: `sudo: ${inner.reason}` };
  }
  if (["env", "nice", "nohup", "time", "command", "builtin", "exec", "stdbuf", "ionice", "caffeinate", "chronic", "unbuffer", "arch"].includes(prog)) {
    let i = 1;
    while (i < argv.length && (argv[i].startsWith("-") || (prog === "env" && argv[i].includes("=")))) i += prog === "nice" && argv[i] === "-n" ? 2 : 1;
    if (i >= argv.length) return R(prog);
    return nestedArgv(argv.slice(i), depth);
  }
  if (prog === "timeout" || prog === "gtimeout") {
    let i = 1;
    while (i < argv.length && argv[i].startsWith("-")) i += ["-s", "-k", "--signal", "--kill-after"].includes(argv[i]) ? 2 : 1;
    return nestedArgv(argv.slice(i + 1), depth);
  }
  if (prog === "watch") {
    let i = 1;
    while (i < argv.length && argv[i].startsWith("-")) i += ["-n", "-d", "--interval"].includes(argv[i]) ? 2 : 1;
    return nestedArgv(argv.slice(i), depth);
  }
  if (prog === "xargs") {
    let i = 1;
    while (i < argv.length && argv[i].startsWith("-")) i += /^-[IEdLnPsa]$/.test(argv[i]) ? 2 : 1;
    const inner = argv.slice(i);
    return inner.length ? nestedArgv(inner, depth) : R("xargs echo");
  }
  if (SHELLS.has(prog)) {
    const ci = argv.findIndex((a, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(a));
    if (ci > 0 && argv[ci + 1] !== undefined) return nested(argv[ci + 1], depth);
    if (rest.length === 0 || rest.every((a) => a.startsWith("-"))) return D(`${prog} reading commands from input`);
    return { category: "modify", unknown: true, reason: `runs script ${rest.find((a) => !a.startsWith("-"))}` };
  }
  if (prog === "eval") return nested(rest.join(" "), depth);
  if (prog === "source" || prog === ".") return { category: "modify", unknown: true, reason: `sources ${rest[0] ?? "a file"}` };

  // ---- deletion and system power -----------------------------------------
  if (DELETE_PROGRAMS.has(prog)) {
    if (prog === "diskutil" && rest[0] && /^(list|info|activity)$/.test(rest[0])) return R(`diskutil ${rest[0]}`);
    return D(`${prog} deletes data`);
  }
  if (/^mkfs(\..*)?$/.test(prog) || prog === "newfs") return D(`${prog} formats a disk`);
  if (POWER_PROGRAMS.has(prog)) return D(`${prog} stops the machine`);
  if (prog === "dd") {
    const of = rest.find((a) => a.startsWith("of="));
    if (of && /\/dev\/(disk|sd|nvme|rdisk|hd)/.test(of)) return D("dd writes to a raw disk");
    return of ? M("dd writes a file") : R("dd");
  }
  if (prog === "truncate") return D("truncate cuts file contents");
  if (prog === "find") {
    if (hasFlag(rest, "-delete")) return D("find -delete");
    const ei = rest.findIndex((a) => ["-exec", "-execdir", "-ok", "-okdir"].includes(a));
    if (ei >= 0) {
      let end = rest.findIndex((a, k) => k > ei && (a === ";" || a === "\\;" || a === "+"));
      if (end < 0) end = rest.length;
      const inner = nestedArgv(rest.slice(ei + 1, end).filter((a) => a !== "{}"), depth);
      return { category: inner.category, reason: `find -exec ${inner.reason}` };
    }
    if (rest.some((a) => ["-fprint", "-fprintf", "-fls"].includes(a))) return M("find writes a file");
    return R("find");
  }
  if (prog === "rsync") return hasFlag(rest, "--delete", "--delete-before", "--delete-after", "--delete-during", "--remove-source-files", "--delete-excluded") ? D("rsync --delete") : M("rsync");
  if (prog === "mv" || prog === "cp") return M(prog);
  if (["kill", "pkill", "killall"].includes(prog)) return M(`${prog} stops processes`);
  if (prog === "crontab") return hasFlag(rest, "-r") ? D("crontab -r removes all jobs") : rest.includes("-l") ? R("crontab -l") : M("crontab");
  if (prog === "launchctl") return /^(list|print|blame|dumpstate)$/.test(rest[0] ?? "") ? R(`launchctl ${rest[0]}`) : /^(remove|unload|bootout|disable)$/.test(rest[0] ?? "") ? D(`launchctl ${rest[0]}`) : M("launchctl");
  if (prog === "defaults") return /^(read|domains|find|read-type|export)$/.test(rest[0] ?? "") ? R(`defaults ${rest[0]}`) : rest[0] === "delete" ? D("defaults delete") : M("defaults write");
  if (prog === "security") return /^(find-|dump-|list-|show-)/.test(rest[0] ?? "") ? M("security reads keychain") : /^delete-/.test(rest[0] ?? "") ? D(`security ${rest[0]}`) : M("security");
  if (prog === "redis-cli") return rest.some((a) => /^(flushall|flushdb|del|unlink)$/i.test(a)) ? D("redis-cli deletes keys") : rest.some((a) => /^(set|hset|lpush|rpush|sadd|zadd|incr|expire|config)$/i.test(a)) ? M("redis-cli write") : R("redis-cli");
  if (prog === "mongo" || prog === "mongosh") return /drop(Database)?\(|deleteMany|deleteOne|remove\(/.test(rest.join(" ")) ? D(`${prog} deletes data`) : { category: "modify", unknown: true, reason: prog };

  // ---- editors in place ---------------------------------------------------
  if (prog === "sed" || prog === "gsed") return rest.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place")) ? M("sed -i edits files") : rest.some((a) => /(^|;)\s*w\s/.test(a)) ? M("sed writes a file") : R("sed");
  if (prog === "perl") {
    if (rest.some((a) => /^-[a-zA-Z]*i/.test(a))) return M("perl -i edits files");
  }
  if (["awk", "gawk", "mawk", "nawk"].includes(prog)) {
    const prog_ = rest.join(" ");
    if (/system\s*\(/.test(prog_)) return { category: "modify", unknown: true, reason: "awk runs shell commands" };
    if (/print[f]?[^;]*>\s*"/.test(prog_) || hasFlag(rest, "-i")) return M("awk writes a file");
    return R(prog);
  }
  if (prog === "sort") return hasFlag(rest, "-o", "--output") ? M("sort -o writes a file") : R("sort");
  if (prog === "yq") return hasFlag(rest, "-i", "--inplace") ? M("yq -i edits files") : R("yq");
  if (prog === "tee") return rest.filter((a) => !a.startsWith("-") && a !== "/dev/null").length ? M("tee writes files") : R("tee");
  if (prog === "touch" || prog === "mkdir" || prog === "ln" || prog === "chmod" || prog === "chown" || prog === "chgrp" || prog === "install" || prog === "patch") return M(prog);
  if (prog === "tar") return hasFlag(rest, "-t", "--list") || /^t/.test(rest[0] ?? "") ? R("tar list") : M("tar");
  if (prog === "unzip") return hasFlag(rest, "-l", "-v", "-t", "-Z") ? R("unzip list") : M("unzip");
  if (prog === "zip" || prog === "gzip" || prog === "gunzip" || prog === "bzip2" || prog === "xz" || prog === "7z") return M(prog);

  // ---- network ------------------------------------------------------------
  if (prog === "curl") {
    if (hasFlag(rest, "-o", "-O", "--output", "--remote-name", "-T", "--upload-file", "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "-F", "--form", "--json")) return M("curl sends or saves data");
    const xi = rest.findIndex((a) => a === "-X" || a === "--request");
    if (xi >= 0) {
      const m = (rest[xi + 1] ?? "").toUpperCase();
      if (m === "DELETE") return D("curl DELETE request");
      if (m !== "GET" && m !== "HEAD" && m !== "OPTIONS") return M(`curl ${m} request`);
    }
    return R("curl GET");
  }
  if (prog === "wget") return hasFlag(rest, "--spider") || rest.some((a, k) => (a === "-O" || a === "--output-document") && rest[k + 1] === "-") || rest.includes("-qO-") ? R("wget to stdout") : M("wget downloads a file");
  if (["ssh", "scp", "sftp"].includes(prog)) {
    if (prog === "ssh") {
      // ssh host cmd...: classify the remote command when we can see it
      let i = 0;
      while (i < rest.length && rest[i].startsWith("-")) i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(rest[i]) ? 2 : 1;
      const remote = rest.slice(i + 1);
      if (remote.length) {
        const v = nested(remote.join(" "), depth);
        return { category: maxCat(v.category, "read"), reason: `ssh: ${v.reason}` };
      }
      return { category: "modify", unknown: true, reason: "interactive ssh session" };
    }
    return M(prog);
  }

  // ---- toolchains with subcommands ---------------------------------------
  if (prog === "git") return gitRule(argv);
  if (["npm", "yarn", "pnpm", "bun", "pip", "pip3", "pipx", "uv", "poetry", "brew", "apt", "apt-get", "yum", "dnf", "apk", "port", "gem", "cargo", "go", "conda", "mamba", "composer", "dotnet", "nuget", "mvn", "gradle", "snap", "flatpak", "softwareupdate", "mas"].includes(prog)) {
    if (prog === "go" && ["clean"].includes(rest[0] ?? "") && hasFlag(rest, "-modcache", "-cache")) return D("go clean caches");
    if ((prog === "npm" || prog === "yarn" || prog === "pnpm" || prog === "bun") && rest[0] === "run") return { category: "modify", unknown: true, reason: `${prog} run ${rest[1] ?? ""}`.trim() };
    if (prog === "mvn" || prog === "gradle") return rest.some((a) => a === "clean") ? M(`${prog} clean (build output)`) : M(prog);
    if (prog === "cargo" && rest[0] === "clean") return M("cargo clean (build output)");
    return packageManagerRule(prog, argv);
  }
  if (["docker", "podman", "kubectl", "oc", "helm", "minikube", "kind", "k3d", "colima", "nerdctl"].includes(prog)) return containerRule(prog, argv);
  if (["aws", "gcloud", "gsutil", "az", "ibmcloud", "ic", "doctl", "heroku", "vercel", "netlify", "fly", "flyctl", "terraform", "tofu", "pulumi", "firebase", "gh", "glab", "supabase", "wrangler"].includes(prog)) {
    if (prog === "gsutil" && ["rm", "rb"].includes(rest[0] ?? "")) return D(`gsutil ${rest[0]}`);
    return cloudCliRule(prog, argv);
  }
  if (["psql", "mysql", "mariadb", "sqlite3", "sqlcmd", "db2", "sqlplus", "clickhouse-client", "cqlsh", "duckdb", "snowsql", "bq"].includes(prog)) return sqlRule(prog, argv);

  if (INTERPRETERS.has(prog)) {
    const ci = rest.findIndex((a) => a === "-c" || a === "-e" || a === "--eval" || a === "-p" || a === "--print");
    const code = ci >= 0 ? rest[ci + 1] ?? "" : "";
    if (ci >= 0) {
      if (/\b(rmtree|os\.remove|os\.unlink|unlinkSync|rmSync|rmdirSync|fs\.rm\b|shutil\.rmtree|File\.delete|unlink\(|FileUtils\.rm)/.test(code)) return D(`${prog} code deletes files`);
      if (/\b(subprocess|os\.system|child_process|exec\(|spawn|system\()/.test(code)) return { category: "modify", unknown: true, reason: `${prog} code runs shell commands` };
      if (/\b(open\([^)]*['"][wax]|writeFile|appendFile|\.write\(|mkdir|rename)/.test(code)) return M(`${prog} code writes files`);
      return R(`${prog} inline code`);
    }
    if (rest.length === 0 || rest[0] === "-") return { category: "modify", unknown: true, reason: `${prog} reading code from input` };
    return { category: "modify", unknown: true, reason: `${prog} runs ${rest.find((a) => !a.startsWith("-")) ?? "a script"}` };
  }

  if (READ_ONLY.has(prog)) return R(prog);
  if (/^(make|cmake|ninja|tsc|vite|webpack|jest|vitest|pytest|mocha|eslint|prettier|black|ruff|cargo|swift|xcodebuild|javac|java|gcc|g\+\+|clang|rustc|deno|bob|code|open)$/.test(prog))
    return M(prog);

  return { category: "modify", unknown: true, reason: `unrecognised program ${prog}` };
}

// ---------------------------------------------------------------------------
// Whole command line
// ---------------------------------------------------------------------------

/** Patterns that mean "running code we cannot see" no matter how it is spelled. */
const PIPE_TO_SHELL = /\|\s*(sudo\s+(-\S+\s+)*)?(env\s+)?((\/usr)?\/bin\/)?(ba|z|da|k|fi)?sh\b(?!\s+-c)|\|\s*(sudo\s+)?(python3?|node|ruby|perl|php)\s*(-\s*)?($|[;&|])/;

export function classifyCommand(cmdline: string, depth = 0): CommandVerdict {
  const parsed = parseShell(cmdline, depth);
  const segments: SegmentVerdict[] = parsed.commands.map((c) => ({ ...classifySimple(c, depth), text: c.text, argv: c.argv }));

  let category: Category = "read";
  let reason = segments.length ? "" : "empty command";
  for (const s of segments) {
    if (RANK[s.category] > RANK[category] || !reason) {
      category = maxCat(category, s.category);
      reason = s.reason;
    }
  }
  if (PIPE_TO_SHELL.test(cmdline)) {
    category = "destructive";
    reason = "pipes data into a shell or interpreter, running code we cannot inspect";
  }
  const hiding = parsed.problems.find((p) => /hides/.test(p));
  if (hiding) {
    category = "destructive";
    reason = hiding;
  }
  if (DESTRUCTIVE_SQL.test(cmdline) && category !== "destructive" && segments.some((s) => s.unknown)) {
    category = "destructive";
    reason = "contains destructive SQL";
  }
  return { category, segments, unparseable: parsed.unparseable, problems: parsed.problems, reason };
}
