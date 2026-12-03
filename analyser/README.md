# The analyser

The analyser explains why a CI build's tests failed. It sorts the failing tests into groups by cause, gives each group a verdict and backs the verdict with evidence from the build.

It only reads. It never reruns tests, starts builds, pushes or changes anything. It works from what the builds left behind, the CI history and the commits between builds.

An evaluation loop checks it. A mutator plants a fault in the app among harmless commits, CI runs the suite on the last passing app commit and on the faulty one, and the mutator writes an answer card. A fresh analyser explains the failing build, and the scorer in this folder compares its answer with the card.

## What's here

The analyser ships as a Claude Code plugin, `why-is-my-test-red`, whose root is the repo root:

```text
.claude-plugin/
    plugin.json          the plugin manifest
    marketplace.json     this repo as a one-plugin marketplace
agents/
    failure-analyser.md  the agent that runs the skill
skills/failure-analyser/
    SKILL.md             the analyser's method
    scripts/             the scripts the skill runs, with their unit tests
schema/
    answer.schema.json   the answer.json contract
```

- `skills/failure-analyser/scripts/failing-tests.ts`: prints the id of every failing test in a Playwright JSON report.
- `skills/failure-analyser/scripts/config.ts`: prints a project's analyser config, `.github/why-is-my-test-red.yml`, as JSON.
- `skills/failure-analyser/scripts/check-answer.ts`: checks an `answer.json` against the answer schema, `schema/answer.schema.json`, with the small validator in `json-schema.ts` beside it.
- `analyser/score.ts`, in this folder: the scorer.
- `*.test.ts`: unit tests for all of them, run with `npm run test:analyser`.

The skill runs its scripts from the plugin, as `${CLAUDE_SKILL_DIR}/scripts/<name>.ts`. Claude Code fills in that path when a session loads the skill with the Skill tool. The agent's own text names the plugin root as `${CLAUDE_PLUGIN_ROOT}`, which Claude Code fills in, and tells the agent to use it wherever the skill's text still holds the placeholder, as it does when the agent reads `SKILL.md` with the Read tool or gets the skill preloaded. Neither variable is set in the shell. From the repo it analyses, the analyser takes only the config.

Claude Code names a plugin's agent and skill `<plugin>:<name>`, so both are `why-is-my-test-red:failure-analyser`. The agent runs the skill on Sonnet with only Bash, Read and Write. With no other tools to describe, a run starts at about 8 k tokens instead of 55 k. Run it with `--plugin-dir` set to a checkout of this repo, from an empty working folder:

```bash
claude -p --plugin-dir <checkout of this repo> --agent why-is-my-test-red:failure-analyser --model sonnet --effort medium --tools Bash,Read,Write --strict-mcp-config --permission-mode bypassPermissions "Explain why CI run <run id> of <owner/repo> failed. Your working folder is <empty folder>."
```

A `claude` session started from the command line with the same `--plugin-dir` can also run it as a subagent of type `why-is-my-test-red:failure-analyser`, which preloads the skill. That session needs Bash, Read and Write itself, because a subagent gets only tools its parent has.

The scripts are TypeScript run with plain `node`, so they need Node 22.18 or later, which strips types by default. The `package.json` beside them marks them as ES modules, so they stay ESM in a plugin copy with no root `package.json`.

To install the plugin instead of loading it per session:

```bash
claude plugin marketplace add s-petrov8/why-is-my-test-red
claude plugin install why-is-my-test-red@why-is-my-test-red
```

## Plugging a project in

A project runs the analyser in its own CI through three pieces.

**The config**, `.github/why-is-my-test-red.yml` in the project's repo, as described under Inputs below.

**The evidence.** Each job of the suite uploads its reports, app logs and build record with the `upload-evidence` action, pinned to the same release as the workflow below, after the tests run and whether they passed or not:

```yaml
- uses: s-petrov8/why-is-my-test-red/.github/actions/upload-evidence@v0.1.0
  if: ${{ !cancelled() }}
  with:
      app-repo: https://github.com/<owner>/<app repository>
      app-ref: <the branch, tag or commit of the app that was built>
      run: 1
```

The action's own inputs, in `.github/actions/upload-evidence/action.yml`, name the report and log folders when they differ from Playwright's defaults. It needs Node 22.18 or later on the runner.

**The listener**, a workflow in the project that calls the reusable workflow `.github/workflows/analyse.yml` when the suite fails. `workflows` holds the suite workflow's `name:`:

```yaml
name: Analyse failure

on:
    workflow_run:
        workflows: [<suite workflow name>]
        types: [completed]
    workflow_dispatch:
        inputs:
            run_id:
                description: Id of the suite run to analyse
                required: true

permissions: {}

jobs:
    analyse:
        if: github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'failure'
        permissions:
            actions: read
            contents: read
        uses: s-petrov8/why-is-my-test-red/.github/workflows/analyse.yml@v0.1.0
        with:
            run_id: ${{ inputs.run_id || format('{0}', github.event.workflow_run.id) }}
            model: ${{ vars.ANALYSER_MODEL }}
            base_url: ${{ vars.ANALYSER_BASE_URL }}
        secrets:
            api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

This repo's own listener, `.github/workflows/analyse-failure.yml`, is the same with `uses: ./.github/workflows/analyse.yml`, plus the variable `ANALYSE_ON_FAILURE`, whose value `false` stops the automatic run.

The reusable workflow takes:

- `run_id`, required: the failed run of the calling repo to explain.
- `model`: the model passed to `claude --model`; empty means `sonnet`.
- `base_url`: an Anthropic-compatible endpoint; empty means Anthropic's own.
- `allow_fork_runs`, default `false`: also analyse a run whose head repo isn't the calling repo.
- the secret `api_key`: the key for the endpoint.

The project sets the secret `ANTHROPIC_API_KEY` and, optionally, the variables `ANALYSER_MODEL` and `ANALYSER_BASE_URL`.

The workflow analyses a run of the calling repo, through `gh` with the job's own token, so the listener's job grants `actions: read` and `contents: read`. It checks out this plugin at the commit the caller pinned, read from `job.workflow_repository` and `job.workflow_sha`, so a project on `v0.1.0` runs `v0.1.0`'s skill. The answer goes only to the run: `answer.json`, `reasoning.md` and the agent log in the artifact `analysis-<run_id>`, and `reasoning.md` in the job summary. An `answer.json` that fails the schema check fails the job, with the errors in the summary and in `answer-check.txt` in the artifact.

A `workflow_run` listener gets the base repo's secrets even when the run it follows came from a stranger's pull request, and the analyser reads that run's code and evidence with the API key in reach. So the workflow first reads the run's head repo, and when it isn't the calling repo it skips the analysis with a notice in the summary, unless the caller sets `allow_fork_runs: true`.

## Inputs

The analyser gets two things: the failing build's run id and the test repo, the `owner/repo` the run belongs to.

The test repo's `.github/why-is-my-test-red.yml` tells the analyser where things are:

- `test_workflow`: the workflow file whose runs are the builds, `orangehrm-suite.yml`.
- `artifact_prefix`: each run's artifact is this prefix and the run number, `evidence-run-N`.
- `test_paths`: the test code, as git pathspecs. A change under them is a test change; when the app and the tests share a repo, a commit outside them is an app change. In this repo the test repo holds only test code, `infra/**` included.
- `logs`: each app log in an artifact, with a line on what it holds.

The analyser reads the config at the failing build's test commit, so an old build is read with the config it had. A test commit older than the file is read with the config on the default branch.

It reads the app repo URL and the app commit from the failing build's `why-is-my-test-red-build.json`. For each failing test it finds the last earlier build on the failing build's line of history where that test passed, by walking up to 30 earlier runs of the workflow, newest first, and compares the code of the two builds. Different tests can have different last passing builds.

Each build uploads one artifact per run, `evidence-run-N`, through `.github/actions/upload-evidence`, with:

- `json-report/results.json`: the Playwright JSON report.
- `playwright-report/`: the HTML report, with traces.
- `test-results/`: per failing test, its error context, screenshot, video and trace.
- `app-logs/containers.log`: the app and database container logs, with timestamps.
- `app-logs/orangehrm/`: OrangeHRM's own logs.
- `why-is-my-test-red-build.json`, at the root: which code ran, with `app_repo`, `app_ref`, `app_sha`, `test_repo` and `test_sha`, both commits pinned. A build from a released image records its release tag as `app_ref` and the tag's commit as `app_sha`. An older build has `app-logs/build-info.json` instead, with `ohrm_repo`, `ohrm_ref`, `ohrm_sha`, `ohrm_version` and `test_sha`, and empty `ohrm_repo`, `ohrm_ref` and `ohrm_sha` for an image tag. When both files are missing, the run's log and `gh run view <id> --json headSha` give most of the same facts, but the comparison is weaker: the log records the app ref, which pins the commit only when it is a full sha.

## Test ids

Cards, answers and the scorer name a test the same way:

```text
<spec path from the repo root> > <describe titles> > <test title>
```

The parts are joined with `>` and a space on each side, the project name is left out, and a test outside any `describe` has just the path and the title. For example:

```text
tests/app/api/employeeSearch.spec.ts > api/v2/pim/employees GET > should combine the name and employee id filters with AND semantics
```

`failing-tests.ts` prints these ids for every test Playwright marks as unexpected (failed or timed out), except one interrupted because the whole run stopped:

```bash
node skills/failure-analyser/scripts/failing-tests.ts evidence-run-1/json-report/results.json
```

The mutator and the analyser both use it, so their ids always match.

## Analyser answer

One JSON file per failing build, `answer.json` in the analyser's working folder. Its contract is the JSON Schema (draft 2020-12) at `schema/answer.schema.json`: the skill writes to it, and the scorer validates every answer against it. Two things version it:

- `$id` is the schema's raw URL on the first release that shipped this exact contract, `https://raw.githubusercontent.com/s-petrov8/why-is-my-test-red/v0.1.0/schema/answer.schema.json`. A later release that leaves the schema unchanged keeps that `$id`; a release that changes it moves `$id` to its own tag in the same commit. The URL resolves once `v0.1.0` is tagged. A scorer in another repo keeps a copy of the file pinned to that release.
- `schema_version`, a required field of every answer, is the contract's own version, `1`. It goes up only when a change refuses an answer the previous version accepted; a new optional field keeps it. A checker for one version refuses an answer of another with one clear message.

```bash
node skills/failure-analyser/scripts/check-answer.ts answer.json
```

prints that the answer matches, or exits 1 with one line per broken rule, each naming where in the answer it broke. `json-schema.ts` supports only the keywords the schema uses. It walks the whole schema once, when `check-answer.ts` loads, and refuses any other keyword anywhere in it, so no rule is skipped for an answer that happens not to reach it.

The shape:

```json
{
    "schema_version": 1,
    "failing_build": <failing run id>,
    "groups": [
        {
            "tests": ["<test id>"],
            "verdict": "code change",
            "commit": "<full sha>",
            "confidence": 0.9,
            "leaning": null,
            "last_passed": {
                "run_id": <last passing run id>,
                "ohrm_sha": "<full sha>",
                "test_sha": "<full sha>"
            },
            "flake": false,
            "explanation": "<two or three plain sentences>",
            "evidence": ["<one concrete item from the logs, report or diff>"]
        }
    ]
}
```

- `schema_version`: `1`.
- `failing_build`: the run id of the build explained, as a number.
- `groups`: every failing test of the failing build, each in exactly one group. A group holds the tests that failed for one cause.
- `verdict`: `code change`, `test script problem`, `infra problem` or `undetermined`.
- `commit`: a full 40-character sha. For a code change, the app commit that broke the tests, always set; for a test script problem caused by a test-repo commit, that commit; otherwise `null`, and always `null` when the verdict is `infra problem` or `undetermined`.
- `confidence`: how strongly the evidence supports the verdict, from 0 to 1. The threshold is 0.7: below it the verdict is `undetermined`, and at or above it `leaning` is `null`.
- `leaning`: always present. When the confidence is below 0.7, the verdict the evidence leaned towards, as `{ "verdict": "...", "commit": "<full sha or null>" }`, or `null` when it leaned nowhere; otherwise `null`.
- `last_passed`: the last earlier build where the group's tests passed, as `{ "run_id", "ohrm_sha", "test_sha" }`, or `null` when none was found within 30 runs. Only builds whose app and test commits are ancestors of the failing build's count: a merged branch's builds count, and unmerged work on other branches, such as another branch on the fork, is skipped. `test_sha` is always set; `ohrm_sha` is `null` when that build ran a released image and its exact commit isn't recorded. When the group's tests passed last in different builds, it is the newest of them by creation time, since the commit that broke them all came after it. That holds only while the newer build also ran newer code: two counted builds can still be out of ancestor order, on two sides of a merge or because a later build ran an older commit, and then the evidence says so and the confidence is lower. Each test whose own last pass differs from `last_passed` gets an evidence line with its run and commits.
- `flake`: `true` when the group's tests both pass and fail on the same code. It is a flag beside the verdict, not a verdict.
- `explanation`: what went wrong, in plain words. For an intended app change the test didn't follow, it says to update the test if the change was intended.
- `evidence`: one or more concrete items, such as an error line, a log line with its timestamp, or a file and hunk from the diff.

The confidence rule is the one rule the schema leaves out: the scorer counts a group that breaks it as wrong instead of refusing the answer.

### Verdicts

- **Code change**: a change to the application since the last passing build broke the test, including dependency updates. An intended change the test didn't follow, such as a renamed button, is a code change too.
- **Test script problem**: the test itself is at fault, including a change to the test code and test data collisions.
- **Infra problem**: something outside the code and the test broke it, such as the environment or a third-party service.
- **Undetermined**: the evidence does not support any other verdict with a confidence of 0.7 or more.

## Analyser reasoning

Beside `answer.json`, the analyser writes `reasoning.md`, in plain words and 40 lines at most. It has one heading per group, in the order of `groups`, with the group's verdict and commit. Under each heading come the commits, app or test repo, that touch code the failing tests run through, one summary line with the counts of the other commits in each compared range, then the infra events found or none, then the test data. Each item says in one or two lines what pointed to that cause and whether it was ruled in, ruled out or, below the 0.7 threshold, the group's leaning, with the missing link. It is for a person checking the verdicts; the scorer doesn't read it.

## Answer card

One JSON file per fault, written by the mutator and kept off GitHub:

```json
{
    "fault_id": "<id>",
    "kind": "app_bug",
    "verdict": "code change",
    "commit": "<sha of the commit that holds the fault>",
    "passing_build": { "run_id": 0, "ohrm_ref": "<sha>" },
    "failing_build": { "run_id": 0, "ohrm_ref": "<sha>" },
    "failing_tests": ["<test id>"],
    "flake_tests": [],
    "what": "<what was changed, in one sentence>",
    "file": "<path of the changed file>"
}
```

- `kind`: what was planted, such as `app_bug`, `test_bug` or `infra`.
- `verdict`: the right verdict for the fault.
- `commit`: the commit that holds the fault. `null` for an infra problem.
- `failing_tests`: the ids of the tests the fault turns red, as `failing-tests.ts` prints them. Never the known flake.
- `flake_tests`: the ids of the known-flake tests that failed in the same build, as `failing-tests.ts` prints them. An empty list when none failed.

## Scoring

The scorer uses no AI, so the same answers always get the same score. It matches a card to an answer by the failing build's run id.

A fault is **found** when one group holds exactly the card's failing tests, no more and no fewer, the group's verdict is the card's verdict, and, for a code change, the group's commit matches the card's: one is a prefix of the other, at least 7 characters long, ignoring case.

Otherwise the row gives the first reason that applies:

- `no answer`: no answer has the card's failing build.
- `invalid answer`: the answer for the card's failing build isn't JSON or doesn't match the answer schema.
- `tests split across groups`: the fault's tests are in more than one group, whether or not some are also in no group.
- `tests missing`: some of the fault's tests are in no group.
- `extra tests in the group`: the group also holds a test from another cause.
- `breaks confidence rule`: the group says a verdict other than `undetermined` at a confidence below 0.7, or has a `leaning` at 0.7 or above. Such a group is invalid, and the scorer's `CONFIDENCE_THRESHOLD` matches the skill's.
- `undetermined`: the group's verdict is undetermined. It counts as not found, but apart from wrong answers.
- `wrong verdict`: the group's verdict differs from the card's.
- `wrong commit`: a code change group names a different commit.

**The known flake** is the `AND semantics` test in `tests/app/api/employeeSearch.spec.ts`. When a card lists it in `flake_tests`, it failed in that build and must be its own group with verdict `test script problem`. The report shows that row with the same reasons, but it is not a fault and is not counted in the totals. It is never one of a fault's tests, so a fault group that also holds it has extra tests.

The report also lists every answered test that is in neither `failing_tests` nor `flake_tests` of the build's cards, the flake included when no card says it failed, and every answer whose build has no card.

Totals: faults, found, wrong, undetermined and no answer.

Beside each fault the report prints the confidence of the groups holding its tests and, when set, their leaning. Neither changes the score: only the tests, the verdict and the commit decide it.

```bash
node analyser/score.ts <cards-dir> <answers-dir> [output.md]
```

It reads every `*.json` file in the two folders, prints the markdown report and, given a third argument, also writes it to that file. An answer that isn't JSON or doesn't match the answer schema counts as wrong, reason `invalid answer`, for every fault of its build, and the report lists its errors; scoring goes on with the other answers. Its build comes from its `failing_build` or, failing that, its file name. An answer without `schema_version`, written before the field existed, is read as version 1. A malformed card, such as one with the flake in `failing_tests` or another test in `flake_tests`, an invalid answer with no build in it or its file name, or two answers for one build, stops the scorer with exit code 2 and a message naming the file.
