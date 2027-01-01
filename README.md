# why-is-my-test-red

A Claude Code plugin that explains why a CI build's Playwright tests failed. It groups the failing tests by cause and gives each group a verdict, a confidence and evidence from the build's test output and application logs, the CI history and the commits between the last passing build and the failing one.

For each cause you get a card with a timeline of the builds, the commit and its exact line that broke the tests, what the tests expected and got, and a button that copies a prompt for the fix. With several causes, an overview at the top shows what broke when.

## Add it to your project

You need Playwright tests that run in GitHub Actions, in the same repo as the app they test, and a key from your AI provider. That is an [Anthropic API key](https://platform.claude.com/settings/keys), or one from [another provider](#use-another-ai-provider).

1. Add the key to your repo as a secret named `AI_API_KEY`, under Settings, Secrets and variables, Actions. Any other name works too, when the job below uses it.
2. Add this job to the workflow that runs your tests. `needs` names your test job:

```yaml
why-is-my-test-red:
    needs: test
    if: failure()
    runs-on: ubuntu-24.04
    timeout-minutes: 60
    permissions:
        actions: read
        contents: read
    steps:
        - uses: why-is-my-test-red/playwright@v1
          with:
              api_key: ${{ secrets.AI_API_KEY }}
```

When a build fails, its page on GitHub then shows why, with a link to the full report.

Your test job has to upload its report, also when tests fail. Playwright's own GitHub workflow already does. If yours doesn't, add this as its last step:

```yaml
- uses: actions/upload-artifact@v7
  if: ${{ !cancelled() }}
  with:
      name: playwright-report
      path: playwright-report/
```

An HTML, JSON or blob report all work, and so do a suite split over several jobs, several browsers and pull requests. With `trace: 'on-first-retry'` and `retries`, Playwright's defaults for CI, the analyser also sees the requests your app made.

It can say since when a test fails only if earlier builds left a report too, or were green. The first analysis in a new repo has little to compare with.

## What it reads, and where it goes

| What                                                                                | Why                                    | Where it goes                                             |
| ----------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------- |
| The failed build's test report, screenshots, traces and the logs of its failed jobs | To see what failed                     | The parts the AI opens go to your AI provider             |
| Reports of up to 30 earlier builds of the same workflow                             | To find when each test last passed     | The same                                                  |
| Your repo's code and commits, up to the one that was built                          | To find the change that broke the test | The same                                                  |
| The API key                                                                         | To ask the AI                          | Only to that provider. The AI's own commands don't get it |

- **It only reads.** It never reruns tests, starts builds, comments or changes code. The job's token can only read.
- **The AI has no network.** A script downloads everything first. The AI's commands then run in a sandbox that reaches no other machine and writes to one folder.
- **Secrets are hidden first.** Sign-in headers, cookies, known kinds of tokens and values named like a password are replaced in reports, traces and logs. This goes by names and shapes, so it can miss one, and it doesn't cover screenshots or your code. Don't test with real passwords.
- **The answer stays in your repo:** on the build's page and in two files on it, which GitHub keeps for up to 90 days. Whoever can see your builds can read them. In a public repo, that is everyone with a GitHub account.
- **Pull requests from forks aren't analysed.** GitHub gives them no key.

Your provider's terms say how long it keeps what it gets.

## Settings

All are optional, under `with:` beside `api_key`:

- `model`: `sonnet` by default. `opus` costs more.
- `run_id`: another failed run to explain, instead of the one the job is in.
- `agent_log`: `true` also uploads the AI's whole log, to find out why an answer is wrong.

`analyser/README.md` has the rest: how to use a Claude subscription, add your app's logs, analyse from a separate workflow, and put the reports on a website.

## Use another AI provider

The analyser runs on Claude Code, so a provider works when it has an Anthropic-compatible endpoint. Give its address and one of its models beside its key:

```yaml
with:
    api_key: ${{ secrets.AI_API_KEY }}
    base_url: https://<your provider's Anthropic-compatible endpoint>
    model: <one of its models>
```

The key goes along both as `x-api-key` and as a bearer token, because providers differ in which one they read. Anthropic [doesn't support](https://code.claude.com/docs/en/llm-gateway) other models in Claude Code, so an answer can be worse or a run can fail.

## Known limits

These cases don't work yet:

- **App and tests in two repos**, unless the project has a config and uploads its evidence with this repo's action.
- **Your own runners, GitHub Enterprise Server and other CI systems.** Only GitHub's own Ubuntu runners are tested.

These are not tested, or hardly. Double-check the answer when one of them applies:

- **A lucky failure:** a test that failed by chance in an earlier build, before a commit really broke it. The analyser may name the wrong first failing build.
- **An old cause:** a cause more than three builds back, a last pass near the limit of 30 builds, or earlier builds whose files are deleted.
- **Many commits:** more than 32 commits since the last pass. One build with 42 was explained correctly; hundreds were never tried. A group that names one of more than 32 commits has a confidence of at most 0.85 and says why.
- **A crashed build:** the tests that ran are counted for any kind of stop, but the only stopped build explained from start to finish hit a time limit.
- **App logs with a time it can't read:** no log line is then matched to a test. `docker compose logs --timestamps` adds a time it can.

## What's in this repo

- `.claude-plugin/`, `agents/`, `skills/failure-analyser/`: the Claude Code plugin, with the analyser's method, `SKILL.md`, and its scripts.
- `agent-run/`: runs the AI inside its limits on network, files and credentials, with a test of them.
- `schema/`: the contracts for the answer and the report.
- `action.yml`: the GitHub action. `.github/workflows/publish.yml`: the workflow that puts reports on a website. `.github/actions/upload-evidence/`: the action for app logs and an app in another repo.
- `playwright-versions/`: checks that the reports of several Playwright versions can be read.

`analyser/README.md` describes how it all works. An example project with app logs, a Playwright suite against OrangeHRM, lives in [s-petrov8/orangehrm](https://github.com/s-petrov8/orangehrm) under `e2e/`.

## Develop

Needs Node 22.18 or later.

```bash
npm ci
npm test
npm run typecheck
npm run format:check
```

To run the analyser on your own machine, start it in an empty folder, with `--plugin-dir` set to a checkout of this repo. It then downloads what it needs itself, with your `gh` sign-in:

```bash
claude -p --plugin-dir <checkout> --agent why-is-my-test-red:failure-analyser --model sonnet --effort medium --tools Bash,Read,Write --strict-mcp-config --permission-mode bypassPermissions "Explain why CI run <run id> of <owner/repo> failed. Your working folder is <empty folder>."
```

## License

MIT, see `LICENSE`.
