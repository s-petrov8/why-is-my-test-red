# why-is-my-test-red

A Claude Code plugin that explains why a CI build's Playwright tests failed. It groups the failing tests by cause and gives each group a verdict, a confidence and evidence from the build's test output and application logs, the CI history and the commits between the last passing build and the failing one.

For each cause you get a card with a timeline of the builds, the commit and its exact line that broke the tests, what the tests expected and got, and a button that copies a prompt for the fix. With several causes, an overview at the top shows what broke when.

`analyser/README.md` describes the analyser, its config, the evidence a build uploads, the answer format and how it is evaluated. An example project that uses it, a Playwright suite against OrangeHRM, lives in [s-petrov8/orangehrm](https://github.com/s-petrov8/orangehrm) under `e2e/`.

## What's here

- `.claude-plugin/`: the plugin manifest and a one-plugin marketplace.
- `agents/failure-analyser.md`: the agent that runs the skill.
- `skills/failure-analyser/`: the analyser's method, `SKILL.md`, and the scripts it runs, with their unit tests.
- `schema/answer.schema.json`: the contract for the `answer.json` the analyser writes.
- `schema/report-text.schema.json` and `schema/report.schema.json`: the contracts for the report's texts and for everything it shows.
- `agent-run/`: runs the agent in CI inside its limits on network, files and credentials, with a test of them.
- `.github/workflows/analyse.yml`: a reusable workflow that runs the analyser on a failed build of the calling repo.
- `.github/workflows/publish.yml`: a reusable workflow that puts the reports on the calling repo's GitHub Pages site, for people without a GitHub account.
- `.github/actions/upload-evidence/`: the action a project's builds use to upload the evidence the analyser reads.
- `.github/workflows/ci.yml`: runs the script tests, the type check, the format check and the test of the agent's limits, lints the workflows, and draws two sample reports.

## Use it

Run it from an empty working folder, with `--plugin-dir` set to a checkout of this repo:

```bash
claude -p --plugin-dir <checkout> --agent why-is-my-test-red:failure-analyser --model sonnet --effort medium --tools Bash,Read,Write --strict-mcp-config --permission-mode bypassPermissions "Explain why CI run <run id> of <owner/repo> failed. Your working folder is <empty folder>."
```

In CI, a project calls `.github/workflows/analyse.yml` from a listener workflow, pinned to a release. `analyser/README.md` has the setup, and how to make the reports public.

## Known limits

These cases are not tested, or hardly. Double-check the answer when one of them applies:

- **A lucky failure:** a test that failed by chance in an earlier build, before a commit really broke it. The analyser may name the wrong first failing build.
- **An old cause:** a cause more than three builds back, a last pass near the limit of 30 builds, or earlier builds whose CI files are deleted.
- **Many commits:** more than 32 commits since the last pass. One build with 42 was explained correctly; hundreds were never tried. A group that names one of more than 32 commits has a confidence of at most 0.85 and says why.
- **Sonnet:** the default model, in CI on the current rules and on causes several builds back. The builds checked in CI with the current rules ran on Opus 5.5, which the `model` input selects.
- **A crashed build:** the tests that ran are counted for any kind of stop, but the only stopped build explained from start to finish hit a time limit.

These setups go wrong today:

- **A suite split over several jobs:** the analyser reads only one part of each earlier build, so a test from another part looks new. Run the whole suite in one job.
- **Several browsers in one build:** a test's id doesn't hold its browser, so the answer can't say in which one it failed.
- **App logs with a time it can't read:** no log line is then matched to a test. `docker compose logs --timestamps` adds a time it can.

## Develop

Needs Node 22.18 or later.

```bash
npm ci
npm test
npm run typecheck
npm run format:check
```

## License

MIT, see `LICENSE`.
