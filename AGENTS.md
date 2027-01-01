# why-is-my-test-red

The repo is the Claude Code plugin `why-is-my-test-red`: the failure analyser's skill, agent, scripts, answer schema, GitHub action, publishing workflow and evidence-upload action. `analyser/README.md` is the reference for how it works.

## Layout

- `.claude-plugin/`: `plugin.json` and `marketplace.json`.
- `agents/failure-analyser.md`: the agent.
- `skills/failure-analyser/SKILL.md`: the method. `skills/failure-analyser/scripts/`: the TypeScript scripts it runs, each with a `*.test.ts`. `test-build.ts` makes up builds for the tests.
- `schema/answer.schema.json`: the `answer.json` contract. `schema/report-text.schema.json` and `schema/report.schema.json`: the report's contracts.
- `agent-run/`: how `action.yml` starts the agent, and the limits it runs in. A change here passes `npm run test:limits`, on Linux or in the CI job `agent-limits`.
- `action.yml`: the GitHub action that runs the analyser. `.github/workflows/publish.yml`: the one that puts the reports on GitHub Pages. `.github/actions/upload-evidence/`: the evidence action. All three read files from the plugin by relative path, such as `skills/failure-analyser/scripts/` and `agent-run/`, so move none of those folders.
- `playwright-versions/check.ts`: installs a Playwright version and checks that its HTML and blob reports read like its JSON report. CI runs it for old and new versions.
- `.github/workflows/ci.yml`: the repo's own checks.

## Rules

- The scripts import only Node built-ins and each other, and run directly with `node <file>.ts` on Node 22.18 or later. Add no runtime dependency.
- A change to a script comes with a change to its test, and to `SKILL.md` or `analyser/README.md` when the behaviour they describe changes.
- A change to the answer format changes `schema/answer.schema.json`, `check-answer.ts` and the answer section of `analyser/README.md` together.
- A change to what the report shows changes `schema/report.schema.json`, `report-data.ts`, `report-page.ts` and the report section of `analyser/README.md` together. The sample reports in `skills/failure-analyser/scripts/fixtures/report-page/` stay made up: nothing in this repo gives away the answer to a real build the analyser is judged on.
- The analyser only reads: no step of the skill reruns tests, starts builds or pushes.
- Files describe the current state, with no history or "changed from" wording.

## Before you report done

1. `npm test`, `npm run typecheck` and `npm run format:check` pass.
2. Every path the workflow, the action, `SKILL.md`, the agent and the manifests name still exists.
3. Report the files changed and the check results; ask before committing.
