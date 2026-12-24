/**
 * Counts how many tests of each run of a build ran, from the Playwright JSON
 * reports, and tells which runs stopped early. It prints one line per run,
 * then the answer's `stopped_early` field, then, when a run stopped early, the
 * note reasoning.md starts with.
 *
 * Usage: node skills/failure-analyser/scripts/tests-run.ts <json-report/results.json> ...
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { reportTests, type ReportTest } from './history-outcomes.ts';

/** How the note in reasoning.md about a build that stopped early starts. */
export const STOPPED_NOTE_START = 'This build stopped early:';

/** How many tests of a run ran, out of those not skipped on purpose. */
export interface TestCount {
    ran: number;
    total: number;
}

/** One entry of the answer's `stopped_early`. */
export interface StoppedRun {
    run: number;
    tests_ran: number;
    tests_total: number;
}

/** Playwright annotates a test that `test.skip` or `test.fixme` left out. */
function isSkippedOnPurpose(test: ReportTest): boolean {
    return (test.annotations ?? []).some(
        ({ type }) => type === 'skip' || type === 'fixme'
    );
}

/**
 * Tells whether a test ran to an end. One the run never reached has no
 * result. One the run was stopped in is `interrupted`, or `skipped` when the
 * global time limit stopped it.
 */
function hasRun(test: ReportTest): boolean {
    const last = test.results?.at(-1)?.status;
    return last !== undefined && last !== 'interrupted' && last !== 'skipped';
}

/**
 * Counts the tests of a report that ran. Tests skipped on purpose are in
 * neither number; a test that runs in several projects counts once in each.
 * @param raw - a parsed Playwright JSON report
 * @returns the tests that ran and the tests in total
 */
export function countTests(raw: unknown): TestCount {
    const tests = reportTests(raw)
        .entries.map(({ test }) => test)
        .filter((test) => !isSkippedOnPurpose(test));
    return { ran: tests.filter(hasRun).length, total: tests.length };
}

/**
 * Gives the run a report belongs to: the number that ends its artifact's
 * folder name, as in `evidence-run-2/json-report/results.json`, or else its
 * place in the list.
 * @param file - the report's path
 * @param index - the report's place in the list, from 0
 */
export function runNumber(file: string, index: number): number {
    const artifact = path.basename(path.dirname(path.dirname(file)));
    const match = /(\d+)$/.exec(artifact);
    return match ? Number(match[1]) : index + 1;
}

/** Keeps the runs that stopped early, as `stopped_early` holds them. */
export function stoppedRuns(counts: Map<number, TestCount>): StoppedRun[] {
    return [...counts]
        .filter(([, { ran, total }]) => ran < total)
        .sort(([a], [b]) => a - b)
        .map(([run, { ran, total }]) => ({
            run,
            tests_ran: ran,
            tests_total: total,
        }));
}

/**
 * Writes the note for a build that stopped early. A build of several runs
 * names the runs that stopped.
 */
function stoppedNote(stopped: StoppedRun[], runs: number): string {
    const parts = stopped.map(({ run, tests_ran, tests_total }) =>
        runs === 1
            ? `${tests_ran} of ${tests_total} tests ran`
            : `run ${run} ran ${tests_ran} of ${tests_total} tests`
    );
    return `${STOPPED_NOTE_START} ${parts.join(', ')}.`;
}

function main(argv: string[]): number {
    if (argv.length === 0) {
        process.stderr.write(
            'Usage: node skills/failure-analyser/scripts/tests-run.ts <json-report/results.json> ...\n'
        );
        return 2;
    }
    const counts = new Map<number, TestCount>();
    for (const [i, file] of argv.entries()) {
        try {
            const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
            counts.set(runNumber(file, i), countTests(raw));
        } catch (error) {
            process.stderr.write(
                `${file}: ${error instanceof Error ? error.message : String(error)}\n`
            );
            return 2;
        }
    }
    const stopped = stoppedRuns(counts);
    const lines = [...counts].map(
        ([run, { ran, total }]) => `run ${run}: ${ran} of ${total} tests ran`
    );
    lines.push(`"stopped_early": ${JSON.stringify(stopped)}`);
    if (stopped.length > 0) lines.push(stoppedNote(stopped, counts.size));
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
