import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    answerErrors,
    coverageErrors,
    disagreeErrors,
    groupTable,
} from './check-answer.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'check-answer.ts');
const fixtures = path.join(here, 'fixtures', 'check-answer');
// Run 1 of the build fails BALANCE and BY_NAME; run 2 fails BALANCE and BY_ID.
const RUN_1 = path.join(fixtures, 'run-1.json');
const RUN_2 = path.join(fixtures, 'run-2.json');
// One run with retries: BALANCE fails both attempts; BY_NAME fails, then passes.
const RETRIES = path.join(fixtures, 'retries.json');
const BALANCE =
    'tests/app/api/leaveBalance.spec.ts > api/v2/leave balance and entitlements > should refuse leave without an entitlement and not offer the leave type';
const BY_NAME =
    'tests/app/functional/employeeList.spec.ts > functional PIM employee list search > should find the employee by name';
const BY_ID =
    'tests/app/functional/employeeList.spec.ts > functional PIM employee list search > should find the employee by employee id';

const group = {
    tests: ['tests/app/api/login.spec.ts > login > works'],
    verdict: 'code change',
    commit: SHA,
    confidence: 0.9,
    leaning: null,
    last_passed: { run_id: 1000, ohrm_sha: SHA, test_sha: SHA },
    first_failing: { run_id: 1001, ohrm_sha: SHA, test_sha: SHA },
    commits_since_last_pass: 3,
    flake: false,
    explanation: 'e',
    evidence: ['x'],
};

function answerOf(...groups: unknown[]): Record<string, unknown> {
    return {
        schema_version: 2,
        failing_build: 1001,
        stopped_early: [],
        groups,
    };
}

function stoppedReport(name: string): string {
    return path.join(here, 'fixtures', 'tests-run', `${name}.json`);
}
// The failing test of every tests-run report but failed-setup, which has SIGN_IN.
const PAST_DATE = 'tests/leave.spec.ts > leave > should refuse a past date';
const SIGN_IN = 'tests/auth.setup.ts > should sign in';
const STOPPED = { run: 1, tests_ran: 3, tests_total: 5 };

/** An answer for the two fixture runs: a code change and an infra problem. */
const covered = answerOf(
    { ...group, tests: [BALANCE] },
    {
        ...group,
        tests: [BY_NAME, BY_ID],
        verdict: 'infra problem',
        commit: null,
    }
);

function check(
    answer: unknown,
    options: { reports?: string[] } = {}
): { status: number | null; stdout: string; output: string } {
    const root = mkdtempSync(path.join(tmpdir(), 'check-answer-'));
    const file = path.join(root, 'answer.json');
    writeFileSync(file, JSON.stringify(answer));
    const args = [script, file];
    if (options.reports) args.push('--reports', ...options.reports);
    const run = spawnSync(process.execPath, args, { encoding: 'utf8' });
    rmSync(root, { recursive: true, force: true });
    return {
        status: run.status,
        stdout: run.stdout,
        output: run.stdout + run.stderr,
    };
}

void describe('check-answer command line', () => {
    void it('exits 0 for an answer that matches the schema', () => {
        const run = check(answerOf(group));
        assert.equal(run.status, 0, run.output);
        assert.match(run.output, /matches schema\/answer\.schema\.json/);
    });

    void it('exits 1 and names each broken rule', () => {
        const run = check(answerOf({ ...group, verdict: 'regression' }));
        assert.equal(run.status, 1);
        assert.match(
            run.output,
            /does not match schema\/answer\.schema\.json:\n- groups\[0\]\.verdict is "regression", not one of/
        );
    });

    void it('refuses an answer without schema_version or with another', () => {
        const missing = check({
            failing_build: 1001,
            stopped_early: [],
            groups: [group],
        });
        assert.equal(missing.status, 1);
        assert.match(missing.output, /- schema_version is missing\./);
        const other = check({
            schema_version: 1,
            failing_build: 1001,
            groups: [group],
        });
        assert.equal(other.status, 1);
        assert.match(
            other.output,
            /- schema_version is 1; this checker validates version 2\./
        );
    });

    void it('refuses a short sha in each commit field', () => {
        const short = 'abc1234';
        const answers = [
            { ...group, commit: short },
            {
                ...group,
                verdict: 'undetermined',
                commit: null,
                confidence: 0.5,
                leaning: { verdict: 'code change', commit: short },
            },
            {
                ...group,
                last_passed: { ...group.last_passed, ohrm_sha: short },
            },
            {
                ...group,
                last_passed: { ...group.last_passed, test_sha: short },
            },
            {
                ...group,
                first_failing: { ...group.first_failing, ohrm_sha: short },
            },
        ];
        const fields = [
            'commit',
            'leaning.commit',
            'last_passed.ohrm_sha',
            'last_passed.test_sha',
            'first_failing.ohrm_sha',
        ];
        answers.forEach((answer, i) => {
            const run = check(answerOf(answer));
            assert.equal(run.status, 1, fields[i]);
            assert.ok(
                run.output.includes(
                    `- groups[0].${fields[i]} is "abc1234", which does not match ^[0-9a-f]{40}$.`
                ),
                run.output
            );
        });
    });

    void it('exits 2 with a usage line when the file is missing', () => {
        const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
        assert.equal(run.status, 2);
        assert.match(run.stderr, /Usage/);
        const noReports = spawnSync(
            process.execPath,
            [script, 'answer.json', '--reports'],
            { encoding: 'utf8' }
        );
        assert.equal(noReports.status, 2);
        assert.match(noReports.stderr, /Usage/);
    });

    void it('prints the group table on success', () => {
        const run = check(covered, { reports: [RUN_1, RUN_2] });
        assert.equal(run.status, 0, run.output);
        assert.match(
            run.stdout,
            /\ngroup +tests +verdict +commit +confidence\n1 +1 +code change +012345678 +0\.9\n2 +2 +infra problem +- +0\.9\n$/
        );
    });

    void it('exits 2 when a report cannot be read', () => {
        const run = check(covered, { reports: [path.join(fixtures, 'none')] });
        assert.equal(run.status, 2);
        assert.match(run.output, /none: ENOENT/);
    });
});

void describe('check-answer --reports', () => {
    void it('accepts every failing test of every run in exactly one group', () => {
        const run = check(covered, { reports: [RUN_1, RUN_2] });
        assert.equal(run.status, 0, run.output);
        assert.match(
            run.stdout,
            /Each of the 3 failing tests of 2 report\(s\) is in exactly one group\./
        );
    });

    void it('names a failing test of a later run that is in no group', () => {
        const run = check(answerOf({ ...group, tests: [BALANCE, BY_NAME] }), {
            reports: [RUN_1, RUN_2],
        });
        assert.equal(run.status, 1);
        assert.ok(
            run.output.includes(
                `- coverage: "${BY_ID}" fails but is in no group.`
            ),
            run.output
        );
    });

    void it('needs a test that failed in one run and passed in another', () => {
        const run = check(
            answerOf(
                { ...group, tests: [BALANCE] },
                { ...group, tests: [BY_ID] }
            ),
            { reports: [RUN_1, RUN_2] }
        );
        assert.equal(run.status, 1);
        assert.ok(
            run.output.includes(
                `- coverage: "${BY_NAME}" fails but is in no group.`
            ),
            run.output
        );
    });

    void it('counts a test that failed every retry and not one that passed on a retry', () => {
        const retried = check(answerOf({ ...group, tests: [BALANCE] }), {
            reports: [RETRIES],
        });
        assert.equal(retried.status, 0, retried.output);
        const flaky = check(answerOf({ ...group, tests: [BALANCE, BY_NAME] }), {
            reports: [RETRIES],
        });
        assert.equal(flaky.status, 1);
        assert.ok(
            flaky.output.includes(
                `- coverage: group 1 (groups[0]) holds "${BY_NAME}", which is not a failing test of the reports.`
            ),
            flaky.output
        );
    });

    void it('prints schema errors and rule errors from one run', () => {
        const run = check(
            answerOf({ ...group, tests: [BALANCE], verdict: 'regression' }),
            { reports: [RUN_1] }
        );
        assert.equal(run.status, 1);
        assert.match(
            run.output,
            /does not match schema\/answer\.schema\.json:\n- groups\[0\]\.verdict is "regression"/
        );
        assert.match(run.output, /answer\.json breaks these rules:\n/);
        assert.ok(
            run.output.includes(
                `- coverage: "${BY_NAME}" fails but is in no group.`
            ),
            run.output
        );
    });

    void it('names a test in two groups and a test that did not fail', () => {
        const errors = coverageErrors(
            answerOf(
                { ...group, tests: [BALANCE, BY_NAME] },
                { ...group, tests: [BY_NAME, 'a > b'] }
            ),
            [BALANCE, BY_NAME]
        );
        assert.deepEqual(errors, [
            `coverage: "${BY_NAME}" is in group 1 (groups[0]) and group 2 (groups[1]); keep it in one.`,
            'coverage: group 2 (groups[1]) holds "a > b", which is not a failing test of the reports.',
        ]);
    });
});

void describe('check-answer on a build that stopped early', () => {
    function stoppedAnswer(stopped: unknown[], test = PAST_DATE): unknown {
        return {
            ...answerOf({ ...group, tests: [test] }),
            stopped_early: stopped,
        };
    }

    void it('accepts the numbers of each kind of stop', () => {
        const stops: [string, string, number, number][] = [
            ['time-limit', PAST_DATE, 3, 5],
            ['interrupt', PAST_DATE, 3, 5],
            ['max-failures', PAST_DATE, 2, 6],
            ['failed-setup', SIGN_IN, 1, 7],
        ];
        for (const [name, test, ran, total] of stops) {
            const entry = { run: 1, tests_ran: ran, tests_total: total };
            const run = check(stoppedAnswer([entry], test), {
                reports: [stoppedReport(name)],
            });
            assert.equal(run.status, 0, `${name}: ${run.output}`);
            assert.match(run.stdout, /\n1 of 1 run\(s\) stopped early\.\n/);
        }
    });

    void it('accepts a full run with tests skipped on purpose', () => {
        const run = check(stoppedAnswer([]), {
            reports: [stoppedReport('full')],
        });
        assert.equal(run.status, 0, run.output);
        assert.doesNotMatch(run.stdout, /stopped early/);
    });

    void it('accepts a stopped build with no failing test', () => {
        const report = JSON.parse(
            readFileSync(stoppedReport('interrupt'), 'utf8').replace(
                '"unexpected"',
                '"expected"'
            )
        );
        const root = mkdtempSync(path.join(tmpdir(), 'stopped-'));
        const file = path.join(root, 'results.json');
        writeFileSync(file, JSON.stringify(report));
        const run = check(
            { ...answerOf(), stopped_early: [STOPPED] },
            { reports: [file] }
        );
        rmSync(root, { recursive: true, force: true });
        assert.equal(run.status, 0, run.output);
    });

    void it('refuses an answer that leaves the stop out', () => {
        const run = check(stoppedAnswer([]), {
            reports: [stoppedReport('time-limit')],
        });
        assert.equal(run.status, 1);
        assert.ok(
            run.output.includes(
                '- stopped early: run 1 ran 3 of 5 tests, but stopped_early has no entry for it.'
            ),
            run.output
        );
    });

    void it('refuses wrong numbers, a full run and a run listed twice', () => {
        const cases: [unknown[], string, string][] = [
            [
                [{ ...STOPPED, tests_ran: 4 }],
                'time-limit',
                'stopped_early[0] says run 1 ran 4 of 5 tests; its report says 3 of 5.',
            ],
            [
                [STOPPED],
                'full',
                'stopped_early[0] names run 1, which no report shows as stopped early.',
            ],
            [
                [STOPPED, STOPPED],
                'time-limit',
                'stopped_early[1] names run 1 again; keep one entry per run.',
            ],
        ];
        for (const [entries, report, message] of cases) {
            const run = check(stoppedAnswer(entries), {
                reports: [stoppedReport(report)],
            });
            assert.equal(run.status, 1);
            assert.ok(
                run.output.includes(`- stopped early: ${message}`),
                run.output
            );
        }
    });

    void it('refuses an answer without the field', () => {
        const answer = answerOf(group);
        delete answer.stopped_early;
        const run = check(answer);
        assert.equal(run.status, 1);
        assert.match(run.output, /- stopped_early is missing\./);
    });
});

void describe('check-answer on the history of a group', () => {
    const build = (run_id: number): unknown => ({
        run_id,
        ohrm_sha: SHA,
        test_sha: SHA,
    });
    const noPass = {
        ...group,
        last_passed: null,
        first_failing: null,
        commits_since_last_pass: null,
    };

    void it('accepts a first failing build between the last pass and this build', () => {
        // `group` names the failing build itself.
        assert.equal(check(answerOf(group)).status, 0);
        const earlier = {
            ...group,
            last_passed: build(998),
            first_failing: build(999),
        };
        assert.equal(check(answerOf(earlier)).status, 0);
        assert.equal(check(answerOf(noPass)).status, 0);
    });

    void it('refuses a first failing build that the last pass rules out', () => {
        const cases: [unknown, string][] = [
            [
                { ...group, first_failing: null },
                'has a last_passed but no first_failing; when no earlier build failed for its cause, it is the failing build.',
            ],
            [
                { ...group, last_passed: null },
                'has a first_failing but no last_passed; with no pass found, both are null.',
            ],
            [
                { ...group, first_failing: build(1000) },
                "has first_failing 1000, which isn't newer than last_passed 1000.",
            ],
            [
                { ...group, first_failing: build(1002) },
                'has first_failing 1002, which is newer than the failing build 1001.',
            ],
        ];
        for (const [broken, message] of cases) {
            const run = check(answerOf(broken));
            assert.equal(run.status, 1);
            assert.ok(
                run.output.includes(
                    `- history: group 1 (groups[0]) ${message}`
                ),
                run.output
            );
        }
    });

    void it('refuses a group without the field', () => {
        const { first_failing: _, ...rest } = group;
        const run = check(answerOf(rest));
        assert.equal(run.status, 1);
        assert.match(run.output, /- groups\[0\]\.first_failing is missing\./);
    });
});

void describe('check-answer on many commits since the last pass', () => {
    const many = {
        ...group,
        commits_since_last_pass: 33,
        confidence: 0.85,
        evidence: [
            'x',
            '33 commits since the last pass, more than the 32 tested, so the confidence is at most 0.85',
        ],
    };

    void it('caps no group at 32 commits', () => {
        const run = check(
            answerOf({ ...group, commits_since_last_pass: 32, confidence: 1 })
        );
        assert.equal(run.status, 0, run.output);
    });

    void it('accepts 0.85 and lower above 32 commits', () => {
        for (const confidence of [0.85, 0.7]) {
            const run = check(answerOf({ ...many, confidence }));
            assert.equal(run.status, 0, run.output);
        }
    });

    void it('refuses more than 0.85 above 32 commits', () => {
        const run = check(answerOf({ ...many, confidence: 0.86 }));
        assert.equal(run.status, 1);
        assert.ok(
            run.output.includes(
                '- commit cap: group 1 (groups[0]) names a commit out of 33 since the last pass, more than 32, so its confidence is at most 0.85; it is 0.86.'
            ),
            run.output
        );
    });

    void it('needs the evidence line that gives the number', () => {
        for (const evidence of [
            ['x'],
            ['133 commits since the last pass, more than the 32 tested'],
        ]) {
            const run = check(answerOf({ ...many, evidence }));
            assert.equal(run.status, 1);
            assert.ok(
                run.output.includes(
                    '- commit cap: group 1 (groups[0]) has no evidence line starting "33 commits since the last pass".'
                ),
                run.output
            );
        }
    });

    void it('caps no group that names no commit', () => {
        for (const verdict of ['infra problem', 'test script problem']) {
            const run = check(
                answerOf({
                    ...group,
                    verdict,
                    commit: null,
                    commits_since_last_pass: 300,
                    confidence: 0.95,
                })
            );
            assert.equal(run.status, 0, run.output);
        }
    });

    void it('caps a test script problem that names a commit', () => {
        const run = check(
            answerOf({
                ...many,
                verdict: 'test script problem',
                confidence: 0.9,
            })
        );
        assert.equal(run.status, 1);
        assert.match(run.output, /- commit cap: group 1/);
    });

    void it('needs the count exactly when there is a last pass', () => {
        const cases: [unknown, string][] = [
            [
                { ...group, commits_since_last_pass: null },
                'has a last_passed but no commits_since_last_pass.',
            ],
            [
                { ...group, last_passed: null, first_failing: null },
                'has commits_since_last_pass but no last_passed; with no pass found, it is null.',
            ],
        ];
        for (const [broken, message] of cases) {
            const run = check(answerOf(broken));
            assert.equal(run.status, 1);
            assert.ok(
                run.output.includes(
                    `- history: group 1 (groups[0]) ${message}`
                ),
                run.output
            );
        }
        const { commits_since_last_pass: _, ...rest } = group;
        assert.match(
            check(answerOf(rest)).output,
            /- groups\[0\]\.commits_since_last_pass is missing\./
        );
    });
});

void describe('check-answer when app and test disagree', () => {
    const line = 'Looks intended: docs/search.md has the new name too';
    const disagree = (change: object): unknown =>
        answerOf({
            ...group,
            verdict: 'app and test disagree',
            evidence: [line],
            ...change,
        });

    void it('accepts a commit, a last pass and what shows the change was meant', () => {
        assert.deepEqual(answerErrors(disagree({})), []);
        assert.deepEqual(disagreeErrors(disagree({})), []);
    });

    void it('refuses one without a commit or a last pass', () => {
        assert.notEqual(answerErrors(disagree({ commit: null })).length, 0);
        assert.notEqual(
            answerErrors(disagree({ last_passed: null })).length,
            0
        );
    });

    void it('refuses one that does not show the change was meant', () => {
        for (const evidence of [['x'], ['Looks intended: ']]) {
            assert.match(
                disagreeErrors(disagree({ evidence })).join(),
                /^both ways: group 1 \(groups\[0\]\) says app and test disagree but/
            );
        }
        assert.deepEqual(disagreeErrors(answerOf(group)), []);
    });
});

void describe('groupTable', () => {
    void it("gives one line per group, with an undetermined group's leaning", () => {
        const table = groupTable(
            answerOf(
                { ...group, tests: [BALANCE, BY_NAME] },
                {
                    ...group,
                    verdict: 'undetermined',
                    commit: null,
                    confidence: 0.6,
                    leaning: { verdict: 'code change', commit: OTHER_SHA },
                },
                {
                    ...group,
                    verdict: 'infra problem',
                    commit: null,
                    confidence: 0.95,
                }
            )
        );
        assert.equal(
            table,
            [
                'group  tests  verdict                            commit     confidence',
                '1      2      code change                        012345678  0.9',
                '2      1      undetermined, leaning code change  fedcba987  0.6',
                '3      1      infra problem                      -          0.95',
            ].join('\n')
        );
    });
});
