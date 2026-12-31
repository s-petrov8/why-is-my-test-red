#!/usr/bin/env bash
# Runs the analyser's agent inside its limits and prints its log, one JSON object per line.
#
#   run.sh <working folder> <model> <prompt>
#
# settings.json beside this file holds the limits. Shell commands run in Claude Code's sandbox:
# they write only to the working folder, reach only GitHub and the blob storage its artifacts
# and logs come from, can't leave the sandbox, and don't get the Claude credentials. The Write
# tool, which runs outside the sandbox, is held to the working folder too. A folder that takes
# writes elsewhere would let a command change a script that a later step runs without limits.
# If the sandbox can't start, neither does the agent.
#
# limits.test.ts beside this file checks all of this against the real Claude Code.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$1"
# CLAUDE_CODE_SUBPROCESS_ENV_SCRUB must stay off: on Linux it opens the home and temp folders
# to the commands' writes. gh keeps its cache in the home folder unless told otherwise.
unset CLAUDE_CODE_SUBPROCESS_ENV_SCRUB
export XDG_CACHE_HOME="$PWD/.cache"
# Settings come only from settings.json and the user's own, never from files in the working
# folder, which holds clones and evidence. A plugin's agent goes by <plugin>:<agent>.
exec claude -p --settings "$here/settings.json" --setting-sources user \
    --plugin-dir "$here/.." --agent why-is-my-test-red:failure-analyser \
    --model "$2" --effort medium \
    --tools Bash,Read,Write --strict-mcp-config \
    --permission-mode bypassPermissions --allowedTools Bash,Read,Write \
    --output-format stream-json --verbose \
    "$3" < /dev/null
