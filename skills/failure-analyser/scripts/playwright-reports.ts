/**
 * Finds the Playwright results in what a build uploaded, whichever reporter
 * wrote them, and gives them all in the shape of the JSON reporter, which the
 * other scripts read.
 *
 * - The JSON report is used as it is.
 * - The HTML report, which Playwright's starter workflow uploads, holds a zip
 *   with the results in its index.html.
 * - A blob report, which a split suite uploads, is a zip with a list of events.
 *
 * Playwright doesn't document what is inside the last two, so a new version
 * may change it. The CI job `playwright-versions` checks several versions.
 */
import path from 'node:path';
import {
    reportTests,
    stripAnsi,
    type ReportAttachment,
    type ReportError,
    type ReportResult,
    type ReportStep,
    type ReportTest,
} from './history-outcomes.ts';
import { isZip, readZip, type ZipFiles } from './zip.ts';

export type Kind = 'json' | 'html' | 'blob';

interface Suite {
    title: string;
    file: string;
    specs: Spec[];
    suites: Suite[];
}

interface Spec {
    title: string;
    file: string;
    line?: number;
    tests: ReportTest[];
}

/** Results in the shape of Playwright's JSON report. */
export interface JsonReport {
    config: { rootDir: string; configFile: string };
    suites: Suite[];
    errors: ReportError[];
}

/** One report found in an artifact. */
export interface FoundReport {
    kind: Kind;
    /** The report; an HTML one has no config, which `place` gives it. */
    report: JsonReport;
    /** Reads an attachment by the path the report names it with. */
    attachment: (name: string) => Buffer | undefined;
}

type Json = Record<string, unknown>;

function object(value: unknown): Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Json)
        : {};
}

function list(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function number(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
}

function posix(file: string): string {
    return file.replaceAll('\\', '/');
}

const START = 'data:application/zip;base64,';

/** Reads the zip an HTML report's index.html holds, or undefined without one. */
export function embeddedZip(html: string): ZipFiles | undefined {
    const at = html.indexOf(START, html.indexOf('playwrightReportBase64'));
    if (!html.includes('playwrightReportBase64') || at === -1) return undefined;
    const from = at + START.length;
    const rest = /[^A-Za-z0-9+/=]/g;
    rest.lastIndex = from;
    const end = rest.exec(html)?.index ?? html.length;
    return readZip(Buffer.from(html.slice(from, end), 'base64'));
}

const FRAME = /^\s*at .*:\d+:\d+\)?\s*$/;

/**
 * Splits an error as the HTML report has it, one text with the message, the
 * code around the line and the stack, into the JSON report's fields.
 */
export function splitError(value: unknown): ReportError {
    const whole =
        typeof value === 'string' ? value : text(object(value).message);
    const lines = whole.split('\n');
    const end = lines
        .map(stripAnsi)
        .findIndex(
            (line) =>
                /^ {3}at \S+:\d+$/.test(line) ||
                /^\s*>?\s*\d+ \|/.test(line) ||
                FRAME.test(line)
        );
    const message = (end === -1 ? lines : lines.slice(0, end))
        .join('\n')
        .trimEnd();
    const frames = lines.map(stripAnsi).filter((line) => FRAME.test(line));
    return { message, stack: [message, ...frames].join('\n') };
}

function htmlSteps(value: unknown): ReportStep[] {
    return list(value).map((entry) => {
        const step = object(entry);
        const error = step.error;
        return {
            title: text(step.title),
            ...(error ? { error: splitError(error) } : {}),
            steps: htmlSteps(step.steps),
        };
    });
}

function attachments(value: unknown): ReportAttachment[] {
    return list(value).map((entry) => {
        const { name, contentType, path: file, body, base64 } = object(entry);
        // The HTML report holds a short text as it is, a blob report as base64.
        const held =
            typeof body === 'string'
                ? Buffer.from(body).toString('base64')
                : base64;
        return {
            name: text(name),
            contentType: text(contentType),
            ...(typeof file === 'string' ? { path: posix(file) } : {}),
            ...(typeof held === 'string' ? { body: held } : {}),
        };
    });
}

function withErrors(errors: ReportError[]): Partial<ReportResult> {
    return errors.length > 0 ? { error: errors[0], errors } : { errors };
}

/** Puts tests into suites and specs, as the JSON report nests them. */
class Suites {
    readonly files: Suite[] = [];

    add(
        file: string,
        titles: string[],
        title: string,
        line: number | undefined,
        test: ReportTest
    ): void {
        let suite = find(this.files, file, file);
        for (const name of titles) suite = find(suite.suites, name, file);
        let spec = suite.specs.find(
            (known) => known.title === title && known.line === line
        );
        if (!spec) {
            spec = { title, file, line, tests: [] };
            suite.specs.push(spec);
        }
        spec.tests.push(test);
    }
}

function find(suites: Suite[], title: string, file: string): Suite {
    let suite = suites.find((known) => known.title === title);
    if (!suite) {
        suite = { title, file, specs: [], suites: [] };
        suites.push(suite);
    }
    return suite;
}

/**
 * Reads an HTML report's results. The report doesn't say where the suite's
 * folder is, so its `config` is empty until `place` fills it in.
 * @param files - the zip in its index.html
 */
export function fromHtml(files: ZipFiles): JsonReport {
    const read = (name: string): Json => {
        const file = files.get(name);
        if (!file) throw new Error(`the HTML report has no ${name}`);
        return object(JSON.parse(file().toString('utf8')));
    };
    const main = read('report.json');
    if (!Array.isArray(main.files)) {
        throw new Error('the HTML report has no list of files');
    }
    const suites = new Suites();
    for (const entry of main.files) {
        const details = read(`${text(object(entry).fileId)}.json`);
        for (const value of list(details.tests)) {
            const test = object(value);
            const location = object(test.location);
            const outcome = text(test.outcome);
            if (outcome === '') throw new Error('a test has no outcome');
            const results = list(test.results).map((item): ReportResult => {
                const result = object(item);
                return {
                    status: text(result.status),
                    startTime: text(result.startTime),
                    duration: number(result.duration),
                    ...withErrors(list(result.errors).map(splitError)),
                    steps: htmlSteps(result.steps),
                    attachments: attachments(result.attachments),
                };
            });
            suites.add(
                posix(text(location.file)),
                list(test.path).map(text),
                text(test.title),
                number(location.line),
                {
                    status: outcome,
                    projectName: text(test.projectName),
                    annotations: annotations(test.annotations),
                    results,
                }
            );
        }
    }
    return {
        config: { rootDir: '', configFile: '' },
        suites: suites.files,
        errors: list(main.errors).map(splitError),
    };
}

function annotations(value: unknown): { type: string }[] {
    return list(value).map((entry) => ({ type: text(object(entry).type) }));
}

/** Sums up a test's attempts, as Playwright's own reporters do. */
export function outcomeOf(statuses: string[], expected: string): string {
    const ran = statuses.filter((status) => status !== 'interrupted');
    if (ran.length === 0 && statuses.length > 0) return 'unexpected';
    if (ran.every((status) => status === 'skipped')) return 'skipped';
    const failed = ran.filter(
        (status) => status !== 'skipped' && status !== expected
    );
    if (failed.length === 0) return 'expected';
    return failed.length === ran.length ? 'unexpected' : 'flaky';
}

function blobError(value: unknown): ReportError {
    const error = object(value);
    const message = text(error.message) || text(error.value);
    return {
        // A test's error repeats the code and the stack after its message.
        message: splitError(message).message,
        stack: text(error.stack),
    };
}

interface BlobResult extends ReportResult {
    byId: Map<string, ReportStep>;
}

/** Reads a blob report's events, one JSON object per line. */
export function fromBlob(events: string): JsonReport {
    const suites = new Suites();
    const errors: ReportError[] = [];
    const tests = new Map<string, ReportTest>();
    const results = new Map<string, BlobResult>();
    let rootDir = '';
    let configFile = '';

    const visit = (value: unknown, titles: string[], project: string): void => {
        const suite = object(value);
        // Version 1 keeps suites and tests apart; version 2 has one list.
        const children = [
            ...list(suite.entries),
            ...list(suite.suites),
            ...list(suite.tests),
        ];
        for (const entry of children) {
            const child = object(entry);
            const title = text(child.title);
            if (typeof child.testId !== 'string') {
                visit(child, title ? [...titles, title] : titles, project);
                continue;
            }
            const location = object(child.location);
            const test: ReportTest = {
                status: 'skipped',
                projectName: project,
                annotations: annotations(child.annotations),
                results: [],
            };
            tests.set(child.testId, test);
            suites.add(
                posix(text(location.file)),
                titles,
                title,
                number(location.line),
                test
            );
        }
    };

    for (const line of events.split('\n')) {
        if (line.trim() === '') continue;
        const event = object(JSON.parse(line));
        const params = object(event.params);
        const result = results.get(
            text(params.resultId) || text(object(params.result).id)
        );
        switch (event.method) {
            case 'onConfigure': {
                const config = object(params.config);
                rootDir = posix(text(config.rootDir));
                const file = posix(text(config.configFile));
                configFile = file && path.posix.resolve(rootDir || '/', file);
                break;
            }
            case 'onProject': {
                const project = object(params.project);
                for (const file of list(project.suites)) {
                    visit(file, [], text(project.name));
                }
                break;
            }
            case 'onTestBegin': {
                const { id, startTime } = object(params.result);
                const started: BlobResult = {
                    status: 'interrupted',
                    startTime: new Date(startTime as number).toISOString(),
                    steps: [],
                    attachments: [],
                    errors: [],
                    byId: new Map(),
                };
                results.set(text(id), started);
                tests.get(text(params.testId))?.results?.push(started);
                break;
            }
            case 'onStepBegin': {
                const { id, title, category, parentStepId } = object(
                    params.step
                );
                // Like the JSON report, keep only what `test.step` made.
                if (category !== 'test.step') break;
                const step: ReportStep = { title: text(title), steps: [] };
                const parent = result?.byId.get(text(parentStepId));
                (parent ?? result)?.steps?.push(step);
                result?.byId.set(text(id), step);
                break;
            }
            case 'onStepEnd': {
                const { id, error } = object(params.step);
                const step = result?.byId.get(text(id));
                if (step && error) step.error = blobError(error);
                break;
            }
            case 'onAttach':
                result?.attachments?.push(...attachments(params.attachments));
                break;
            case 'onTestEnd': {
                const ended = object(params.result);
                const about = object(params.test);
                const test = tests.get(text(about.testId));
                if (!test || !result) break;
                result.status = text(ended.status);
                result.duration = number(ended.duration);
                Object.assign(
                    result,
                    withErrors(list(ended.errors).map(blobError))
                );
                // Older versions list the attachments here, not in onAttach.
                result.attachments?.push(...attachments(ended.attachments));
                const notes = annotations(
                    about.annotations ?? ended.annotations
                );
                if (notes.length > 0) test.annotations = notes;
                test.status = outcomeOf(
                    (test.results ?? []).map(({ status }) => status ?? ''),
                    text(about.expectedStatus)
                );
                break;
            }
            case 'onError':
                errors.push(blobError(params.error));
                break;
        }
    }
    for (const result of results.values()) {
        delete (result as Partial<BlobResult>).byId;
    }
    if (rootDir === '') throw new Error('the blob report has no config');
    return { config: { rootDir, configFile }, suites: suites.files, errors };
}

function isJsonReport(value: unknown): value is JsonReport {
    const report = object(value);
    return (
        typeof object(report.config).rootDir === 'string' &&
        Array.isArray(report.suites)
    );
}

/** The largest .json file that is opened to see whether it is a report. */
const MAX_JSON = 2 ** 28;

/**
 * Finds the Playwright reports in an artifact. When the artifact holds the
 * same results in several formats, only the first of JSON, HTML and blob is
 * given.
 * @param files - the artifact's files by path
 * @returns the reports, and one message per file that looks like a report but can't be read
 */
export function findReports(files: ZipFiles): {
    reports: FoundReport[];
    problems: string[];
} {
    const reports: FoundReport[] = [];
    const problems: string[] = [];
    const attempt = (name: string, read: () => FoundReport | undefined) => {
        try {
            const found = read();
            if (found) reports.push(found);
        } catch (error) {
            problems.push(
                `${name}: ${error instanceof Error ? error.message : String(error)}`
            );
        }
    };
    const names = [...files.keys()].sort();
    const open = (name: string): Buffer => (files.get(name) as () => Buffer)();

    for (const name of names) {
        if (!name.endsWith('.json') || /(^|\/)node_modules\//.test(name)) {
            continue;
        }
        let value: unknown;
        try {
            const bytes = open(name);
            if (bytes.length > MAX_JSON) continue;
            value = JSON.parse(bytes.toString('utf8'));
        } catch {
            continue;
        }
        if (!isJsonReport(value)) continue;
        const report = value;
        attempt(name, () => ({
            kind: 'json',
            report,
            attachment: (wanted) => bySuffix(files, wanted),
        }));
    }
    if (reports.length > 0) return { reports, problems };

    for (const name of names) {
        if (!/(^|\/)index\.html$/.test(name)) continue;
        attempt(name, () => {
            const inner = embeddedZip(open(name).toString('utf8'));
            if (!inner) return undefined;
            const folder = path.posix.dirname(name);
            return {
                kind: 'html',
                report: fromHtml(inner),
                attachment: (wanted) =>
                    files.get(path.posix.join(folder, wanted))?.(),
            };
        });
    }
    if (reports.length > 0) return { reports, problems };

    for (const name of names) {
        const isEvents = path.posix.basename(name) === 'report.jsonl';
        if (!isEvents && !name.endsWith('.zip')) continue;
        attempt(name, () => {
            let inner = files;
            let folder = path.posix.dirname(name);
            if (!isEvents) {
                const bytes = open(name);
                if (!isZip(bytes)) return undefined;
                inner = readZip(bytes);
                folder = '.';
            }
            const events = inner.get(path.posix.join(folder, 'report.jsonl'));
            if (!events) return undefined;
            return {
                kind: 'blob',
                report: fromBlob(events().toString('utf8')),
                attachment: (wanted) =>
                    inner.get(path.posix.join(folder, wanted))?.(),
            };
        });
    }
    return { reports, problems };
}

/** Finds the file an absolute path on the runner names, by its last parts. */
function bySuffix(files: ZipFiles, wanted: string): Buffer | undefined {
    const parts = posix(wanted).split('/');
    // At least the test's own folder and the file's name have to fit.
    for (let from = 0; from <= parts.length - 2; from++) {
        const tail = parts.slice(from).join('/');
        if (tail.startsWith('/')) continue;
        for (const [name, read] of files) {
            if (name === tail || name.endsWith(`/${tail}`)) return read();
        }
    }
    return undefined;
}

/** Lists a report's spec files as the report names them. */
export function specFiles(report: JsonReport): string[] {
    const found = new Set<string>();
    const walk = ({ specs = [], suites = [] }: Partial<Suite>): void => {
        for (const spec of specs) found.add(posix(spec.file));
        suites.forEach(walk);
    };
    report.suites.forEach(walk);
    return [...found];
}

const CONFIG = /(^|\/)playwright[\w.-]*\.config\.[cm]?[jt]s$/;

/** Where a suite is in its repo; both folders are `''` or end in `/`. */
export interface Place {
    /** The folder its spec paths start from. */
    specs: string;
    /** The folder of its Playwright config. */
    config: string;
    configFile: string;
    /** Whether other folders of the repo fit as well. */
    ambiguous: boolean;
}

/**
 * Finds a suite's folders in the repo for a report that doesn't name them.
 * @param specs - the spec files as the report names them
 * @param repoFiles - every file of the repo at the build's commit
 * @param frames - the paths in the report's stacks, which can tell folders apart
 */
export function findPlace(
    specs: string[],
    repoFiles: string[],
    frames: string[] = []
): Place {
    if (specs.length === 0) throw new Error('the report names no spec file');
    const files = new Set(repoFiles);
    const [first] = specs;
    const folders = repoFiles
        .filter((file) => file === first || file.endsWith(`/${first}`))
        .map((file) => file.slice(0, file.length - first.length));
    let fits = folders.filter((folder) =>
        specs.every((spec) => files.has(path.posix.normalize(folder + spec)))
    );
    if (fits.length === 0) {
        throw new Error(
            `the repo has no folder that holds the report's spec files, such as ${first}`
        );
    }
    const keep = (test: (folder: string) => boolean): void => {
        const kept = fits.filter(test);
        if (kept.length > 0) fits = kept;
    };
    // `/work/e2e/a.spec.ts` ends in both `e2e/a.spec.ts` and `a.spec.ts`.
    keep((folder) =>
        frames.some((frame) => frame.endsWith(`/${folder}${first}`))
    );
    const configs = repoFiles.filter((file) => CONFIG.test(file));
    const above = (folder: string): string[] =>
        configs
            .filter((file) =>
                folder.startsWith(file.slice(0, file.lastIndexOf('/') + 1))
            )
            .sort((a, b) => b.split('/').length - a.split('/').length);
    keep((folder) => above(folder).length > 0);
    const best = fits.sort((a, b) => b.length - a.length)[0];
    const [configFile = `${best}playwright.config.ts`] = above(best);
    return {
        specs: best,
        config: configFile.slice(0, configFile.lastIndexOf('/') + 1),
        configFile,
        ambiguous: fits.length > 1,
    };
}

/** Lists the runner's paths in a report's stacks. */
export function framePaths(report: JsonReport): string[] {
    const found = new Set<string>();
    const walk = ({ specs = [], suites = [] }: Partial<Suite>): void => {
        for (const { tests } of specs) {
            for (const { results = [] } of tests) {
                for (const { errors = [] } of results) {
                    for (const { stack = '' } of errors) {
                        for (const line of stack.split('\n')) {
                            const frame =
                                /^\s*at (?:.*? \()?(.+?):\d+:\d+\)?\s*$/.exec(
                                    line
                                );
                            if (frame) found.add(posix(frame[1]));
                        }
                    }
                }
            }
        }
        suites.forEach(walk);
    };
    report.suites.forEach(walk);
    return [...found];
}

/**
 * Gives an HTML report the config the JSON report would have had, with the
 * folders on the runner, which its stacks name.
 * @param report - the report, whose config is empty
 * @param place - where the suite is in the repo
 * @param checkout - the runner's checkout folder, for a report without stacks
 */
export function withPlace(
    report: JsonReport,
    place: Place,
    checkout: string
): JsonReport {
    let base = `${checkout}/`;
    const specs = specFiles(report);
    for (const frame of framePaths(report)) {
        const tail = specs
            .map((spec) => place.specs + spec)
            .find((file) => frame.endsWith(`/${file}`));
        if (tail) {
            base = frame.slice(0, frame.length - tail.length);
            break;
        }
    }
    return {
        ...report,
        config: {
            rootDir: (base + place.specs).replace(/\/$/, ''),
            configFile: base + place.configFile,
        },
    };
}

/** Names each test of a report with its project, to compare reports. */
export function testKeys(report: JsonReport): string[] {
    return reportTests(report).entries.map(
        ({ id, test }) => `${id}\t${test.projectName ?? ''}`
    );
}
