/**
 * Prints the outcome in an earlier build's report of every test that failed
 * in the failing build, one line per test: the test id, a tab, then
 * `passed`, `failed: <first error line>`, `flaky`, `skipped`, `interrupted`
 * (the run stopped during the test, so it says nothing about it) or `absent`
 * (not in the report). Ids follow failing-tests.ts, so a test has the same id
 * in both reports even when their checkout folders differ. Several failing
 * reports, one per run of the failing build, give one line per distinct id.
 *
 * Usage: node skills/failure-analyser/scripts/history-outcomes.ts \
 *     <failing results.json>... <history results.json>
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { failingTestIds, parseReport, testId } from './failing-tests.ts';

export interface ReportError {
    message?: string;
    stack?: string;
    location?: { file?: string; line?: number; column?: number };
}

export interface ReportAttachment {
    name?: string;
    path?: string;
}

export interface ReportResult {
    status?: string;
    startTime?: string;
    duration?: number;
    error?: ReportError;
    errors?: ReportError[];
    attachments?: ReportAttachment[];
    steps?: ReportStep[];
}

/** A `test.step` of a result; a step that failed carries an `error`. */
export interface ReportStep {
    title?: string;
    error?: ReportError;
    steps?: ReportStep[];
}

export interface ReportTest {
    status?: string;
    annotations?: { type?: string }[];
    projectName?: string;
    results?: ReportResult[];
}

export interface ReportSpec {
    title: string;
    file: string;
    line?: number;
    tests?: ReportTest[];
}

interface ReportSuite {
    title: string;
    specs?: ReportSpec[];
    suites?: ReportSuite[];
}

interface RawReport {
    config: { rootDir: string; configFile: string };
    suites?: ReportSuite[];
}

/** One test of a spec, in one project, with its canonical id. */
export interface ReportEntry {
    id: string;
    /** The spec file's path from the Playwright config's folder. */
    specPath: string;
    spec: ReportSpec;
    test: ReportTest;
}

/** A report's tests, and the folder its config sat in on the runner. */
export interface ReportTests {
    /** The Playwright config's folder, as the runner saw it, with `/`. */
    configDir: string;
    /** The ids failing-tests.ts lists for the report. */
    failingIds: string[];
    /** Every test of every spec, in report order. */
    entries: ReportEntry[];
}

/**
 * Reads every test of a parsed Playwright JSON report with its id. The report
 * is checked as failing-tests.ts checks it, and the ids are built by the same
 * rules, so they equal the lister's ids.
 * @param raw - the parsed JSON
 * @returns the report's tests
 */
export function reportTests(raw: unknown): ReportTests {
    const failingIds = failingTestIds(parseReport(raw));
    const report = raw as RawReport;
    const configDir = path.posix.dirname(toPosix(report.config.configFile));
    const testDir = toPosix(report.config.rootDir);
    const entries: ReportEntry[] = [];

    const walk = (suite: ReportSuite, describeTitles: string[]): void => {
        for (const spec of suite.specs ?? []) {
            const specPath = path.posix.relative(
                configDir,
                path.posix.join(testDir, toPosix(spec.file))
            );
            const id = testId(specPath, describeTitles, spec.title);
            for (const test of spec.tests ?? []) {
                entries.push({ id, specPath, spec, test });
            }
        }
        for (const child of suite.suites ?? []) {
            const titles = child.title
                ? [...describeTitles, child.title]
                : describeTitles;
            walk(child, titles);
        }
    };

    // A top-level suite stands for a file; its title is the file path, not a describe.
    for (const fileSuite of report.suites ?? []) walk(fileSuite, []);
    return { configDir, failingIds, entries };
}

/**
 * Tells whether a test counts as failing, by the lister's rule: Playwright
 * marks its outcome unexpected and its last attempt was not interrupted.
 */
export function isFailing(test: ReportTest): boolean {
    if (test.status !== 'unexpected') return false;
    return test.results?.at(-1)?.status !== 'interrupted';
}

/** Removes terminal colour codes. */
export function stripAnsi(text: string): string {
    return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/**
 * Gives the first non-empty line of a result's error, without colour codes,
 * or the result's status when it has no error message.
 */
export function firstErrorLine(result: ReportResult | undefined): string {
    const message = result?.error?.message ?? result?.errors?.[0]?.message;
    const line = stripAnsi(message ?? '')
        .split('\n')
        .map((text) => text.trim())
        .find((text) => text !== '');
    const text = line ?? result?.status ?? 'no error message';
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/**
 * Sums up a test's outcome across the projects it ran in. A failure in any
 * project wins, then flaky, passed, interrupted and skipped.
 * @param tests - the entries of one test id in a report
 * @returns the outcome word, with the first error line for a failure
 */
export function outcome(tests: ReportTest[]): string {
    if (tests.length === 0) return 'absent';
    const failed = tests.find(isFailing);
    if (failed) return `failed: ${firstErrorLine(failed.results?.at(-1))}`;
    const statuses = new Set(tests.map((test) => test.status));
    if (statuses.has('flaky')) return 'flaky';
    if (statuses.has('expected')) return 'passed';
    if (statuses.has('unexpected')) return 'interrupted';
    if (statuses.has('skipped')) return 'skipped';
    return [...statuses].join(',') || 'absent';
}

/**
 * Finds the outcome in a history report of every test failing in any of the
 * failing reports.
 * @param failingReports - the failing build's parsed reports, one per run
 * @param history - an earlier build's parsed report
 * @returns `[id, outcome]` pairs, each failing id once, in report order
 */
export function historyOutcomes(
    failingReports: unknown[],
    history: unknown
): [string, string][] {
    const ids = new Set<string>();
    for (const report of failingReports) {
        for (const id of failingTestIds(parseReport(report))) ids.add(id);
    }
    const byId = new Map<string, ReportTest[]>();
    for (const { id, test } of reportTests(history).entries) {
        byId.set(id, [...(byId.get(id) ?? []), test]);
    }
    return [...ids].map((id) => [id, outcome(byId.get(id) ?? [])]);
}

function toPosix(p: string): string {
    return p.replaceAll('\\', '/');
}

function readReport(file: string): unknown {
    try {
        const report: unknown = JSON.parse(readFileSync(file, 'utf8'));
        parseReport(report);
        return report;
    } catch (error) {
        throw new Error(
            `${file}: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

function main(argv: string[]): number {
    if (argv.length < 2) {
        process.stderr.write(
            'Usage: node skills/failure-analyser/scripts/history-outcomes.ts <failing results.json>... <history results.json>\n'
        );
        return 2;
    }
    const historyFile = argv.at(-1) as string;
    let lines: [string, string][];
    let globalErrors: number;
    try {
        const failing = argv.slice(0, -1).map(readReport);
        const history = readReport(historyFile);
        lines = historyOutcomes(failing, history);
        globalErrors = parseReport(history).errors?.length ?? 0;
    } catch (error) {
        process.stderr.write(
            `${error instanceof Error ? error.message : String(error)}\n`
        );
        return 2;
    }
    if (lines.length > 0) {
        process.stdout.write(
            `${lines.map(([id, result]) => `${id}\t${result}`).join('\n')}\n`
        );
    }
    if (globalErrors > 0) {
        process.stderr.write(
            `warning: ${historyFile} has ${globalErrors} error(s) outside any test, such as a spec that failed to load; its tests read as absent\n`
        );
    }
    return 0;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
