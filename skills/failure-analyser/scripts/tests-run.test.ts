import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { failingTestIds, parseReport } from './failing-tests.ts';
import {
    countTests,
    runNumber,
    stoppedNote,
    type StoppedRun,
} from './tests-run.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'tests-run.ts');

// Playwright 1.60 reports of one small suite, run in full and stopped in four ways.
function fixture(name: string): string {
    return path.join(here, 'fixtures', 'tests-run', `${name}.json`);
}

function load(name: string): unknown {
    return JSON.parse(readFileSync(fixture(name), 'utf8'));
}

function run(...names: string[]): {
    status: number | null;
    stdout: string;
    stderr: string;
} {
    return spawnSync(process.execPath, [script, ...names.map(fixture)], {
        encoding: 'utf8',
    });
}

/** A report of one test with one attempt per status. */
function reportOf(...statuses: string[]): unknown {
    const results = statuses.map((status) => ({ status }));
    return {
        config: { rootDir: '/r/tests', configFile: '/r/p.config.ts' },
        suites: [
            {
                title: 'a.spec.ts',
                specs: [
                    {
                        title: 'a',
                        file: 'a.spec.ts',
                        tests: [{ status: 'unexpected', results }],
                    },
                ],
            },
        ],
    };
}

void describe('countTests', () => {
    void it('leaves tests skipped on purpose out of both numbers', () => {
        assert.deepEqual(countTests(load('full')), { ran: 5, total: 5 });
    });

    void it('counts what ran before each kind of stop', () => {
        assert.deepEqual(countTests(load('time-limit')), { ran: 3, total: 5 });
        assert.deepEqual(countTests(load('interrupt')), { ran: 3, total: 5 });
        // One more test in total: the stop came before a test could skip itself.
        assert.deepEqual(countTests(load('max-failures')), {
            ran: 2,
            total: 6,
        });
        // The setup test ran; the tests that depend on it did not.
        assert.deepEqual(countTests(load('failed-setup')), {
            ran: 1,
            total: 7,
        });
    });

    void it('counts a test by its last attempt', () => {
        assert.deepEqual(countTests(reportOf('failed', 'interrupted')), {
            ran: 0,
            total: 1,
        });
        assert.deepEqual(countTests(reportOf('failed', 'timedOut')), {
            ran: 1,
            total: 1,
        });
    });

    void it('matches the failing-tests list, which leaves out the test cut off', () => {
        for (const name of ['time-limit', 'interrupt']) {
            assert.deepEqual(failingTestIds(parseReport(load(name))), [
                'tests/leave.spec.ts > leave > should refuse a past date',
            ]);
        }
    });
});

void describe('runNumber', () => {
    void it("reads the number at the end of the artifact's folder name", () => {
        const file =
            'evidence/failing/evidence-run-12/json-report/results.json';
        assert.equal(runNumber(file, 0), 12);
    });

    void it("falls back to the report's place in the list", () => {
        assert.equal(runNumber('results.json', 1), 2);
    });
});

void describe('stoppedNote', () => {
    const early = (run: number, tests_ran: number): StoppedRun => ({
        run,
        tests_ran,
        tests_total: 5,
    });

    void it('gives the numbers of a build with one run', () => {
        assert.equal(
            stoppedNote([early(1, 3)], 1),
            'This build stopped early: 3 of 5 tests ran.'
        );
    });

    void it('names the run that stopped when the build has several', () => {
        assert.equal(
            stoppedNote([early(2, 3)], 2),
            'This build stopped early: run 2 ran 3 of 5 tests.'
        );
        assert.equal(
            stoppedNote([early(1, 2), early(2, 3)], 2),
            'This build stopped early: run 1 ran 2 of 5 tests, run 2 ran 3 of 5 tests.'
        );
    });
});

void describe('tests-run command line', () => {
    void it('prints the counts and the answer field', () => {
        const result = run('time-limit');
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
            result.stdout,
            [
                'run 1: 3 of 5 tests ran',
                '"stopped_early": [{"run":1,"tests_ran":3,"tests_total":5}]',
                '',
            ].join('\n')
        );
    });

    void it('prints an empty field for a full build', () => {
        assert.equal(
            run('full').stdout,
            'run 1: 5 of 5 tests ran\n"stopped_early": []\n'
        );
    });

    void it('exits 2 without a report or with one it cannot read', () => {
        assert.equal(run().status, 2);
        const missing = run('none');
        assert.equal(missing.status, 2);
        assert.match(missing.stderr, /none\.json: ENOENT/);
    });
});
