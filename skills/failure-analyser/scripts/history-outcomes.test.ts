import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { failingTestIds, parseReport } from './failing-tests.ts';
import {
    buildOutcome,
    failingProjects,
    firstErrorLine,
    historyOutcomes,
    outcome,
    reportTests,
} from './history-outcomes.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures', 'history-outcomes');
const failingFile = path.join(fixtures, 'failing.json');
const historyFile = path.join(fixtures, 'history.json');
const script = path.join(here, 'history-outcomes.ts');

function load(file: string): unknown {
    return JSON.parse(readFileSync(file, 'utf8'));
}

const APPLY =
    'tests/app/functional/applyLeave.spec.ts > functional apply leave';
const ELIGIBLE = `${APPLY} > should list only eligible leave types and warn when the balance is not sufficient`;
const OVERLAP = `${APPLY} > should show the conflicting leave and create nothing when a request overlaps`;
const INVALID =
    'tests/app/api/leaveValidation.spec.ts > api/v2/leave validation > should answer 422 on each field of a leave request holding an invalid value';
const DURATION =
    'tests/app/api/leaveValidation.spec.ts > api/v2/leave validation > should answer 422 when a leave request omits its duration';
const BY_NAME =
    'tests/app/functional/employeeList.spec.ts > functional PIM employee list search > should find the employee by name';

void describe('reportTests', () => {
    void it('gives every test the id the lister gives it', () => {
        const raw = load(failingFile);
        const { entries, failingIds } = reportTests(raw);
        assert.deepEqual(failingIds, failingTestIds(parseReport(raw)));
        for (const id of failingIds) {
            assert.ok(
                entries.some((entry) => entry.id === id),
                id
            );
        }
        assert.ok(entries.some((entry) => entry.id === DURATION));
    });

    void it('reads the config folder the runner saw', () => {
        assert.equal(
            reportTests(load(historyFile)).configDir,
            '/home/runner/work/orangehrm-copy/orangehrm-copy/e2e'
        );
    });
});

void describe('historyOutcomes', () => {
    void it('matches ids across reports whose checkout folders differ', () => {
        assert.deepEqual(
            historyOutcomes([load(failingFile)], [load(historyFile)]),
            [
                [INVALID, 'passed'],
                [
                    ELIGIBLE,
                    'failed: Error: expect(locator).toHaveCount(expected) failed',
                ],
                [OVERLAP, 'flaky'],
                [BY_NAME, 'absent'],
            ]
        );
    });

    void it('lists each id once across several failing reports', () => {
        const second = structuredClone(load(failingFile)) as {
            suites: {
                suites: {
                    specs: { title: string; tests: { status: string }[] }[];
                }[];
            }[];
        };
        for (const spec of second.suites[0].suites[0].specs) {
            spec.tests[0].status =
                spec.title ===
                'should answer 422 when a leave request omits its duration'
                    ? 'unexpected'
                    : 'expected';
        }
        const ids = historyOutcomes(
            [load(failingFile), second],
            [load(historyFile)]
        ).map(([id]) => id);
        assert.deepEqual(ids, [INVALID, ELIGIBLE, OVERLAP, BY_NAME, DURATION]);
    });
});

void describe('outcome', () => {
    void it('calls a test absent when the report lacks it', () => {
        assert.equal(outcome([]), 'absent');
    });

    void it('lets a failure in one project win over a pass in another', () => {
        assert.equal(
            outcome([
                { status: 'expected', results: [{ status: 'passed' }] },
                {
                    status: 'unexpected',
                    results: [{ status: 'timedOut' }],
                },
            ]),
            'failed: timedOut'
        );
    });

    void it('tells skipped and interrupted tests apart from passes', () => {
        assert.equal(outcome([{ status: 'skipped' }]), 'skipped');
        assert.equal(
            outcome([
                {
                    status: 'unexpected',
                    results: [{ status: 'interrupted' }],
                },
            ]),
            'interrupted'
        );
        assert.equal(
            outcome([
                { status: 'skipped' },
                { status: 'expected', results: [{ status: 'passed' }] },
            ]),
            'passed'
        );
    });
});

void describe('firstErrorLine', () => {
    void it('takes the first non-empty line without colour codes', () => {
        assert.equal(
            firstErrorLine({
                status: 'failed',
                error: { message: '\n\u001b[2mexpect\u001b[22m(x)\nmore' },
            }),
            'expect(x)'
        );
    });

    void it('falls back to the errors list, then to the status', () => {
        assert.equal(
            firstErrorLine({ errors: [{ message: 'from errors' }] }),
            'from errors'
        );
        assert.equal(firstErrorLine({ status: 'timedOut' }), 'timedOut');
    });
});

void describe('buildOutcome', () => {
    void it('finds the test in whichever part holds it', () => {
        assert.equal(buildOutcome(['absent', 'absent', 'passed']), 'passed');
        assert.equal(buildOutcome(['absent', 'failed: x']), 'failed: x');
        assert.equal(buildOutcome(['skipped', 'absent']), 'skipped');
    });

    void it('says absent only when no part holds the test', () => {
        assert.equal(buildOutcome(['absent', 'absent']), 'absent');
        assert.equal(buildOutcome([]), 'absent');
    });

    void it('calls a test flaky that failed in one run and passed in another', () => {
        assert.equal(buildOutcome(['passed', 'failed: x']), 'flaky');
        assert.equal(buildOutcome(['failed: x', 'flaky']), 'flaky');
        assert.equal(buildOutcome(['failed: x', 'failed: y']), 'failed: x');
    });
});

/** Writes a small report whose tests have these statuses. */
function part(tests: Record<string, 'passed' | 'failed'>): string {
    return JSON.stringify({
        config: { rootDir: '/ci/tests', configFile: '/ci/config.ts' },
        suites: [
            {
                title: 'a.spec.ts',
                file: 'a.spec.ts',
                specs: Object.entries(tests).map(([title, status]) => ({
                    title,
                    file: 'a.spec.ts',
                    tests: [
                        {
                            status:
                                status === 'passed' ? 'expected' : 'unexpected',
                            results: [{ status }],
                        },
                    ],
                })),
            },
        ],
        errors: [],
    });
}

void describe('history-outcomes command on a split suite', () => {
    /** Runs the script on parts of a failing and an earlier build. */
    function compare(
        failing: string[],
        history: (string | null)[]
    ): { status: number | null; stdout: string; stderr: string } {
        const dir = mkdtempSync(path.join(tmpdir(), 'split-suite-'));
        const save = (build: string, parts: (string | null)[]): string[] =>
            parts.map((report, i) => {
                const folder = path.join(dir, build, `evidence-run-${i + 1}`);
                const file = path.join(folder, 'json-report', 'results.json');
                mkdirSync(path.dirname(file), { recursive: true });
                if (report !== null) writeFileSync(file, report);
                return file;
            });
        const files = save('failing', failing);
        save('history', history);
        const { status, stdout, stderr } = spawnSync(
            process.execPath,
            [script, ...files, path.join(dir, 'history')],
            { encoding: 'utf8' }
        );
        rmSync(dir, { recursive: true, force: true });
        return { status, stdout, stderr };
    }

    const failing = [part({ one: 'passed' }), part({ two: 'failed' })];

    void it('finds a test that moved to another part', () => {
        const { status, stdout, stderr } = compare(failing, [
            part({ one: 'passed', two: 'passed' }),
            part({ three: 'passed' }),
        ]);
        assert.equal(status, 0, stderr);
        assert.equal(stdout, 'tests/a.spec.ts > two\tpassed\n');
        assert.equal(stderr, '');
    });

    void it('keeps a new test absent once every part is read', () => {
        const { stdout, stderr } = compare(failing, [
            part({ one: 'passed' }),
            part({ three: 'passed' }),
        ]);
        assert.equal(stdout, 'tests/a.spec.ts > two\tabsent\n');
        assert.equal(stderr, '');
    });

    void it('warns when a part has no report or was not downloaded', () => {
        const only = part({ one: 'passed' });
        for (const history of [[only, null], [only]]) {
            const { status, stdout, stderr } = compare(failing, history);
            assert.equal(status, 0);
            assert.equal(stdout, 'tests/a.spec.ts > two\tabsent\n');
            assert.match(stderr, /has 1 report\(s\) where 2 were expected/);
        }
    });

    void it('does not expect as many repeats of a whole suite', () => {
        const repeat = part({ two: 'failed' });
        const { stderr } = compare([repeat, repeat], [part({})]);
        assert.equal(stderr, '');
    });

    void it('exits 2 when the build has no report at all', () => {
        const { status, stderr } = compare(failing, [null, null]);
        assert.equal(status, 2);
        assert.match(stderr, /holds no json-report/);
    });
});

void describe('history-outcomes command', () => {
    void it('prints one tab-separated line per failing test', () => {
        const run = spawnSync(
            process.execPath,
            [script, failingFile, historyFile],
            { encoding: 'utf8' }
        );
        assert.equal(run.status, 0, run.stderr);
        const lines = run.stdout.trimEnd().split('\n');
        assert.equal(lines.length, 4);
        assert.equal(lines[3], `${BY_NAME}\tabsent`);
    });

    void it('exits 2 naming the file when a report is malformed', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'history-outcomes-'));
        const broken = path.join(dir, 'results.json');
        writeFileSync(broken, JSON.stringify({ suites: 'none' }));
        const run = spawnSync(process.execPath, [script, failingFile, broken], {
            encoding: 'utf8',
        });
        rmSync(dir, { recursive: true, force: true });
        assert.equal(run.status, 2);
        assert.match(run.stderr, /results\.json: report\.suites is not a list/);
    });

    void it('exits 2 with the usage when the history report is missing', () => {
        const run = spawnSync(process.execPath, [script, failingFile], {
            encoding: 'utf8',
        });
        assert.equal(run.status, 2);
        assert.match(run.stderr, /Usage/);
    });
});

void describe('several browsers', () => {
    const report = (statuses: Record<string, string>): unknown => ({
        config: { rootDir: '/r', configFile: '/r/playwright.config.ts' },
        suites: [
            {
                title: 'a.spec.ts',
                file: 'a.spec.ts',
                specs: [
                    {
                        title: 'adds up',
                        file: 'a.spec.ts',
                        tests: Object.entries(statuses).map(
                            ([projectName, status]) => ({ projectName, status })
                        ),
                    },
                ],
            },
        ],
    });
    const ID = 'a.spec.ts > adds up';
    const now = report({ webkit: 'unexpected', chromium: 'expected' });

    void it('lists where a test fails and passes', () => {
        assert.deepEqual(
            [...failingProjects([now])],
            [[ID, { fails: ['webkit'], passes: ['chromium'] }]]
        );
    });

    void it('looks an earlier outcome up in the browser that fails now', () => {
        const before = report({ webkit: 'expected', chromium: 'unexpected' });
        assert.deepEqual(historyOutcomes([now], [before]), [[ID, 'passed']]);
    });

    void it('takes every browser when the failing one is not there', () => {
        const before = report({ safari: 'expected' });
        assert.deepEqual(historyOutcomes([now], [before]), [[ID, 'passed']]);
    });
});
