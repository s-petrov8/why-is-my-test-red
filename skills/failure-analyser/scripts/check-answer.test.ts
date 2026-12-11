import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { coverageErrors, groupTable, reasoningErrors } from './check-answer.ts';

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
    flake: false,
    explanation: 'e',
    evidence: ['x'],
};

function answerOf(...groups: unknown[]): unknown {
    return { schema_version: 1, failing_build: 1001, groups };
}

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

const goodReasoning = `# Why run 1001 failed

## 1. Ineligible leave type offered: code change, \`0123456\`
- App \`0123456\`: the eligible check changes. Ruled in.
- Infra: no restart. Ruled out.

## 2. Employee search never answered: infra problem
- Infra: Apache restarts during the search. Ruled in.
- Test data: fresh per test. Ruled out.
`;

function check(
    answer: unknown,
    options: { reports?: string[]; reasoning?: string } = {}
): { status: number | null; stdout: string; output: string } {
    const root = mkdtempSync(path.join(tmpdir(), 'check-answer-'));
    const file = path.join(root, 'answer.json');
    writeFileSync(file, JSON.stringify(answer));
    const args = [script, file];
    if (options.reports) args.push('--reports', ...options.reports);
    if (options.reasoning !== undefined) {
        const reasoning = path.join(root, 'reasoning.md');
        writeFileSync(reasoning, options.reasoning);
        args.push('--reasoning', reasoning);
    }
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
        const missing = check({ failing_build: 1001, groups: [group] });
        assert.equal(missing.status, 1);
        assert.match(missing.output, /- schema_version is missing\./);
        const other = check({
            schema_version: 2,
            failing_build: 1001,
            groups: [group],
        });
        assert.equal(other.status, 1);
        assert.match(
            other.output,
            /- schema_version is 2; this checker validates version 1\./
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
        ];
        const fields = [
            'commit',
            'leaning.commit',
            'last_passed.ohrm_sha',
            'last_passed.test_sha',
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

    void it('exits 2 when reasoning.md cannot be read', () => {
        const run = spawnSync(
            process.execPath,
            [script, RUN_1, '--reasoning', path.join(fixtures, 'none.md')],
            { encoding: 'utf8' }
        );
        assert.equal(run.status, 2);
        assert.match(run.stderr, /none\.md/);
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
            { reports: [RUN_1], reasoning: goodReasoning }
        );
        assert.equal(run.status, 1);
        assert.match(
            run.output,
            /does not match schema\/answer\.schema\.json:\n- groups\[0\]\.verdict is "regression"/
        );
        assert.match(run.output, /reasoning\.md break these rules:\n/);
        assert.ok(
            run.output.includes(
                `- coverage: "${BY_NAME}" fails but is in no group.`
            ),
            run.output
        );
        assert.match(
            run.output,
            /- reasoning headings: 2 "## " headings for 1 groups/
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

void describe('check-answer --reasoning', () => {
    void it('accepts one numbered heading per group within the budget', () => {
        const run = check(covered, {
            reports: [RUN_1, RUN_2],
            reasoning: goodReasoning,
        });
        assert.equal(run.status, 0, run.output);
        assert.match(
            run.stdout,
            /has one heading per group, each with at most 4 item lines\./
        );
        assert.deepEqual(
            reasoningErrors(
                goodReasoning.split('\n').slice(2).join('\n'),
                covered
            ),
            []
        );
    });

    void it('allows a title and one intro line before the first heading', () => {
        const intro = 'All tests passed in run 1000.';
        assert.deepEqual(
            reasoningErrors(
                goodReasoning.replace('\n\n## 1.', `\n\n${intro}\n\n## 1.`),
                covered
            ),
            []
        );
        assert.deepEqual(
            reasoningErrors(goodReasoning.replace(/^# .*\n/, intro), covered),
            []
        );
        assert.deepEqual(
            reasoningErrors(
                goodReasoning.replace(
                    '\n\n## 1.',
                    `\n${intro}\nRanges compared: 3 app commits.\n\n## 1.`
                ),
                covered
            ),
            [
                'reasoning layout: line 3 is one line too many before the first "## " heading, where only a "# " title and 1 intro line may come.',
            ]
        );
    });

    void it('accepts an undetermined group whose heading names no commit', () => {
        const undetermined = answerOf({
            ...group,
            verdict: 'undetermined',
            commit: null,
            confidence: 0.6,
            leaning: { verdict: 'code change', commit: OTHER_SHA },
        });
        const heading = '## 1. Leave balance off by one: undetermined';
        assert.deepEqual(
            reasoningErrors(
                `${heading}\n- App \`fedcba9\`: touches the balance. Leaning, not ruled in: no trace.\n`,
                undetermined
            ),
            []
        );
        assert.deepEqual(
            reasoningErrors('## 1. Leave balance off by one\n', undetermined),
            [
                'reasoning headings: group 1 (groups[0])\'s heading doesn\'t name its verdict, "undetermined".',
            ]
        );
    });

    void it('refuses a group with more item lines than its budget', () => {
        const errors = reasoningErrors(
            goodReasoning.replace(
                '- Infra: no restart. Ruled out.',
                '- Infra: no restart. Ruled out.\n- Test data: fresh. Ruled out.\n- Range: 3 others. Ruled out.\n  continued on a second line.'
            ),
            covered
        );
        assert.deepEqual(errors, [
            'reasoning budget: group 1 (groups[0]) has 5 item lines; the budget is 4 under its heading.',
        ]);
    });

    void it('refuses a missing heading and lists the numbers found', () => {
        const errors = reasoningErrors(
            goodReasoning,
            answerOf(group, group, group)
        );
        assert.deepEqual(errors, [
            'reasoning headings: 2 "## " headings for 3 groups (numbers found: 1, 2); give each group one, numbered 1 to 3.',
        ]);
    });

    void it('refuses headings out of the order of groups', () => {
        const swapped = answerOf(
            (covered as { groups: unknown[] }).groups[1],
            (covered as { groups: unknown[] }).groups[0]
        );
        const errors = reasoningErrors(goodReasoning, swapped);
        assert.deepEqual(errors, [
            'reasoning headings: group 1 (groups[0])\'s heading doesn\'t name its verdict, "infra problem".',
            'reasoning headings: group 2 (groups[1])\'s heading doesn\'t name its verdict, "code change".',
            'reasoning headings: group 2 (groups[1])\'s heading doesn\'t name its commit, "012345678".',
        ]);
        const misnumbered = reasoningErrors(
            goodReasoning.replace('## 2.', '## 3.'),
            covered
        );
        assert.deepEqual(misnumbered, [
            'reasoning headings: group 2 (groups[1])\'s heading "## 3. Employee search never answered: infra problem" starts with number 3; it is "## 2." in the order of groups.',
        ]);
    });

    void it('allows a short note and no heading when there are no groups', () => {
        const empty = answerOf();
        assert.deepEqual(
            reasoningErrors(
                '# Run 1001\n\nThe install step failed before any test ran.\n',
                empty
            ),
            []
        );
        assert.deepEqual(reasoningErrors(goodReasoning, empty), [
            'reasoning headings: the answer has no groups, so the file has no "## " heading.',
            'reasoning budget: with no groups, the file holds at most 4 lines besides the title; it has 6.',
        ]);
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
