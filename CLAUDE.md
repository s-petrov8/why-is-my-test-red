@AGENTS.md

## Claude Code only

- `.claude/skills/` is the canonical skill tree, and `.agents/skills/` is a copy of it. Edit a skill in `.claude/skills/` only.
- The repo root is also the Claude Code plugin `why-is-my-test-red` (`.claude-plugin/plugin.json`). Its skill `skills/failure-analyser/` and agent `agents/failure-analyser.md` have no copy elsewhere; load them with `--plugin-dir <repo root>`, as `why-is-my-test-red:failure-analyser`.
- `.claude/settings.json` wires `enforce_constitution.py` as a PreToolUse hook on Write, Edit and MultiEdit. It blocks a mechanical Constitution violation before the file is written and names the rule.
- `.claude/scripts/`, `.claude/settings.json` and `.playwright-cli/` are protected paths, and the hook refuses an agent's write there.
- A new `*.page.ts` or `*.component.ts` file under `pages/` needs a fresh `playwright-cli` exploration marker, which `scripts/playwright-cli.sh` touches.
