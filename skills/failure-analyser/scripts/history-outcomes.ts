/**
 * Prints the outcome in an earlier build's report of every test that failed
 * in the failing build, one line per test: the test id, a tab, then
 * `passed`, `failed: <first error line>`, `flaky`, `skipped`, `interrupted`
 * (the run stopped during the test, so it says nothing about it) or `absent`
 * (in none of the build's reports). Ids follow failing-tests.ts, so a test has
 * the same id in both builds even when their checkout folders differ. Several
 * failing reports, one per run of the failing build, give one line per distinct
 * id. An earlier build's folder may hold several reports too, such as one for
 * each part of a split suite: a test is looked up in all of them.
 *
 * Usage: node skills/failure-analyser/scripts/history-outcomes.ts \
 *     <failing results.json>... <history build's folder or results.json>
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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
    contentType?: string;
    path?: string;
    /** What it holds, as base64, for one without a file. */
    body?: string;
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
 * Sums up a test's outcomes in the reports of one build. A test that failed in
 * one and passed in another is flaky; otherwise a failure wins, then flaky,
 * passed, interrupted and skipped. A report without the test says nothing.
 * @param outcomes - what `outcome` says of the test in each report
 */
export function buildOutcome(outcomes: string[]): string {
    const failed = outcomes.find((text) => text.startsWith('failed: '));
    if (failed && !outcomes.includes('passed')) {
        return outcomes.includes('flaky') ? 'flaky' : failed;
    }
    if (failed) return 'flaky';
    const order = ['flaky', 'passed', 'interrupted', 'skipped'];
    return (
        order.find((word) => outcomes.includes(word)) ??
        outcomes.find((text) => text !== 'absent') ??
        'absent'
    );
}

/**
 * Tells whether a build's reports are parts of a split suite: repeats of one
 * suite all hold the same tests, and parts don't.
 */
export function isSplit(reports: unknown[]): boolean {
    const suites = reports.map((report) =>
        [...new Set(reportTests(report).entries.map(({ id }) => id))]
            .sort()
            .join('\n')
    );
    return new Set(suites).size > 1;
}

/** Where a run's Playwright report is in its artifact. */
export const REPORT = path.join('json-report', 'results.json');

/**
 * Lists the artifacts in an earlier build's folder: its subfolders, or the
 * folder itself when one artifact was unpacked straight into it.
 */
export function buildArtifacts(folder: string): string[] {
    if (!existsSync(folder)) return [];
    if (existsSync(path.join(folder, REPORT))) return [folder];
    return readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(folder, entry.name))
        .sort();
}

/** The projects, usually browsers, a test failed and passed in. */
export interface Projects {
    fails: string[];
    passes: string[];
}

/**
 * Lists in which of a build's projects each failing test failed and passed. A
 * test that passed in one report and failed in another of the same project
 * counts as failed in it.
 * @param reports - the build's parsed reports, one per run
 * @returns the projects by test id, in report order
 */
export function failingProjects(reports: unknown[]): Map<string, Projects> {
    const read = reports.map((report) => reportTests(report));
    const found = new Map<string, Projects>();
    for (const { failingIds } of read) {
        for (const id of failingIds) found.set(id, { fails: [], passes: [] });
    }
    const entries = read.flatMap((report) => report.entries);
    const add = (list: string[], name: string): void => {
        if (!list.includes(name)) list.push(name);
    };
    for (const { id, test } of entries) {
        const projects = found.get(id);
        if (projects && isFailing(test)) {
            add(projects.fails, test.projectName ?? '');
        }
    }
    for (const { id, test } of entries) {
        const projects = found.get(id);
        const name = test.projectName ?? '';
        const passed = test.status === 'expected' || test.status === 'flaky';
        if (projects && passed && !projects.fails.includes(name)) {
            add(projects.passes, name);
        }
    }
    return found;
}

/**
 * Finds the outcome in an earlier build of every test failing in any of the
 * failing reports. A test that runs in several projects is looked up only in
 * those it fails in now, as long as the earlier build has one of them.
 * @param failingReports - the failing build's parsed reports, one per run
 * @param history - the earlier build's parsed reports, one per run
 * @returns `[id, outcome]` pairs, each failing id once, in report order
 */
export function historyOutcomes(
    failingReports: unknown[],
    history: unknown[]
): [string, string][] {
    const reports = history.map((report) => {
        const byId = new Map<string, ReportTest[]>();
        for (const { id, test } of reportTests(report).entries) {
            byId.set(id, [...(byId.get(id) ?? []), test]);
        }
        return byId;
    });
    return [...failingProjects(failingReports)].map(([id, { fails }]) => {
        const tests = reports.map((byId) => byId.get(id) ?? []);
        const same = tests.map((list) =>
            list.filter(({ projectName = '' }) => fails.includes(projectName))
        );
        const known = same.some((list) => list.length > 0) ? same : tests;
        return [id, buildOutcome(known.map(outcome))];
    });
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
            "Usage: node skills/failure-analyser/scripts/history-outcomes.ts <failing results.json>... <history build's folder or results.json>\n"
        );
        return 2;
    }
    const source = argv.at(-1) as string;
    const warnings: string[] = [];
    let lines: [string, string][];
    try {
        const failing = argv.slice(0, -1).map(readReport);
        const isFolder = existsSync(source) && statSync(source).isDirectory();
        const artifacts = isFolder ? buildArtifacts(source) : [];
        const files = isFolder
            ? artifacts
                  .map((artifact) => path.join(artifact, REPORT))
                  .filter((file) => existsSync(file))
            : [source];
        if (files.length === 0) {
            throw new Error(`${source} holds no ${REPORT}`);
        }
        const history = files.map(readReport);
        lines = historyOutcomes(failing, history);
        // Repeats of one suite may differ in number from build to build; parts don't.
        const parts = isSplit(failing) ? failing.length : 0;
        const expected = Math.max(artifacts.length, parts);
        if (isFolder && files.length < expected) {
            warnings.push(
                `${source} has ${files.length} report(s) where ${expected} were expected; an absent test may be in a missing one`
            );
        }
        files.forEach((file, i) => {
            const errors = parseReport(history[i]).errors?.length ?? 0;
            if (errors === 0) return;
            warnings.push(
                `${file} has ${errors} error(s) outside any test, such as a spec that failed to load; its tests read as absent`
            );
        });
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
    for (const warning of warnings) {
        process.stderr.write(`warning: ${warning}\n`);
    }
    return 0;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
