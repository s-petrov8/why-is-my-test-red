# The analyser

The analyser explains why a CI build's tests failed. It sorts the failing tests into groups by cause, gives each group a verdict and backs the verdict with evidence from the build.

It only reads. It never reruns tests, starts builds, pushes or changes anything. It works from what the builds left behind, the CI history and the commits between builds.

An evaluation loop checks it. A mutator plants a fault in the app among harmless commits, CI runs the suite on the last passing app commit and on the faulty one, and the mutator writes an answer card. A fresh analyser explains the failing build, and a scorer compares its answer with the card. The mutator, the cards and the scorer live in a private evaluation repo, so the analyser can't read the answers it is judged against.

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
agent-run/
    run.sh               runs the agent inside its limits, for the action
    settings.json        the limits
    install.sh           installs Claude Code and its sandbox on the runner
schema/
    answer.schema.json       the answer.json contract
    report-text.schema.json  the contract for the analyser's texts in the report
    report.schema.json       the contract for everything the report shows
```

- `skills/failure-analyser/scripts/failing-tests.ts`: prints the id of every failing test in a Playwright JSON report.
- `skills/failure-analyser/scripts/tests-run.ts`: counts how many tests of each run ran, and prints the answer's `stopped_early` field.
- `skills/failure-analyser/scripts/source-lines.ts`: prints each failing test's error and the test code around each stack frame.
- `skills/failure-analyser/scripts/log-windows.ts`: lays out one run's app logs against its tests: the timeline with stretches of failures, restart and shutdown lines, and each failing test's log window.
- `skills/failure-analyser/scripts/trace-requests.ts`: lists a Playwright trace's requests from every context in time order.
- `skills/failure-analyser/scripts/history-outcomes.ts`: prints each failing test's outcome in an earlier build, looking in all of its reports.
- `skills/failure-analyser/scripts/test-root.ts`: prints the Playwright config's folder in the test repo, the prefix that turns a test id's spec path into a repo path.
- `skills/failure-analyser/scripts/config.ts`: prints a project's analyser config, `.github/why-is-my-test-red.yml`, as JSON.
- `skills/failure-analyser/scripts/check-answer.ts`: checks an `answer.json` against the answer schema, `schema/answer.schema.json`, with the small validator in `json-schema.ts` beside it; given the failing build's reports, also that every failing test is in exactly one group and that the runs that stopped early are named.
- `skills/failure-analyser/scripts/report-data.ts`: checks the analyser's texts for the report, finds the quoted lines in git and writes `report.json`.
- `skills/failure-analyser/scripts/report-page.ts`: draws `report.json` as a web page and as the text for the CI run page.
- `skills/failure-analyser/scripts/report-site.ts`: draws the reports of several builds as a small website, with a list of them.
- `skills/failure-analyser/scripts/prepare.ts`: in CI, gets everything the analyser needs before it starts, with no AI. `github.ts` reads GitHub's API, `playwright-reports.ts` turns HTML and blob reports into the JSON report's shape, `evidence.ts` lays the files out, `mask.ts` hides secrets and `zip.ts` reads zip files.
- `*.test.ts`: unit tests for all of them, run with `npm test`. `test-build.ts` makes up builds for them.

The skill runs its scripts from the plugin, as `${CLAUDE_SKILL_DIR}/scripts/<name>.ts`. Claude Code fills in that path when a session loads the skill with the Skill tool. The agent's own text names the plugin root as `${CLAUDE_PLUGIN_ROOT}`, which Claude Code fills in, and tells the agent to use it wherever the skill's text still holds the placeholder, as it does when the agent reads `SKILL.md` with the Read tool or gets the skill preloaded. Neither variable is set in the shell. From the repo it analyses, the analyser takes only the config.

Claude Code names a plugin's agent and skill `<plugin>:<name>`, so both are `why-is-my-test-red:failure-analyser`. The agent runs the skill on Sonnet with only Bash, Read and Write. With no other tools to describe, a run starts at about 8 k tokens instead of 55 k. Run it with `--plugin-dir` set to a checkout of this repo, from an empty working folder:

```bash
claude -p --plugin-dir <checkout of this repo> --agent why-is-my-test-red:failure-analyser --model sonnet --effort medium --tools Bash,Read,Write --strict-mcp-config --permission-mode bypassPermissions "Explain why CI run <run id> of <owner/repo> failed. Your working folder is <empty folder>."
```

A `claude` session started from the command line with the same `--plugin-dir` can also run it as a subagent of type `why-is-my-test-red:failure-analyser`, which preloads the skill. That session needs Bash, Read and Write itself, because a subagent gets only tools its parent has.

The scripts are TypeScript run with plain `node`, so they need Node 22.18 or later, which strips types by default. The `package.json` beside them marks them as ES modules, so they stay ESM in a plugin copy with no root `package.json`.

To install the plugin instead of loading it per session:

```bash
claude plugin marketplace add why-is-my-test-red/playwright
claude plugin install why-is-my-test-red@why-is-my-test-red
```

## Plugging a project in

The root `README.md` has the usual setup: one job in the workflow that runs the tests, and one secret. The job runs these steps:

1. It checks that there is a key and that the build isn't from a fork.
2. `prepare.ts` downloads the reports, earlier builds and code into the working folder, and hides secrets. Only this step and the one before it get the job's GitHub token. When there is nothing to explain, such as a build without a report, it writes the answer itself with a note that says what to do, and no AI runs.
3. The agent explains the build, inside its limits.
4. `check-answer.ts` checks the answer, and `report-page.ts` draws the report.

**What it needs from a build** is a Playwright report in any artifact: HTML, JSON or blob, under any name. When several hold the same tests, such as the parts of a split suite and the report merged from them, it reads each test once. Screenshots, page snapshots and traces come from the report. It skips videos.

**Earlier builds** are the runs of the same workflow on the failing build's line of history, up to 30, newest first, until each failing test has one where it passed. Runs from forks don't count. A green build without a report counts as a pass when it had the test, because many projects upload a report only when tests fail; the answer says that this is weaker.

**A pull request** is built merged into its target branch, so the code is read at that merge commit when GitHub still has it.

The action, `action.yml`, takes:

- `run_id`: the failed run of the calling repo to explain; empty means the run the job is in.
- `model`: the model passed to `claude --model`; empty means `sonnet`.
- `base_url`: another provider's Anthropic-compatible endpoint; empty means Anthropic's own. The key is then sent both as `x-api-key` and as a bearer token, and `oauth_token` isn't used.
- `allow_fork_runs`, default `false`: also analyse a run whose head repo isn't the calling repo.
- `agent_log`, default `false`: also upload the agent's log.
- `api_key`: the key for the endpoint, from a secret of any name. Give this or `oauth_token`.
- `github_token`: the token that reads the builds and the code; the job's own by default.
- `oauth_token`: a Claude subscription token from `claude setup-token`, for Anthropic's own endpoint. When both are set, Claude Code uses the API key.

Opus 5.5 needs Claude Code 2.1.280 or later; the action installs 2.1.341 (`agent-run/install.sh`).

GitHub downloads this repo with the action, at the release or commit the caller pinned, so a project runs the skill of its own release. The answer goes only to the run, unless the project publishes its reports as described below. The job summary holds the short version of the report and links to the full one, the artifact `why-is-my-test-red-<run_id>.html`, which opens in the browser. `answer.json`, `report.json` and `prepared.json` are in the artifact `analysis-<run_id>`. When the analyser wrote no report, the summary says so and gives what `answer.json` says of each group. An answer that breaks a rule of `check-answer.ts` fails the job, with the errors in the summary and in `answer-check.txt` in the artifact.

The caller's job sets the machine and the time limit. The action needs an Ubuntu runner, only GitHub's own are tested, and it stops the agent after 40 minutes. Give it a job of its own: it installs Node and Claude Code, and turns off an Ubuntu setting that its sandbox can't work with. Claude Code is installed while the evidence is collected.

**Limits on the agent.** `agent-run/run.sh` and `agent-run/settings.json` set them. Claude Code's sandbox runs every shell command of the agent, and no command can ask to leave it:

- **Network:** commands reach no other machine. Only Claude Code itself talks to the AI provider.
- **Files:** commands and the Write tool write only to the working folder. They can't change the plugin's scripts, which later steps run outside the sandbox.
- **Credentials:** commands don't get the provider's key, the subscription token or a GitHub token.

If the sandbox can't start, the agent doesn't either. The CI job `agent-limits` checks these limits on every pull request of this repo, with the real Claude Code and a made-up Claude API (`npm run test:limits`, on Linux).

**Secrets** in reports, traces, app logs and job logs become `[masked-24-characters]`: the values of `Authorization` and cookie headers, tokens of known kinds, values under a name such as `password`, `token` or `api_key`, passwords in addresses, and what a test types into a password field. `mask.ts` goes by names and shapes, so it can miss one. Screenshots and the repo's own files stay as they are.

### App logs, or an app in another repo

A project adds two things to the job above to give the analyser its app's logs, or when the app isn't in the test repo.

**A config**, `.github/why-is-my-test-red.yml` in the project's repo, as described under Inputs below.

**The evidence.** Each job of the suite uploads its reports, app logs and build record with the `upload-evidence` action, pinned to the same release as the analyser, after the tests run and whether they passed or not:

```yaml
- uses: why-is-my-test-red/playwright/.github/actions/upload-evidence@v1
  if: ${{ !cancelled() }}
  with:
      app-repo: https://github.com/<owner>/<app repository>
      app-ref: <the branch, tag or commit of the app that was built>
      run: 1
```

The action's own inputs, in `.github/actions/upload-evidence/action.yml`, name the report and log folders when they differ from Playwright's defaults. It needs Node 22.18 or later on the runner.

When the suite is split over several jobs, each job writes its own JSON report and runs this step with its part's number, such as `run: ${{ matrix.shard }}`.

The job's token reaches only the calling repo, so an app in another repo has to be public.

### A listener instead of a job

A workflow of its own can start the analysis when the suite's workflow fails, and explain an older run on request. `workflows` holds the suite workflow's `name:`:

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
        runs-on: ubuntu-24.04
        timeout-minutes: 60
        permissions:
            actions: read
            contents: read
        steps:
            - uses: why-is-my-test-red/playwright@v1
              with:
                  api_key: ${{ secrets.AI_API_KEY }}
                  run_id: ${{ inputs.run_id || github.event.workflow_run.id }}
```

A `workflow_run` listener gets the base repo's secrets even when the run it follows came from a stranger's pull request. So the action first reads the run's head repo, and when it isn't the calling repo it skips the analysis with a notice in the summary, unless the caller sets `allow_fork_runs: true`.

**Public reports.** GitHub shows a run's summary and files only to people who are signed in. A project that wants everyone to be able to read its reports can put them on its GitHub Pages site. Set Source to GitHub Actions in the repo's settings under Pages, and give the listener above a second job:

```yaml
publish:
    needs: analyse
    permissions:
        actions: read
        pages: write
        id-token: write
    uses: why-is-my-test-red/playwright/.github/workflows/publish.yml@v1
```

The site, `https://<owner>.github.io/<repo>/`, lists the failed builds and has a page for each report. The job links to the new page in its summary and in the run's graph.

- **Anyone can read it, also when the repo is private.** The reports quote lines of code, names of tests and values from the build. The pages ask search engines to leave them out. With `allow_fork_runs`, reports on strangers' pull requests are on it too.
- **It replaces whatever else the repo has on GitHub Pages.**
- It holds the reports of the listener's 50 newest runs, as long as their artifact `analysis-<run_id>` exists: 90 days, or less when the repo's own limit is lower. To take a report off, delete that artifact. It is gone from the site once the next report is published.

The workflow `publish.yml` runs no AI. It takes the artifacts only from the listener's runs on the repo's own code, because a stranger's pull request can upload a file under any name. `report-site.ts` reads nothing but `report.json` from them, checks it against its schema and draws every page itself. Only the job that hands the finished site to GitHub has the rights to publish.

## Inputs

The analyser gets two things: the failing build's run id and the test repo, the `owner/repo` the run belongs to.

The test repo's `.github/why-is-my-test-red.yml` tells the analyser where things are. In CI it is optional: without it, `prepare.ts` takes the workflow from the run and the test code from the spec files' folder, and there are no app logs.

- `test_workflow`: the workflow file whose runs are the builds, such as `orangehrm-suite.yml`.
- `artifact_prefix`: each run's artifact is this prefix and the run number, `evidence-run-N`.
- `test_paths`: the test code, as git pathspecs. A change under them is a test change; when the app and the tests share a repo, a commit outside them is an app change.
- `logs`: each app log in an artifact, with a line on what it holds.

The analyser reads the config at the failing build's test commit, so an old build is read with the config it had. A test commit older than the file is read with the config on the default branch.

It reads the app repo URL and the app commit from the failing build's `why-is-my-test-red-build.json`; without that file, in CI, the app is in the test repo. For each failing test it finds the last earlier build on the failing build's line of history where that test passed, by walking up to 30 earlier runs of the workflow, newest first, and compares the code of the two builds. Different tests can have different last passing builds.

In CI, `prepare.ts` reads the newest earlier build alone, then six at a time, until every failing test has a pass. A repo above 500 MB is cloned without the content of old files: the folder then holds every commit, but only the failing build's files and the changes since each last pass.

With a config, each build uploads one artifact per run, `evidence-run-N`, through `.github/actions/upload-evidence`, with:

- `json-report/results.json`: the Playwright JSON report.
- `playwright-report/`: the HTML report, with traces.
- `test-results/`: per failing test, its error context, screenshot, video and trace.
- `app-logs/containers.log`: the app and database container logs, with timestamps.
- `app-logs/orangehrm/`: OrangeHRM's own logs.
- `why-is-my-test-red-build.json`, at the root: which code ran, with `app_repo`, `app_ref`, `app_sha`, `test_repo` and `test_sha`, both commits pinned. A build from a released image records its release tag as `app_ref` and the tag's commit as `app_sha`. An older build has `app-logs/build-info.json` instead, with `ohrm_repo`, `ohrm_ref`, `ohrm_sha`, `ohrm_version` and `test_sha`, and empty `ohrm_repo`, `ohrm_ref` and `ohrm_sha` for an image tag. When both files are missing, the run's log and `gh run view <id> --json headSha` give most of the same facts, but the comparison is weaker: the log records the app ref, which pins the commit only when it is a full sha.

## Test ids

Answers name a test this way, and the evaluation's cards and scorer use the same ids:

```text
<spec path from the Playwright config's folder> > <describe titles> > <test title>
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

The config's folder is the repo root here, so an id's spec path is also its repo path. A suite whose config sits in a subfolder, such as `e2e/playwright.config.ts`, has ids relative to `e2e/`. `test-root.ts` finds that folder from the report's config path and the test repo's file list. When several of the repo's configs fit, it keeps the folder that holds the report's spec files, then the one the GitHub Actions checkout folder (`<repo name>/<repo name>/`) points at, and otherwise exits 3 naming the candidates. The analyser puts it in front of an id's spec path wherever it reads git:

```bash
git ls-tree -r -z --name-only HEAD | node skills/failure-analyser/scripts/test-root.ts evidence-run-1/json-report/results.json <owner/repo>
```

## Analyser answer

One JSON file per failing build, `answer.json` in the analyser's working folder. Its contract is the JSON Schema (draft 2020-12) at `schema/answer.schema.json`: the skill writes to it, and the evaluation's scorer validates every answer against it. Two things version it:

- `$id` is the schema's raw URL on the first release that shipped this exact contract, `https://raw.githubusercontent.com/s-petrov8/why-is-my-test-red/v0.2.0/schema/answer.schema.json`. A later release that leaves the schema unchanged keeps that `$id`; a release that changes it moves `$id` to its own tag in the same commit. The URL resolves once `v0.2.0` is tagged. The scorer in the evaluation repo keeps a copy of the file pinned to a release; an answer without `schema_version` counts as version 1.
- `schema_version`, a required field of every answer, is the contract's own version, `2`. It goes up only when a change refuses an answer the previous version accepted; a new optional field keeps it. A checker for one version refuses an answer of another with one clear message.

```bash
node skills/failure-analyser/scripts/check-answer.ts answer.json
```

checks the answer against the schema and that each group's `first_failing` fits its `last_passed`: both set or both `null`, newer than `last_passed`, and not newer than the failing build. It also checks that `commits_since_last_pass` is set exactly when `last_passed` is, and the 0.85 cap above 32 commits with its evidence line, and that a group whose app and test disagree has an evidence line starting `Looks intended: `. It prints that the answer matches and one line per group, or exits 1 with one line per broken rule, each naming where in the answer it broke. `json-schema.ts` supports only the keywords this repo's schemas use. It walks the whole schema once, when the script that uses it loads, and refuses any other keyword anywhere in it, so no rule is skipped for a file that happens not to reach it.

One more option checks the answer against the build. The skill and the action give it whenever a run of the failing build has a report.

```bash
node skills/failure-analyser/scripts/check-answer.ts answer.json \
    --reports evidence/failing/<artifact prefix>*/json-report/results.json
```

`--reports` takes every run's report of the failing build and checks that each failing test, as `failing-tests.ts` lists it, is in exactly one group, that no group holds any other id, and that `stopped_early` holds the runs that stopped early with their numbers, as `tests-run.ts` counts them. A report's run number is the number that ends its artifact's name. Each broken rule is one line naming the rule and where it broke; a group is named by its number from 1 and its index in `groups`. On success it prints one line per group: its number, test count, verdict (with the leaning for an undetermined group), short commit and confidence. Exit 2 means a usage error, or a report that could not be read.

The shape:

```json
{
    "schema_version": 2,
    "failing_build": <failing run id>,
    "stopped_early": [{ "run": 1, "tests_ran": 60, "tests_total": 120 }],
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
            "first_failing": {
                "run_id": <first failing run id>,
                "ohrm_sha": "<full sha>",
                "test_sha": "<full sha>"
            },
            "commits_since_last_pass": 12,
            "flake": false,
            "explanation": "<two or three plain sentences>",
            "evidence": ["<one concrete item from the logs, report or diff>"]
        }
    ]
}
```

- `schema_version`: `2`.
- `failing_build`: the run id of the build explained, as a number.
- `stopped_early`: one entry for each run of the build in which at least one test didn't run, with the run number, the tests that ran and the tests in total; `[]` when every run was full. Tests skipped with `test.skip` or `test.fixme` are in neither number. A test didn't run when it has no result, or when its last result is `interrupted` or, without a skip annotation, `skipped`. The reason doesn't matter: a time limit, a maximum of failures, an interrupt, or a failed setup project or `beforeAll` hook that kept other tests from running. A run with no report has no entry.
- `groups`: every failing test of the failing build, each in exactly one group. A group holds the tests that failed for one cause.
- `verdict`: `code change`, `app and test disagree`, `test script problem`, `infra problem` or `undetermined`.
- `commit`: a full 40-character sha. For a code change, or when app and test disagree, the app commit that broke the tests, always set; for a test script problem caused by a test-repo commit, that commit; otherwise `null`, and always `null` when the verdict is `infra problem` or `undetermined`.
- `confidence`: how strongly the evidence supports the verdict, from 0 to 1. The threshold is 0.7: below it the verdict is `undetermined`, and at or above it `leaning` is `null`.
- `leaning`: always present. When the confidence is below 0.7, the verdict the evidence leaned towards, as `{ "verdict": "...", "commit": "<full sha or null>" }`, or `null` when it leaned nowhere; otherwise `null`.
- `last_passed`: the last earlier build where the group's tests passed, as `{ "run_id", "ohrm_sha", "test_sha" }`, or `null` when none was found within 30 runs. Only builds whose app and test commits are ancestors of the failing build's count: a merged branch's builds count, and unmerged work on other branches, such as another branch on the fork, is skipped. `test_sha` is always set; `ohrm_sha` is `null` when that build ran a released image and its exact commit isn't recorded. When the group's tests passed last in different builds, it is the newest of them by creation time, since the commit that broke them all came after it. That holds only while the newer build also ran newer code: two counted builds can still be out of ancestor order, on two sides of a merge or because a later build ran an older commit, and then the evidence says so and the confidence is lower. Each test whose own last pass differs from `last_passed` gets an evidence line with its run and commits.
- `first_failing`: the first failing build, in the same form: the first counted build after `last_passed` where a test of the group failed for the group's cause. A failure with another cause in between doesn't count: when a test passes in build 1, fails in build 2 while the database is down and fails from build 3 on because of a commit, it is build 3. When the group names a commit, the first failing build contains it. It is the failing build itself when no earlier build failed for the cause, and `null` exactly when `last_passed` is.
- `commits_since_last_pass`: how many app and test commits lie after `last_passed`, up to the failing build, counted by git; `null` exactly when `last_passed` is. When the app and the tests share a repo, each commit counts once. The analyser was tested with at most 32. Above that, a group that names a commit has a confidence of at most 0.85 and an evidence line starting with the number, such as `50 commits since the last pass, more than the 32 tested, so the confidence is at most 0.85`. A group that names no commit is not capped for this.
- `flake`: `true` when the group's tests both pass and fail on the same code. It is a flag beside the verdict, not a verdict.
- `explanation`: what went wrong, in plain words. When no pass was found, it says why: the test is new, there are no earlier builds, older builds' files are deleted, or there was no pass in the last 30 builds, or however many there are. When app and test disagree, it says what to change on each side.
- `evidence`: one or more concrete items, such as an error line, a log line with its timestamp, or a file and hunk from the diff. When app and test disagree, one starts with `Looks intended: ` and quotes what shows the app's change was deliberate.

The schema leaves out the 0.7 confidence rule: the scorer counts a group that breaks it as wrong instead of refusing the answer.

### Verdicts

- **Code change**: a change to the application since the last passing build broke the test, including dependency updates.
- **App and test disagree**: a commit changed the app on purpose, the app does what the commit set out to do, and a test that passed before doesn't fit it, such as a renamed button the test looks for by its old name. Either side can be changed, and the evidence can't say which one the team wants. It needs a commit, an earlier pass and evidence that the change was deliberate; without that evidence it is a code change. Not knowing the cause is undetermined.
- **Test script problem**: the test itself is at fault, including a change to the test code and test data collisions. When the test was edited and the app it uses changed too, the edit is at fault only if the test as it was before would still pass on the new app.
- **Infra problem**: something outside the code and the test broke it, such as the environment or a third-party service.
- **Undetermined**: the evidence does not support any other verdict with a confidence of 0.7 or more.

## The report

People read a report, drawn from `answer.json`, facts from git and the builds, and a few short texts by the analyser. Each group is a card with:

- what fails and since which build, the verdict and how sure the analyser is;
- a timeline: a green dot for the last passed build, a diamond for the commit, and a red dot for each build that failed for the cause since, up to the failing one. A red ring is a build that failed for another reason, a grey ring one with no result for these tests. Dots and diamond link to their builds and commit. Only builds on the failing build's line of history are on it;
- the cause in one or two sentences;
- when app and test disagree, what happened step by step, with the commits;
- in which browsers the tests fail and pass, when the build ran several Playwright projects;
- the exact line of the commit that broke the tests, linked to its place on the commit's page;
- what the tests expected and what they got;
- for an undetermined group, what is missing;
- for a code change, a test script problem or an undetermined group with a known fix, a button that copies a prompt for the fix;
- when app and test disagree, both ways out, each with its own prompt: fix the test if the change was intended, bring back the app's old behaviour if it wasn't.

The cards go from the oldest problem to the newest. A report with three groups or more starts with an overview of what broke when: a row for each group and a column for each build, with the marks of the timelines. On the web page, a row leads to its card. On the CI run page, the details of each group are folded away under the overview.

It is made in three steps:

1. **`report-text.json`**, the analyser's texts, one entry per group in the order of `groups`. Its contract is `schema/report-text.schema.json`, and `SKILL.md` says how to write each field.
2. **`report.json`**, everything the report shows. Its contract is `schema/report.schema.json`. The analyser runs `report-data.ts` to make it:

    ```bash
    node skills/failure-analyser/scripts/report-data.ts <working folder> --repo <owner/repo>
    ```

    The script checks that the texts fit `answer.json`. It looks each quoted line up in the commit's own diff and takes the text and the line number from git, so a line that isn't in the commit is refused. It checks that the commits of a story are in the failing build's code and in order, and takes their dates from git. It reads each build's result from the reports the analyser downloaded, and puts the prompt together. It exits 1 with one line per error, for the analyser to fix.

3. **The report itself**, which `report-page.ts` draws with no AI, as a web page and as a short version for the CI run page:

    ```bash
    node skills/failure-analyser/scripts/report-page.ts report.json --html report.html --summary summary.md --report-url <the web page's address>
    ```

    GitHub's run page takes only Markdown and strips buttons, so the short version has the timeline, the line and both values, and links to the web page for the prompt. The web page is one file that loads nothing from elsewhere. The script checks `report.json` against its schema, escapes every text and builds every link itself, because the file comes out of the agent's sandbox.

The prompt holds the analyser's own words and the names of commits, files and repos. It holds no text from logs, reports, pages or commit messages, because a coding agent that can change code will read it. It asks that agent to check the cause against the code first. When app and test disagree there are two, and each says whether the change was intended. An undetermined group has one only when the evidence shows what to change but not which change caused it; it says that the cause isn't certain and blames no commit. There is none for an infra problem.

The CI job `sample-report` draws two made-up reports on every pull request of this repo, from `skills/failure-analyser/scripts/fixtures/report-page/`. The scorer reads only `answer.json`.

## Evaluation

The evaluation repo is private and local; nothing in this repo holds its cards, answers or scores. Its mutator writes one answer card per planted fault, with the failing build, the tests the fault turns red, the right verdict and, for a code change, the commit. When the suite's known flaky test fails in that build, it gets a card of its own. The scorer, which uses no AI, counts a fault found when one group of the answer holds exactly the card's tests, with the card's verdict and, for a code change, a commit that matches to at least 7 characters. `app and test disagree` counts as a code change there, so cards need no label of their own for it. A group that breaks the confidence rule counts as wrong. The flake's card is judged the same way but left out of the totals. Beside found, it reports a confidence score: the average Brier penalty of the confidence the answer gave each fault, which is low when right answers are confident and wrong ones doubtful. The skill caps a group's confidence at 0.85 when its evidence is mixed or it names one of more than 32 commits, so a doubtful group shows it. The scorer knows nothing about OrangeHRM: what is right comes only from the cards.
