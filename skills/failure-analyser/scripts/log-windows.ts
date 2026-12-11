/**
 * Lays out one run's test timeline beside its application logs, the same way
 * every run, so the analyser reads the evidence for steps 4 and 7 in one call:
 *
 * 1. Timeline: every test attempt in start order, with its status, start, end
 *    and lister id, and the stretches of failing attempts between passes.
 * 2. Lifecycle markers: restarts, shutdowns, database stops and starts, OOM
 *    kills and container exits, across the whole of each log.
 * 3. Per stretch: the log lines inside its time window.
 * 4. Per failing test: its window's line numbers in each log, every non-access
 *    line, every failed or slow access line, and a count of the rest.
 *
 * It only lays out evidence; the analyser still decides the groups.
 *
 * Usage: node skills/failure-analyser/scripts/log-windows.ts <artifact dir> <config.json>
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { failingTestIds, parseReport, testId } from './failing-tests.ts';

/** Padding added to each side of a window, to catch the line where an outage began. */
export const PAD_MS = 1000;

/** An access line counts as slow when completion minus receipt is at least this. */
export const SLOW_MS = 5000;

/**
 * Lines that mark a process stopping, starting or dying, by kind. One list
 * for every project the plugin serves: add a server's wording here.
 */
export const LIFECYCLE_PATTERNS: { kind: string; pattern: RegExp }[] = [
    // Any server
    { kind: 'stop', pattern: /shutting down|\bshutdown\b/i },
    // Apache httpd: AH00169-AH00176 are stop and restart signals.
    { kind: 'stop', pattern: /\bAH0017[0-6]\b|caught SIG\w+/ },
    { kind: 'start', pattern: /\bAH00(?:163|094|558|489)\b/ },
    // nginx
    {
        kind: 'stop',
        pattern: /gracefully shutting down|signal \d+ \(SIG\w+\) received/,
    },
    { kind: 'start', pattern: /start worker process|nginx\/[\d.]+ started/ },
    // PHP-FPM
    { kind: 'stop', pattern: /exiting, bye-bye|Terminating \.\.\./ },
    { kind: 'start', pattern: /fpm is running|ready to handle connections/ },
    // MariaDB and MySQL
    {
        kind: 'stop',
        pattern:
            /Normal shutdown|Shutdown complete|Starting shutdown|Received SHUTDOWN/,
    },
    {
        kind: 'start',
        pattern:
            /ready for connections|Starting (?:MariaDB|MySQL)|starting as process|Entrypoint script for \w+ Server/,
    },
    // PostgreSQL
    {
        kind: 'stop',
        pattern:
            /received (?:fast|smart|immediate) shutdown request|database system is (?:shut down|shutting down)|terminating connection due to administrator command/,
    },
    {
        kind: 'start',
        pattern:
            /database system is (?:ready to accept connections|starting up)|database system was (?:interrupted|shut down)/,
    },
    // Redis
    {
        kind: 'stop',
        pattern: /Received SIG\w+ scheduling shutdown|ready to exit, bye bye/,
    },
    { kind: 'start', pattern: /Ready to accept connections/ },
    // Memory and fatal signals
    {
        kind: 'killed',
        pattern:
            /out of memory|\boom[-_ ]?kill|\bOOM\b|\bKilled\b|SIGKILL|Segmentation fault|core dumped/i,
    },
    // Containers and process managers
    {
        kind: 'exit',
        pattern:
            /exited with code|\bExited \(\d+\)|container \S+ (?:died|exited|restarting|stopped)|Gracefully stopping|\bRestarting\b/i,
    },
];

const MONTHS: Record<string, number> = {
    jan: 0,
    feb: 1,
    mar: 2,
    apr: 3,
    may: 4,
    jun: 5,
    jul: 6,
    aug: 7,
    sep: 8,
    oct: 9,
    nov: 10,
    dec: 11,
};

/** `docker compose logs -t`: an optional `service  | ` then an ISO time ending in Z. */
const DOCKER_PREFIX =
    /^(?:(\S+)\s+\|\s?)?(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z\s/;
/** Apache and nginx access `%t`: `[26/Nov/2026:18:32:10 +0000]`, read only on an access line. */
const ACCESS_TIME =
    /\[(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})\]/;
/** What may come before a line's own timestamp: a compose `service | ` and a `[`. */
const LEAD = /^(?:\S+\s+\|\s?)?\[?/.source;
/** Apache error log: `[Thu Nov 26 18:32:56.560938 2026]`. */
const APACHE_ERROR_TIME = new RegExp(
    LEAD +
        /[A-Za-z]{3} ([A-Za-z]{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))? (\d{4})\]/
            .source
);
/** PHP error log: `[26-Nov-2026 18:31:59 UTC]`, with an optional zone name. */
const PHP_TIME = new RegExp(
    LEAD +
        /(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2})(?: ([A-Za-z_/+-]+))?\]/
            .source
);
/**
 * ISO and near-ISO: monolog `2026-11-26T18:31:36.306979+00:00`, MariaDB
 * `2026-11-26 18:31:59`, nginx `2026/11/26 18:31:59`, PostgreSQL
 * `2026-11-26 18:31:59.123 UTC`.
 */
const ISO_TIME = new RegExp(
    LEAD +
        /(\d{4})[-/](\d{2})[-/](\d{2})[T ] ?(\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d+))?(?: ?(Z|[+-]\d{2}:?\d{2}))?(?: ([A-Z]{3,5}|[A-Z][a-z]+\/[A-Za-z_/]+)\b)?/
            .source
);
/** A request line and status in Common or Combined Log Format. */
const ACCESS_REQUEST = /"(?:[A-Z]+ \S+(?: HTTP\/[\d.]+)?|-)" (\d{3}) /;

/** Zone names read as UTC without a warning. */
const UTC_NAMES = new Set(['UTC', 'GMT', 'Z', 'Etc/UTC']);

/**
 * True for a word after a time that names a zone: an `Area/City` name or a
 * common abbreviation. Other capitalised words, such as `INFO`, are not zones.
 */
function isZoneName(word: string): boolean {
    return (
        word.includes('/') ||
        UTC_NAMES.has(word) ||
        /^(?:[A-Z]{1,3}[SD]?T|MSK|TRT|IST|BST)$/.test(word)
    );
}

function fraction(digits: string | undefined): number {
    return digits ? Number(`0.${digits}`) * 1000 : 0;
}

function offsetMs(zone: string | undefined): number {
    if (!zone || zone === 'Z') return 0;
    const m = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
    if (!m) return 0;
    const minutes = Number(m[2]) * 60 + Number(m[3]);
    return (m[1] === '-' ? -1 : 1) * minutes * 60_000;
}

function utc(
    year: string,
    month: number,
    day: string,
    h: string,
    m: string,
    s: string,
    frac?: string
): number {
    return (
        Date.UTC(
            Number(year),
            month,
            Number(day),
            Number(h),
            Number(m),
            Number(s)
        ) + fraction(frac)
    );
}

function monthIndex(name: string): number | undefined {
    return MONTHS[name.toLowerCase()];
}

/** The timestamps one log line carries, in epoch milliseconds. */
export interface LineTimes {
    /** The compose service name before `|`, when the line has one. */
    service?: string;
    /** The time the line was written: the docker prefix, else a timestamp at the line's start. */
    time?: number;
    /** An access line's `%t`: when the request was received, to the second. */
    receipt?: number;
    /** A zone name other than UTC that the time carried; the time was read as UTC. */
    zone?: string;
}

/**
 * Reads the timestamps in a log line. A line's own time is the docker
 * prefix, else a timestamp at its start (after an optional `service |` and
 * `[`); a date later in the line, such as a query parameter, is not a time.
 * An access line also has its `%t`, wherever it stands. Times without a
 * zone, and zone names, are read as UTC; a zone name other than UTC is
 * returned so the output can warn.
 * @param line - one log line
 * @returns its write time and, for an access line, its receipt time
 */
export function parseLineTimes(line: string): LineTimes {
    const result: LineTimes = {};
    const docker = DOCKER_PREFIX.exec(line);
    if (docker) {
        result.service = docker[1];
        result.time = utc(
            docker[2],
            Number(docker[3]) - 1,
            docker[4],
            docker[5],
            docker[6],
            docker[7],
            docker[8]
        );
    }
    const access = ACCESS_REQUEST.test(line) ? ACCESS_TIME.exec(line) : null;
    const accessMonth = access ? monthIndex(access[2]) : undefined;
    if (access && accessMonth !== undefined) {
        result.receipt =
            utc(
                access[3],
                accessMonth,
                access[1],
                access[4],
                access[5],
                access[6]
            ) - offsetMs(access[7]);
    }
    if (result.time !== undefined) return result;
    if (result.receipt !== undefined) {
        result.time = result.receipt;
        return result;
    }
    const apache = APACHE_ERROR_TIME.exec(line);
    const apacheMonth = apache ? monthIndex(apache[1]) : undefined;
    if (apache && apacheMonth !== undefined) {
        result.time = utc(
            apache[7],
            apacheMonth,
            apache[2],
            apache[3],
            apache[4],
            apache[5],
            apache[6]
        );
        return result;
    }
    const php = PHP_TIME.exec(line);
    const phpMonth = php ? monthIndex(php[2]) : undefined;
    if (php && phpMonth !== undefined) {
        result.time = utc(php[3], phpMonth, php[1], php[4], php[5], php[6]);
        if (php[7] && !UTC_NAMES.has(php[7])) result.zone = php[7];
        return result;
    }
    const iso = ISO_TIME.exec(line);
    if (iso) {
        result.time =
            utc(
                iso[1],
                Number(iso[2]) - 1,
                iso[3],
                iso[4],
                iso[5],
                iso[6],
                iso[7]
            ) - offsetMs(iso[8]);
        const zone = iso[9];
        if (zone && isZoneName(zone) && !UTC_NAMES.has(zone)) {
            result.zone = zone;
        }
    }
    return result;
}

/** One line of an application log, with the times the window logic uses. */
export interface LogLine {
    /** 1-based line number in the file. */
    no: number;
    text: string;
    /** The compose service before `|`, or '' for a log of one source. */
    service: string;
    /** The line's own time, or the last time before it from the same service. */
    time?: number;
    /** True when `time` was carried forward from an earlier line. */
    carried: boolean;
    /** An access line's receipt time (`%t`). */
    receipt?: number;
    /** An access line's HTTP status; undefined for every other line. */
    status?: number;
    /** A zone name other than UTC on the line's own time, read as UTC. */
    zone?: string;
}

/**
 * Parses a log file's text into lines, carrying the last timestamp forward
 * to lines without one. In `docker compose logs` output the timestamp is
 * carried per service, because services' lines interleave.
 * @param text - the file's contents
 * @returns one entry per line
 */
export function parseLog(text: string): LogLine[] {
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const lastTime = new Map<string, number>();
    return lines.map((raw, i) => {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        const times = parseLineTimes(line);
        const service =
            times.service ?? /^(\S+)\s+\|(?:\s|$)/.exec(line)?.[1] ?? '';
        let time = times.time;
        let carried = false;
        if (time === undefined) {
            time = lastTime.get(service);
            carried = time !== undefined;
        } else {
            lastTime.set(service, time);
        }
        const request = ACCESS_REQUEST.exec(line);
        return {
            no: i + 1,
            text: line,
            service,
            time,
            carried,
            receipt: request ? times.receipt : undefined,
            status: request ? Number(request[1]) : undefined,
            zone: times.zone,
        };
    });
}

/** How long an access line's request took: completion minus `%t`, when both exist. */
export function requestMs(line: LogLine): number | undefined {
    if (line.status === undefined || line.receipt === undefined)
        return undefined;
    if (line.time === undefined || line.time === line.receipt) return undefined;
    return line.time - line.receipt;
}

function isAccess(line: LogLine): boolean {
    return line.status !== undefined;
}

/** True for a non-access line, or an access line that failed or was slow. */
export function isNotable(line: LogLine): boolean {
    if (!isAccess(line)) return true;
    if ((line.status ?? 0) >= 400) return true;
    return (requestMs(line) ?? 0) >= SLOW_MS;
}

/** True when the line falls in the window; an access line counts when its request overlaps it. */
export function inWindow(line: LogLine, from: number, to: number): boolean {
    if (line.time === undefined) return false;
    const begin =
        line.receipt !== undefined
            ? Math.min(line.receipt, line.time)
            : line.time;
    return begin <= to && line.time >= from;
}

/** The kind of the first lifecycle pattern the line matches, if any. */
export function lifecycleKind(line: LogLine): string | undefined {
    if (isAccess(line)) return undefined;
    return LIFECYCLE_PATTERNS.find((p) => p.pattern.test(line.text))?.kind;
}

/**
 * One log entry: a line with its own timestamp and the lines after it that
 * carry none, such as a stack trace.
 */
export interface Entry {
    head: LogLine;
    rest: LogLine[];
    /** The entry's text with timestamps removed, for spotting repeats. */
    key: string;
}

/** A line's text without the times the parser reads, for spotting repeats. */
function sameKey(line: LogLine): string {
    const text = line.text.replace(DOCKER_PREFIX, '').replace(ACCESS_TIME, '');
    for (const pattern of [APACHE_ERROR_TIME, PHP_TIME, ISO_TIME]) {
        const match = pattern.exec(text);
        if (match) return text.slice(match[0].length);
    }
    return text;
}

/**
 * Groups lines into entries: a line that carries a timestamp of its own (or
 * any access line) starts an entry, and a line right after it with a carried
 * timestamp continues it.
 * @param lines - the lines to print, in file order
 * @returns the entries
 */
export function toEntries(lines: LogLine[]): Entry[] {
    const entries: Entry[] = [];
    let previous: LogLine | undefined;
    for (const line of lines) {
        const current = entries.at(-1);
        if (
            current &&
            line.carried &&
            !isAccess(line) &&
            previous &&
            line.no === previous.no + 1
        ) {
            current.rest.push(line);
            current.key += `\n${sameKey(line)}`;
        } else {
            entries.push({ head: line, rest: [], key: sameKey(line) });
        }
        previous = line;
    }
    return entries;
}

/** A block of one to three entries, repeated `repeat` times in a row. */
export interface Collapsed {
    entries: Entry[];
    repeat: number;
    /** Every entry the block covers, all repeats included. */
    members: Entry[];
    /** The last line of the last repeat. */
    lastNo: number;
}

function lastNo(entry: Entry): number {
    return (entry.rest.at(-1) ?? entry.head).no;
}

/**
 * Folds consecutive repeats of an entry, or of a block of up to three
 * entries, ignoring the timestamps in them.
 * @param entries - the entries to print, in order
 * @returns the entries with repeats folded
 */
export function collapse(entries: Entry[]): Collapsed[] {
    const keys = entries.map((e) => e.key);
    const out: Collapsed[] = [];
    let i = 0;
    while (i < entries.length) {
        let best = { size: 1, repeat: 1 };
        for (let size = 1; size <= 3; size++) {
            let repeat = 1;
            while (
                i + (repeat + 1) * size <= entries.length &&
                keys
                    .slice(i, i + size)
                    .every((k, j) => keys[i + repeat * size + j] === k)
            ) {
                repeat++;
            }
            if (repeat > 1 && repeat * size > best.repeat * best.size) {
                best = { size, repeat };
            }
        }
        const span = best.size * best.repeat;
        out.push({
            entries: entries.slice(i, i + best.size),
            repeat: best.repeat,
            members: entries.slice(i, i + span),
            lastNo: lastNo(entries[i + span - 1]),
        });
        i += span;
    }
    return out;
}

/** One attempt of one test, as the timeline lists it. */
export interface Attempt {
    /** 1-based position in start order. */
    n: number;
    id: string;
    project: string;
    /** The attempt's result status: passed, failed, timedOut, skipped, interrupted. */
    status: string;
    /** The test's outcome over all attempts: expected, unexpected, flaky, skipped. */
    outcome: string;
    retry: number;
    start: number;
    end: number;
    /** True when the lister lists this test as failing. */
    listed: boolean;
    /** The stretch this failing attempt belongs to, 1-based. */
    stretch?: number;
}

/** A maximal run of failing attempts with no passing attempt between them. */
export interface Stretch {
    index: number;
    attempts: Attempt[];
    before?: Attempt;
    after?: Attempt;
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Json)
        : {};
}

function list(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function toPosix(p: string): string {
    return p.replaceAll('\\', '/');
}

/** True for an attempt that failed: an error or a timeout. */
export function isFailedStatus(status: string): boolean {
    return status === 'failed' || status === 'timedOut';
}

/**
 * Lists every attempt of every test in a Playwright JSON report in start
 * order, with the lister's id. Ids follow `failing-tests.ts`: the spec path
 * from the Playwright config's folder, then describe titles, then the title.
 * @param raw - the parsed JSON report
 * @returns the attempts, numbered from 1
 */
export function timeline(raw: unknown): Attempt[] {
    const listed = new Set(failingTestIds(parseReport(raw)));
    const report = obj(raw);
    const config = obj(report.config);
    const configDir = path.posix.dirname(toPosix(str(config.configFile)));
    const testDir = toPosix(str(config.rootDir));
    const attempts: Omit<Attempt, 'n'>[] = [];

    const walk = (suite: Json, titles: string[]): void => {
        for (const specValue of list(suite.specs)) {
            const spec = obj(specValue);
            const specPath = path.posix.relative(
                configDir,
                path.posix.join(testDir, toPosix(str(spec.file)))
            );
            const id = testId(specPath, titles, str(spec.title));
            for (const testValue of list(spec.tests)) {
                const test = obj(testValue);
                const outcome = str(test.status);
                for (const resultValue of list(test.results)) {
                    const result = obj(resultValue);
                    const start = Date.parse(str(result.startTime));
                    if (Number.isNaN(start)) continue;
                    const duration =
                        typeof result.duration === 'number'
                            ? result.duration
                            : 0;
                    attempts.push({
                        id,
                        project: str(test.projectName),
                        status: str(result.status),
                        outcome,
                        retry:
                            typeof result.retry === 'number' ? result.retry : 0,
                        start,
                        end: start + Math.max(0, duration),
                        listed: outcome === 'unexpected' && listed.has(id),
                    });
                }
            }
        }
        for (const child of list(suite.suites)) {
            const c = obj(child);
            const title = str(c.title);
            walk(c, title ? [...titles, title] : titles);
        }
    };
    for (const fileSuite of list(report.suites)) walk(obj(fileSuite), []);

    return attempts
        .map((a, i) => ({ a, i }))
        .sort((x, y) => x.a.start - y.a.start || x.i - y.i)
        .map(({ a }, i) => ({ ...a, n: i + 1 }));
}

/**
 * Finds the stretches: maximal runs of failing attempts in start order,
 * ended by a passing attempt. Skipped and interrupted attempts neither end
 * nor join a stretch. Sets each failing attempt's `stretch`.
 * @param attempts - the timeline
 * @returns the stretches, numbered from 1
 */
export function findStretches(attempts: Attempt[]): Stretch[] {
    const stretches: Stretch[] = [];
    let current: Stretch | undefined;
    let lastPass: Attempt | undefined;
    for (const a of attempts) {
        if (isFailedStatus(a.status)) {
            if (!current) {
                current = {
                    index: stretches.length + 1,
                    attempts: [],
                    before: lastPass,
                };
                stretches.push(current);
            }
            a.stretch = current.index;
            current.attempts.push(a);
        } else if (a.status === 'passed') {
            if (current) current.after = a;
            current = undefined;
            lastPass = a;
        }
    }
    return stretches;
}

/** One configured log, read or missing. */
export interface LoadedLog {
    path: string;
    about: string;
    lines?: LogLine[];
}

interface Context {
    attempts: Attempt[];
    day: string;
}

function clock(ms: number, ctx: Context): string {
    const iso = new Date(ms).toISOString();
    const time = iso.slice(11, 23);
    return iso.slice(0, 10) === ctx.day ? time : `${iso.slice(0, 10)} ${time}`;
}

function attemptTag(a: Attempt): string {
    const stretch = a.stretch ? ` S${a.stretch}` : '';
    return `#${a.n}${stretch}`;
}

/** Which tests were running at a moment, or which it fell between. */
function during(ms: number, ctx: Context): string {
    const running = ctx.attempts.filter((a) => a.start <= ms && ms <= a.end);
    if (running.length > 0) {
        const shown = running.slice(0, 3).map(attemptTag).join(', ');
        const more = running.length > 3 ? ` +${running.length - 3}` : '';
        return `during ${shown}${more}`;
    }
    const before = ctx.attempts.filter((a) => a.end < ms).at(-1);
    const after = ctx.attempts.find((a) => a.start > ms);
    if (!before && !after) return 'no tests';
    if (!before) return `before #${after!.n}`;
    if (!after) return `after #${before.n}`;
    return `between ${attemptTag(before)} and ${attemptTag(after)}`;
}

const STATUS_WORDS: Record<string, string> = {
    passed: 'pass',
    failed: 'FAIL',
    timedOut: 'TIMEOUT',
    skipped: 'skip',
};

function statusWord(a: Attempt): string {
    return STATUS_WORDS[a.status] ?? a.status;
}

/**
 * The attempt's project when its test runs in several, its retry, and
 * whether the test is flaky.
 */
function attemptNotes(a: Attempt, multiProject: Set<string>): string {
    const notes = [
        multiProject.has(a.id) && a.project ? `[${a.project}]` : '',
        a.retry > 0 ? `(retry ${a.retry})` : '',
        a.outcome === 'flaky' ? 'flaky' : '',
    ].filter(Boolean);
    return notes.length > 0 ? ` ${notes.join(' ')}` : '';
}

function renderLine(line: LogLine, tags = ''): string {
    const took = requestMs(line);
    const slow =
        took !== undefined && took >= SLOW_MS
            ? `  [took ${(took / 1000).toFixed(1)} s]`
            : '';
    return `L${line.no}${tags ? ` (${tags})` : ''}: ${line.text}${slow}`;
}

/** A continuation line that belongs to a stack trace: a frame, its header or a blank line. */
const FRAME_LINE =
    /^\s*(?:#\d+\s|at\s|PHP\s+\d+\.\s|Stack trace:?\s*$|PHP Stack trace:|\{main\}|\.\.\. \d+ more|thrown in\b|$)/;

/** A line range, `L3-L5`, or one line, `L3`. */
function lineSpan(first: number, last: number): string {
    return first === last ? `L${first}` : `L${first}-L${last}`;
}

/** Collapses sorted line numbers into runs: `L3-L5, L9`. */
export function lineRuns(numbers: number[]): string {
    const runs: string[] = [];
    let i = 0;
    while (i < numbers.length) {
        let j = i;
        while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j++;
        runs.push(lineSpan(numbers[i], numbers[j]));
        i = j + 1;
    }
    return runs.join(', ');
}

/** An entry's continuation lines with stack frames folded into counts. */
function renderRest(entry: Entry, indent: string): string[] {
    const out: string[] = [];
    let frames: LogLine[] = [];
    const flush = (): void => {
        if (frames.length === 0) return;
        const range = lineSpan(frames[0].no, frames.at(-1)!.no);
        out.push(
            `${indent}  [${frames.length} frame line${frames.length === 1 ? '' : 's'}, ${range}]`
        );
        frames = [];
    };
    for (const line of entry.rest) {
        if (FRAME_LINE.test(line.text)) {
            frames.push(line);
        } else {
            flush();
            out.push(indent + renderLine(line));
        }
    }
    flush();
    return out;
}

/** Writes how the tests' windows cover a line: `(#47 #48)`, or nothing. */
type Tagger = (entries: Entry[]) => string;

/**
 * Lays out folded entries. Stack frames in an entry's continuation lines are
 * counted, not shown. An entry already shown in the same window shows only
 * its first line.
 */
function renderCollapsed(
    groups: Collapsed[],
    indent: string,
    tag: Tagger
): string[] {
    const out: string[] = [];
    const seen = new Map<string, number>();
    for (const g of groups) {
        for (const entry of g.entries) {
            out.push(indent + renderLine(entry.head, tag([entry])));
            if (entry.rest.length === 0) continue;
            const first = seen.get(entry.key);
            if (first !== undefined) {
                out.push(
                    `${indent}  [+${entry.rest.length} lines to L${lastNo(entry)}, as after L${first}]`
                );
            } else {
                seen.set(entry.key, entry.head.no);
                out.push(...renderRest(entry, indent));
            }
        }
        if (g.repeat > 1) {
            const what =
                g.entries.length === 1
                    ? 'the entry above'
                    : `the ${g.entries.length} entries above`;
            const tags = tag(g.members);
            out.push(
                `${indent}  [${what} x${g.repeat} in a row, last L${g.lastNo}]${tags ? ` (${tags})` : ''}`
            );
        }
    }
    return out;
}

function windowLines(log: LoadedLog, from: number, to: number): LogLine[] {
    return (log.lines ?? []).filter((l) => inWindow(l, from, to));
}

/**
 * Names a window's first and last line numbers, per service when the log
 * interleaves several (`db-1 L116-L124, app-1 L371-L413`), so each range
 * can be read with `sed -n`.
 */
export function windowRanges(lines: LogLine[]): string {
    const ranges = new Map<string, [number, number]>();
    for (const l of lines) {
        const range = ranges.get(l.service);
        if (range) range[1] = l.no;
        else ranges.set(l.service, [l.no, l.no]);
    }
    return [...ranges]
        .map(
            ([service, [first, last]]) =>
                `${service ? `${service} ` : ''}${lineSpan(first, last)}`
        )
        .join(', ');
}

function windowHead(log: LoadedLog, lines: LogLine[], indent: string): string {
    const other = lines.filter((l) => !isNotable(l)).length;
    return `${indent}${log.path} ${windowRanges(lines)}: ${other} other access line${other === 1 ? '' : 's'}`;
}

/**
 * Builds the whole plain-text layout.
 * @param attempts - the timeline, with stretches set
 * @param stretches - the stretches
 * @param logs - the configured logs, read or missing
 * @param title - what the header names, usually the artifact dir
 * @returns the output text
 */
export function render(
    attempts: Attempt[],
    stretches: Stretch[],
    logs: LoadedLog[],
    title: string,
    options: RenderOptions = {}
): string {
    const day =
        attempts.length > 0
            ? new Date(attempts[0].start).toISOString().slice(0, 10)
            : '';
    const ctx: Context = { attempts, day };
    const present = logs.filter((l) => l.lines);
    const projectsOf = new Map<string, Set<string>>();
    for (const a of attempts) {
        projectsOf.set(
            a.id,
            (projectsOf.get(a.id) ?? new Set()).add(a.project)
        );
    }
    const multiProject = new Set(
        [...projectsOf].filter(([, p]) => p.size > 1).map(([id]) => id)
    );
    const failing = attempts.filter(
        (a) => a.listed && isFailedStatus(a.status)
    );
    const ids = options.ids ?? [];
    const named = attempts.filter((a) => ids.includes(a.id));
    const unknown = ids.filter((id) => !attempts.some((a) => a.id === id));
    const laidOut = ids.length > 0 ? named : failing;
    const windowOf = (a: Attempt): [number, number] => [
        a.start - PAD_MS,
        a.end + PAD_MS,
    ];
    const tag: Tagger = (entries) => {
        const lines = entries.map((e) => e.head);
        const hits = failing.filter((a) =>
            lines.some((l) => inWindow(l, ...windowOf(a)))
        );
        return hits.length > 0 ? hits.map((a) => `#${a.n}`).join(' ') : '';
    };
    const out: string[] = [];

    out.push(`# Log windows: ${title}`);
    out.push(
        `Times are UTC on ${day || 'no date'} unless a date is shown. A log time with no zone, or with a zone name, is read as UTC; a WARNING under Logs flags a zone name other than UTC, and a log with no timed line inside the run.`,
        `A test's window is its start to start + duration, padded by ${PAD_MS / 1000} s each side; a stretch's window runs from its first test's start to its last test's end, padded the same.`,
        'A line without a timestamp takes the last one before it (per service in docker compose logs).',
        `Shown: every non-access line, and access lines with status >= 400 or slow (completion minus %t >= ${SLOW_MS / 1000} s). Stack frames and repeats are folded, and (#n ...) after a line number names the failing tests whose window holds it. sed -n '<first>,<last>p' <log> reads any range in full.`,
        options.workers !== undefined && options.workers > 1
            ? `Workers: ${options.workers}. Stretches assume tests ran one at a time: with several workers, a pass on another worker ends a stretch, and tests overlap in time.`
            : `Workers: ${options.workers ?? 'not recorded'}.`,
        'Logs:'
    );
    for (const log of logs) {
        out.push(
            log.lines
                ? `  ${log.path} (${log.lines.length} lines): ${log.about}`
                : `  ${log.path}: MISSING from this artifact`
        );
        for (const warning of logWarnings(log, attempts)) {
            out.push(`    WARNING: ${warning}`);
        }
    }

    out.push(
        '',
        `## 1. Timeline: ${attempts.length} attempts in start order, ${stretches.length} stretch${stretches.length === 1 ? '' : 'es'}`,
        'Columns: #, stretch (S<n> marks a failing attempt in stretch n), status, start, end, id.'
    );
    for (const a of attempts) {
        out.push(
            `${`#${a.n}`.padStart(4)} ${(a.stretch ? `S${a.stretch}` : '').padEnd(3)} ${statusWord(a).padEnd(7)} ${clock(a.start, ctx)} ${clock(a.end, ctx)}  ${a.id}${attemptNotes(a, multiProject)}`
        );
    }
    out.push('Stretches, failing attempts with no pass between them:');
    if (stretches.length === 0) out.push('  none');
    for (const s of stretches) {
        const first = s.attempts[0];
        const last = s.attempts.at(-1)!;
        const end = Math.max(...s.attempts.map((a) => a.end));
        const before = s.before
            ? `after pass #${s.before.n} ended ${clock(s.before.end, ctx)}`
            : 'from the run start';
        const after = s.after
            ? `until pass #${s.after.n} started ${clock(s.after.start, ctx)}`
            : 'to the run end';
        out.push(
            `  S${s.index}: #${first.n}-#${last.n}, ${s.attempts.length} failing, ${clock(first.start, ctx)} to ${clock(end, ctx)}; ${before}, ${after}`
        );
    }

    out.push('', '## 2. Lifecycle markers, whole of each log');
    for (const log of present) {
        const markers = log.lines!.filter((l) => lifecycleKind(l));
        out.push(
            `### ${log.path}: ${markers.length} marker line${markers.length === 1 ? '' : 's'}`
        );
        const single = markers.map((l) => ({
            head: l,
            rest: [],
            key: sameKey(l),
        }));
        for (const g of collapse(single)) {
            for (const { head } of g.entries) {
                const when =
                    head.time === undefined
                        ? 'no time'
                        : during(head.time, ctx);
                out.push(
                    `  [${lifecycleKind(head)}] ${when}  ${renderLine(head)}`
                );
            }
            if (g.repeat > 1) {
                out.push(`    [x${g.repeat} in a row, last L${g.lastNo}]`);
            }
        }
    }

    out.push('', '## 3. Stretches: the log lines inside each');
    if (stretches.length === 0) out.push('none');
    const shownIn = new Map<string, Map<number, string>>();
    for (const log of present) shownIn.set(log.path, new Map());
    for (const s of stretches) {
        const from = s.attempts[0].start - PAD_MS;
        const to = Math.max(...s.attempts.map((a) => a.end)) + PAD_MS;
        out.push(
            `### S${s.index}: #${s.attempts[0].n}-#${s.attempts.at(-1)!.n}, window ${clock(from, ctx)} to ${clock(to, ctx)}`
        );
        for (const log of present) {
            const lines = windowLines(log, from, to);
            if (lines.length === 0) {
                out.push(`  ${log.path}: no lines in the window`);
                continue;
            }
            const notable = lines.filter(isNotable);
            const shown = shownIn.get(log.path)!;
            for (const l of notable)
                if (!shown.has(l.no)) shown.set(l.no, `S${s.index}`);
            out.push(windowHead(log, lines, '  '));
            out.push(
                ...renderCollapsed(collapse(toEntries(notable)), '    ', tag)
            );
        }
    }

    out.push(
        '',
        ids.length > 0
            ? `## 4. Named tests: ${named.length} attempt${named.length === 1 ? '' : 's'} of ${ids.length} id${ids.length === 1 ? '' : 's'}, window per log`
            : `## 4. Failing tests: ${failing.length} failing attempt${failing.length === 1 ? '' : 's'}, window per log`,
        'Lines already shown under a stretch are named by number; any other line is shown in full.'
    );
    for (const id of unknown) out.push(`### not in this report: ${id}`);
    for (const a of laidOut) {
        const [from, to] = windowOf(a);
        out.push(
            `### ${attemptTag(a)} ${a.status} ${a.id}${attemptNotes(a, multiProject)}`
        );
        out.push(
            `  ran ${clock(a.start, ctx)} to ${clock(a.end, ctx)}; window ${clock(from, ctx)} to ${clock(to, ctx)}`
        );
        for (const log of present) {
            const lines = windowLines(log, from, to);
            if (lines.length === 0) {
                out.push(`  ${log.path}: no lines in the window`);
                continue;
            }
            const notable = lines.filter(isNotable);
            const shown = shownIn.get(log.path)!;
            const above = notable.filter((l) => shown.has(l.no));
            const fresh = notable.filter((l) => !shown.has(l.no));
            const where = [...new Set(above.map((l) => shown.get(l.no)))];
            const refs =
                above.length > 0
                    ? `; shown in ${where.join(', ')}: ${lineRuns(above.map((l) => l.no).sort((x, y) => x - y))}`
                    : '';
            out.push(`${windowHead(log, lines, '  ')}${refs}`);
            if (fresh.length > 0) {
                out.push(
                    ...renderCollapsed(collapse(toEntries(fresh)), '    ', tag)
                );
            }
        }
    }
    return withContents(out);
}

/**
 * Puts a list of the `## ` sections, with the line each starts on, after the
 * title, so a reader can open one section with an offset or `sed -n`.
 */
function withContents(out: string[]): string {
    const sections = out
        .map((text, i) => ({ text, i }))
        .filter(({ text }) => text.startsWith('## '));
    const size = sections.length + 2;
    const contents = [
        '## Contents: the line each section of this output starts on',
        ...sections.map(
            ({ text, i }) =>
                `  L${i + 1 + size} ${text.slice(3).replace(/:.*/, '')}`
        ),
        '',
    ];
    return `${[out[0], ...contents, ...out.slice(1)].join('\n')}\n`;
}

/** Options for `render`. */
export interface RenderOptions {
    /** The report's worker count, when it records one. */
    workers?: number;
    /** Test ids to lay out in section 4 in place of the failing tests, whatever their status. */
    ids?: string[];
}

/**
 * Says what in a log's times may put its lines in the wrong windows: a zone
 * name other than UTC, which is read as UTC, or no timed line inside the run.
 * @param log - one configured log
 * @param attempts - the timeline
 * @returns the warnings, none when the times look right
 */
export function logWarnings(log: LoadedLog, attempts: Attempt[]): string[] {
    if (!log.lines) return [];
    const warnings: string[] = [];
    const zones = [
        ...new Set(log.lines.map((l) => l.zone).filter((z) => z !== undefined)),
    ];
    if (zones.length > 0) {
        warnings.push(
            `times carry the zone ${zones.join(', ')}, read as UTC, so this log's windows may be off by that zone's offset`
        );
    }
    const timed = log.lines.filter((l) => !l.carried && l.time !== undefined);
    if (timed.length === 0) {
        warnings.push(
            'no timestamp recognised, so no line falls in any window'
        );
        return warnings;
    }
    if (attempts.length === 0) return warnings;
    const from = Math.min(...attempts.map((a) => a.start)) - PAD_MS;
    const to = Math.max(...attempts.map((a) => a.end)) + PAD_MS;
    if (!timed.some((l) => l.time! >= from && l.time! <= to)) {
        const times = timed.map((l) => l.time!);
        const show = (ms: number): string =>
            clock(ms, {
                attempts,
                day: new Date(from + PAD_MS).toISOString().slice(0, 10),
            });
        warnings.push(
            `none of its ${timed.length} timed lines fall inside the run (${show(from + PAD_MS)} to ${show(to - PAD_MS)}); they run from ${show(Math.min(...times))} to ${show(Math.max(...times))}. Its times may be in another zone, or the log may be from another run`
        );
    }
    return warnings;
}

/**
 * Reads the configured logs under an artifact dir, each named by its path
 * from the current folder so `sed -n` can read it; a missing file is kept
 * with no lines so the output can report it.
 */
export function loadLogs(
    artifactDir: string,
    configLogs: { path: string; about: string }[]
): LoadedLog[] {
    return configLogs.map(({ path: logPath, about }) => {
        const full = path.join(artifactDir, logPath);
        if (!existsSync(full)) return { path: full, about };
        return {
            path: full,
            about,
            lines: parseLog(readFileSync(full, 'utf8')),
        };
    });
}

function readConfigLogs(file: string): { path: string; about: string }[] {
    const config = obj(JSON.parse(readFileSync(file, 'utf8')));
    return list(config.logs).map((value, i) => {
        const log = obj(value);
        if (!str(log.path)) throw new Error(`logs[${i}] has no path`);
        return { path: str(log.path), about: str(log.about) };
    });
}

function main(argv: string[]): number {
    const [artifactDir, configPath, ...ids] = argv;
    if (!artifactDir || !configPath) {
        process.stderr.write(
            'Usage: node skills/failure-analyser/scripts/log-windows.ts <artifact dir> <config.json> [<test id>...]\n'
        );
        return 2;
    }
    const reportPath = path.join(artifactDir, 'json-report', 'results.json');
    try {
        if (!existsSync(reportPath)) {
            throw new Error(`no ${reportPath}: this run ran no tests`);
        }
        const raw: unknown = JSON.parse(readFileSync(reportPath, 'utf8'));
        const attempts = timeline(raw);
        const stretches = findStretches(attempts);
        const logs = loadLogs(artifactDir, readConfigLogs(configPath));
        const workers = obj(obj(raw).config).workers;
        process.stdout.write(
            render(attempts, stretches, logs, artifactDir, {
                workers: typeof workers === 'number' ? workers : undefined,
                ids,
            })
        );
        return 0;
    } catch (error) {
        process.stderr.write(
            `${error instanceof Error ? error.message : String(error)}\n`
        );
        return 2;
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
