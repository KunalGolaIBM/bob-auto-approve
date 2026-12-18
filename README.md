# Bob Auto-Approve

Answers IBM Bob's approval prompts for you, based on a mode and your own allow and block lists.
Internal developer tool. It works through Bob's documented hooks (`PreToolUse`, `PermissionRequest`),
so it doesn't patch Bob or click its UI.

## Modes

| Mode | Auto-approves |
|---|---|
| **Read-only** | Reading files and read-only commands (`ls`, `cat`, `git status`, `kubectl get`), inside or outside the workspace |
| **Non-destructive** | Reads, file edits, and commands that change things without deleting them (`npm install`, `git commit`, `mkdir`) |
| **Everything** | All of the above plus deletes (`rm`, `git reset --hard`, `DROP TABLE`). Only the block list stops a command |

Anything the mode doesn't cover falls back to Bob's normal approval card. Switch modes from the status bar.

## Allow and block lists

Settings → `bobAutoApprove.allowList` / `bobAutoApprove.blockList`, or the commands *Add to Allow List* / *Add to Block List*.

- `git push`: command prefix (matches `git push origin main`)
- `docker rm *`: wildcard
- `/^rm -rf \/tmp\//`: regular expression
- `tool:mcp__github__*`: a Bob tool by name

The block list always wins: it is enforced in `PreToolUse`, before Bob's own allow list is even consulted.
Allow list entries approve only the parts of a command they match, so `rm -rf dist && git reset --hard`
still asks if only `rm -rf dist` is allowed.

## How commands are judged

Each command line is parsed (pipes, `&&`, `;`, redirects, `$(...)`, backticks, heredocs, `bash -c`, `sudo`,
`xargs`, `find -exec`, loops) and every part is classified as read, modify or destructive. Piping into a
shell (`curl ... | sh`) and obfuscated expansions count as destructive.

Use **Bob Auto-Approve: Test a Command** to see how a command would be handled.

## Bob's security check

Bob's *Command Security Verification* asks an AI model about every command and forces a prompt for risky
ones such as `rm`, even when they are allowed. Hooks can't answer that prompt. With
`bobAutoApprove.bobSecurityCheck` set to `auto` (default), the check is turned off only in Everything mode.

Some prompts always stay, by Bob's design: writes to Bob's own settings, shell-obfuscated commands, and any
tool group your administrator has locked.

## What it changes

- `~/.bob/settings/settings.json`: adds three hook entries, allows reads outside the workspace (and writes,
  if `allowWritesOutsideWorkspace` is on), and sets `isCommandSecurityEnabled`. A backup is saved once as
  `settings.json.bob-auto-approve.bak`. Turning the extension off or uninstalling it restores the original values.
- `~/.bob-auto-approve/`: the hook script, current config, and `activity.log`.

Hooks run only in trusted workspaces. They also apply to Bob Shell, which shares the same settings file.
