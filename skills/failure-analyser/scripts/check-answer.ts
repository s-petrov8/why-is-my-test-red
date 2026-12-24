/**
 * Checks an analyser answer against the answer.json contract,
 * schema/answer.schema.json. With the failing build's reports it also checks
 * that every failing test is in exactly one group and that `stopped_early`
 * holds the runs that stopped early, and with reasoning.md that the file has
 * one heading and history line per group, fits its line budget and notes a
 * stop. It always checks that each group's builds are in order, and the
 * confidence cap of a group that names one of many commits. On success it
 * prints one line per group: number, test count, verdict, short commit and
 * confidence.
 *
 * Usage: node skills/failure-analyser/scripts/check-answer.ts <answer.json>
 *            [--reports <json-report/results.json> ...] [--reasoning <reasoning.md>]
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compileSchema } from './json-schema.ts';
import { failingTestIds, parseReport } from './failing-tests.ts';
import {
    countTests,
    runNumber,
    STOPPED_NOTE_START,
    stoppedRuns,
    type StoppedRun,
    type TestCount,
} from './tests-run.ts';

/** The answer.json contract, from the plugin root, which is the repo root. */
export const ANSWER_SCHEMA_FILE = 'schema/answer.schema.json';

/** Where the contract is on disk, three levels above this script. */
export const ANSWER_SCHEMA_URL = new URL(
    `../../../${ANSWER_SCHEMA_FILE}`,
    import.meta.url
);

/** The contract version this checker validates, the schema's `schema_version`. */
export const ANSWER_SCHEMA_VERSION = 2;

/** The most lines reasoning.md may give its introduction, besides a `# ` title. */
export const INTRO_LINES = 1;

/** The most item lines reasoning.md may give one group under its heading. */
export const ITEM_LINES_PER_GROUP = 4;

/** The most commits since the last pass the analyser was tested with. */
export const TESTED_COMMITS = 32;

/** The most confidence of a group that names a commit out of more than that. */
export const MANY_COMMITS_CONFIDENCE = 0.85;

const USAGE =
    'Usage: node skills/failure-analyser/scripts/check-answer.ts <answer.json> [--reports <json-report/results.json> ...] [--reasoning <reasoning.md>]\n';

// Compiled at load, so a schema with a keyword the validator doesn't check
// fails every run, whatever the answer.
const validateAnswer = compileSchema(
    JSON.parse(readFileSync(ANSWER_SCHEMA_URL, 'utf8'))
);

/**
 * Lists how a parsed answer breaks the answer schema.
 * @param value - the parsed answer.json
 * @returns one message per broken rule; empty when the answer matches
 */
export function answerErrors(value: unknown): string[] {
    if (
        isRecord(value) &&
        Object.hasOwn(value, 'schema_version') &&
        value.schema_version !== ANSWER_SCHEMA_VERSION
    ) {
        return [
            `schema_version is ${JSON.stringify(value.schema_version)}; this checker validates version ${ANSWER_SCHEMA_VERSION}.`,
        ];
    }
    return validateAnswer(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Throws when a parsed answer breaks the answer schema.
 * @param value - the parsed answer.json
 * @param source - the file name, for the message
 */
export function assertAnswer(value: unknown, source: string): void {
    const errors = answerErrors(value);
    if (errors.length > 0) {
        throw new Error(
            `${source} does not match ${ANSWER_SCHEMA_FILE}:\n- ${errors.join('\n- ')}`
        );
    }
}

/** The fields of a group the checks below read, as far as the answer has them. */
interface GroupView {
    tests: string[];
    verdict?: string;
    commit?: string;
    confidence?: number;
    leaning?: { verdict?: string; commit?: string };
    /** The run ids of the group's builds. */
    lastPassed?: number;
    firstFailing?: number;
    commitsSinceLastPass?: number;
    evidence: string[];
}

/**
 * Reads the groups of a parsed answer loosely, so the checks below can run
 * on an answer that also breaks the schema.
 */
function groupViews(answer: unknown): GroupView[] {
    if (!isRecord(answer) || !Array.isArray(answer.groups)) return [];
    return answer.groups.map((group: unknown): GroupView => {
        if (!isRecord(group)) return { tests: [], evidence: [] };
        const leaning = isRecord(group.leaning)
            ? {
                  verdict: text(group.leaning.verdict),
                  commit: text(group.leaning.commit),
              }
            : undefined;
        return {
            tests: texts(group.tests),
            verdict: text(group.verdict),
            commit: text(group.commit),
            confidence: numeric(group.confidence),
            leaning,
            lastPassed: runId(group.last_passed),
            firstFailing: runId(group.first_failing),
            commitsSinceLastPass: numeric(group.commits_since_last_pass),
            evidence: texts(group.evidence),
        };
    });
}

function runId(build: unknown): number | undefined {
    return isRecord(build) ? numeric(build.run_id) : undefined;
}

function numeric(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
}

function texts(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item) => typeof item === 'string')
        : [];
}

function text(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

/** Names group `index` (from 0) as reasoning.md numbers it and as answer.json indexes it. */
function groupName(index: number): string {
    return `group ${index + 1} (groups[${index}])`;
}

/**
 * Lists the failing tests that are in no group or in more than one, and the
 * group members that are not failing tests.
 * @param answer - the parsed answer.json
 * @param failing - the failing test ids of every run of the failing build
 * @returns one message per missing, duplicated or unknown id
 */
export function coverageErrors(answer: unknown, failing: string[]): string[] {
    const groups = groupViews(answer);
    const failingSet = new Set(failing);
    const errors: string[] = [];
    for (const id of failingSet) {
        const holders = groups.flatMap((group, i) =>
            group.tests.includes(id) ? [i] : []
        );
        if (holders.length === 0) {
            errors.push(`coverage: "${id}" fails but is in no group.`);
        } else if (holders.length > 1) {
            errors.push(
                `coverage: "${id}" is in ${holders.map(groupName).join(' and ')}; keep it in one.`
            );
        }
    }
    groups.forEach((group, i) => {
        for (const id of group.tests) {
            if (!failingSet.has(id)) {
                errors.push(
                    `coverage: ${groupName(i)} holds "${id}", which is not a failing test of the reports.`
                );
            }
        }
    });
    return errors;
}

/**
 * Lists the groups whose first failing build doesn't fit their last passed
 * one: only one of the two is set, or the first failing build isn't after the
 * last pass and at or before the failing build. Run ids grow with time.
 * @param answer - the parsed answer.json
 * @returns one message per broken rule
 */
export function historyErrors(answer: unknown): string[] {
    const failing =
        isRecord(answer) && typeof answer.failing_build === 'number'
            ? answer.failing_build
            : Infinity;
    return groupViews(answer).flatMap(({ lastPassed, firstFailing }, i) => {
        const name = `history: ${groupName(i)}`;
        if (lastPassed === undefined && firstFailing === undefined) return [];
        if (firstFailing === undefined) {
            return [
                `${name} has a last_passed but no first_failing; when no earlier build failed for its cause, it is the failing build.`,
            ];
        }
        if (lastPassed === undefined) {
            return [
                `${name} has a first_failing but no last_passed; with no pass found, both are null.`,
            ];
        }
        if (firstFailing <= lastPassed) {
            return [
                `${name} has first_failing ${firstFailing}, which isn't newer than last_passed ${lastPassed}.`,
            ];
        }
        if (firstFailing > failing) {
            return [
                `${name} has first_failing ${firstFailing}, which is newer than the failing build ${failing}.`,
            ];
        }
        return [];
    });
}

/**
 * Lists the groups whose commit count is missing beside a last pass, or set
 * without one, and the groups that name a commit out of more than
 * TESTED_COMMITS with too high a confidence or no evidence line on the number.
 * @param answer - the parsed answer.json
 * @returns one message per broken rule
 */
export function commitCountErrors(answer: unknown): string[] {
    return groupViews(answer).flatMap((group, i) => {
        const count = group.commitsSinceLastPass;
        const errors: string[] = [];
        if (count === undefined && group.lastPassed !== undefined) {
            errors.push(
                `history: ${groupName(i)} has a last_passed but no commits_since_last_pass.`
            );
        }
        if (count !== undefined && group.lastPassed === undefined) {
            errors.push(
                `history: ${groupName(i)} has commits_since_last_pass but no last_passed; with no pass found, it is null.`
            );
        }
        if (count === undefined || count <= TESTED_COMMITS || !group.commit) {
            return errors;
        }
        if ((group.confidence ?? 0) > MANY_COMMITS_CONFIDENCE) {
            errors.push(
                `commit cap: ${groupName(i)} names a commit out of ${count} since the last pass, more than ${TESTED_COMMITS}, so its confidence is at most ${MANY_COMMITS_CONFIDENCE}; it is ${group.confidence}.`
            );
        }
        const start = `${count} commits since the last pass`;
        if (!group.evidence.some((line) => line.startsWith(start))) {
            errors.push(
                `commit cap: ${groupName(i)} has no evidence line starting "${start}".`
            );
        }
        return errors;
    });
}

/** Reads the well-formed entries of a parsed answer's `stopped_early`. */
function stoppedViews(answer: unknown): StoppedRun[] {
    if (!isRecord(answer) || !Array.isArray(answer.stopped_early)) return [];
    return answer.stopped_early.filter(
        (entry: unknown): entry is StoppedRun =>
            isRecord(entry) &&
            typeof entry.run === 'number' &&
            typeof entry.tests_ran === 'number' &&
            typeof entry.tests_total === 'number'
    );
}

/**
 * Lists where `stopped_early` differs from what the reports show.
 * @param answer - the parsed answer.json
 * @param counts - the test counts of each run that has a report
 * @returns one message per missing, wrong, repeated or unfounded entry
 */
export function stoppedErrors(
    answer: unknown,
    counts: Map<number, TestCount>
): string[] {
    const errors: string[] = [];
    const expected = new Map(stoppedRuns(counts).map((e) => [e.run, e]));
    const seen = new Set<number>();
    stoppedViews(answer).forEach((entry, i) => {
        const name = `stopped early: stopped_early[${i}]`;
        const report = expected.get(entry.run);
        if (seen.has(entry.run)) {
            errors.push(
                `${name} names run ${entry.run} again; keep one entry per run.`
            );
        } else if (!report) {
            errors.push(
                `${name} names run ${entry.run}, which no report shows as stopped early.`
            );
        } else if (
            entry.tests_ran !== report.tests_ran ||
            entry.tests_total !== report.tests_total
        ) {
            errors.push(
                `${name} says run ${entry.run} ran ${entry.tests_ran} of ${entry.tests_total} tests; its report says ${report.tests_ran} of ${report.tests_total}.`
            );
        }
        seen.add(entry.run);
    });
    for (const { run, tests_ran, tests_total } of expected.values()) {
        if (!seen.has(run)) {
            errors.push(
                `stopped early: run ${run} ran ${tests_ran} of ${tests_total} tests, but stopped_early has no entry for it.`
            );
        }
    }
    return errors;
}

const HEADING = /^## /;
const TITLE = /^# /;
const SHORT_SHA = /\b[0-9a-f]{7,40}\b/g;
/** How a group's history line starts, with a last pass and without one. */
const LAST_PASSED = 'Last passed:';
const NO_PASS = 'No pass found:';

interface Section {
    heading: string;
    /** The group's history line, when it is the first line under the heading. */
    history?: string;
    items: number;
}

/**
 * Lists how reasoning.md breaks its layout: an optional `# ` title, a note when
 * the build stopped early and at most one intro line, then one `## ` heading
 * per group, numbered from 1 in the order of `groups`, naming the group's
 * verdict and the short sha of its commit when it has one, each followed by the
 * group's history line and at most ITEM_LINES_PER_GROUP item lines. Blank lines don't
 * count. With no groups, the file holds at most ITEM_LINES_PER_GROUP lines
 * besides the title and the note.
 * @param reasoning - the text of reasoning.md
 * @param answer - the parsed answer.json
 * @returns one message per broken rule
 */
export function reasoningErrors(reasoning: string, answer: unknown): string[] {
    const groups = groupViews(answer);
    const lines = reasoning
        .split(/\r?\n/)
        .map((line, i) => ({ line, number: i + 1 }))
        .filter(({ line }) => line.trim() !== '');
    if (lines.length > 0 && TITLE.test(lines[0].line)) lines.shift();

    const errors: string[] = [];
    const firstHeading = lines.findIndex(({ line }) => HEADING.test(line));
    const note = lines.findIndex(
        ({ line }, i) =>
            line.startsWith(STOPPED_NOTE_START) &&
            (firstHeading === -1 || i < firstHeading)
    );
    const noteText = note === -1 ? '' : lines.splice(note, 1)[0].line;
    errors.push(...noteErrors(noteText, stoppedViews(answer)));

    if (groups.length === 0) {
        if (lines.some(({ line }) => HEADING.test(line))) {
            errors.push(
                'reasoning headings: the answer has no groups, so the file has no "## " heading.'
            );
        }
        if (lines.length > ITEM_LINES_PER_GROUP) {
            errors.push(
                `reasoning budget: with no groups, the file holds at most ${ITEM_LINES_PER_GROUP} lines besides the title and the note on an early stop; it has ${lines.length}.`
            );
        }
        return errors;
    }

    const sections: Section[] = [];
    let introLines = 0;
    for (const { line, number } of lines) {
        if (HEADING.test(line)) {
            sections.push({ heading: line, items: 0 });
        } else if (sections.length > 0) {
            const section = sections[sections.length - 1];
            const isHistory =
                line.startsWith(LAST_PASSED) || line.startsWith(NO_PASS);
            if (isHistory && !section.history && section.items === 0) {
                section.history = line.trim();
            } else {
                section.items += 1;
            }
        } else if (++introLines > INTRO_LINES) {
            errors.push(
                `reasoning layout: line ${number} is one line too many before the first "## " heading, where only a "# " title and ${INTRO_LINES} intro line may come.`
            );
        }
    }

    if (sections.length !== groups.length) {
        const found = sections.map((s) => headingNumber(s.heading) ?? '?');
        errors.push(
            `reasoning headings: ${sections.length} "## " headings for ${groups.length} groups (numbers found: ${found.join(', ') || 'none'}); give each group one, numbered 1 to ${groups.length}.`
        );
    } else {
        sections.forEach((section, i) => {
            errors.push(...headingErrors(section.heading, groups[i], i));
            errors.push(...historyLineErrors(section.history, groups[i], i));
        });
    }

    sections.forEach((section, i) => {
        if (section.items > ITEM_LINES_PER_GROUP) {
            const name =
                sections.length === groups.length
                    ? groupName(i)
                    : `heading ${i + 1}`;
            errors.push(
                `reasoning budget: ${name} has ${section.items} item lines; the budget is ${ITEM_LINES_PER_GROUP} under its heading.`
            );
        }
    });
    return errors;
}

/** Lists what the note about an early stop lacks, or that it isn't needed. */
function noteErrors(note: string, stopped: StoppedRun[]): string[] {
    if (stopped.length === 0) {
        return note
            ? [
                  'reasoning note: the file says the build stopped early, but stopped_early is empty.',
              ]
            : [];
    }
    return stopped
        .map(({ tests_ran, tests_total }) => `${tests_ran} of ${tests_total}`)
        .filter((numbers) => !new RegExp(`\\b${numbers}\\b`).test(note))
        .map(
            (numbers) =>
                `reasoning note: no line before the first "## " heading starts with "${STOPPED_NOTE_START}" and gives "${numbers}".`
        );
}

/** Lists how a group's history line differs from the builds of the group. */
function historyLineErrors(
    line: string | undefined,
    { lastPassed, firstFailing }: GroupView,
    index: number
): string[] {
    const where = `reasoning history: the first line under ${groupName(index)}'s heading`;
    if (lastPassed === undefined) {
        const reason = line?.startsWith(NO_PASS)
            ? line.slice(NO_PASS.length).trim()
            : '';
        return reason
            ? []
            : [`${where} doesn't start with "${NO_PASS}" and the reason.`];
    }
    // historyErrors names a missing first failing build.
    if (firstFailing === undefined) return [];
    const wanted = `${LAST_PASSED} build ${lastPassed}. First failed: build ${firstFailing}.`;
    return line === wanted ? [] : [`${where} isn't "${wanted}"`];
}

function headingNumber(heading: string): number | undefined {
    const match = /^## (\d+)\./.exec(heading);
    return match ? Number(match[1]) : undefined;
}

function headingErrors(
    heading: string,
    group: GroupView,
    index: number
): string[] {
    const errors: string[] = [];
    const name = groupName(index);
    const number = headingNumber(heading);
    if (number !== index + 1) {
        errors.push(
            `reasoning headings: ${name}'s heading "${heading}" starts with ${number === undefined ? 'no "## <number>."' : `number ${number}`}; it is "## ${index + 1}." in the order of groups.`
        );
    }
    const lower = heading.toLowerCase();
    if (group.verdict && !lower.includes(group.verdict)) {
        errors.push(
            `reasoning headings: ${name}'s heading doesn't name its verdict, "${group.verdict}".`
        );
    }
    if (group.commit) {
        const commit = group.commit;
        const named = (lower.match(SHORT_SHA) ?? []).some((sha) =>
            commit.startsWith(sha)
        );
        if (!named) {
            errors.push(
                `reasoning headings: ${name}'s heading doesn't name its commit, "${commit.slice(0, 9)}".`
            );
        }
    }
    return errors;
}

/**
 * Lays out one line per group: its number, test count, verdict, short commit
 * and confidence. An undetermined group shows its leaning and the leaning's
 * commit.
 * @param answer - a parsed answer.json that matches the schema
 * @returns the table, one line per group after a header line
 */
export function groupTable(answer: unknown): string {
    const rows = [['group', 'tests', 'verdict', 'commit', 'confidence']];
    groupViews(answer).forEach((group, i) => {
        const leaning = group.leaning;
        const verdict =
            leaning?.verdict && group.verdict === 'undetermined'
                ? `undetermined, leaning ${leaning.verdict}`
                : (group.verdict ?? '');
        const commit = group.commit ?? leaning?.commit;
        rows.push([
            String(i + 1),
            String(group.tests.length),
            verdict,
            commit ? commit.slice(0, 9) : '-',
            String(group.confidence ?? ''),
        ]);
    });
    const widths = rows[0].map((_, c) =>
        Math.max(...rows.map((row) => row[c].length))
    );
    return rows
        .map((row) =>
            row
                .map((cell, c) =>
                    c === row.length - 1 ? cell : cell.padEnd(widths[c])
                )
                .join('  ')
        )
        .join('\n');
}

interface Args {
    answer: string;
    reports: string[];
    reasoning?: string;
}

function parseArgs(argv: string[]): Args | undefined {
    const args: Args = { answer: '', reports: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--reports') {
            const start = i + 1;
            while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) i++;
            if (i + 1 === start) return undefined;
            args.reports.push(...argv.slice(start, i + 1));
        } else if (arg === '--reasoning') {
            const file = argv[i + 1];
            if (!file || file.startsWith('--') || args.reasoning) {
                return undefined;
            }
            args.reasoning = file;
            i++;
        } else if (!arg.startsWith('--') && !args.answer) {
            args.answer = arg;
        } else {
            return undefined;
        }
    }
    return args.answer ? args : undefined;
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function main(argv: string[]): number {
    const args = parseArgs(argv);
    if (!args) {
        process.stderr.write(USAGE);
        return 2;
    }

    const failing = new Set<string>();
    const counts = new Map<number, TestCount>();
    for (const [i, file] of args.reports.entries()) {
        try {
            const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
            const report = parseReport(raw);
            for (const id of failingTestIds(report)) failing.add(id);
            counts.set(runNumber(file, i), countTests(raw));
            if ((report.errors?.length ?? 0) > 0) {
                process.stderr.write(
                    `warning: ${file} has ${report.errors?.length} error(s) outside any test, such as a spec that failed to load\n`
                );
            }
        } catch (error) {
            process.stderr.write(`${file}: ${message(error)}\n`);
            return 2;
        }
    }
    let reasoning: string | undefined;
    if (args.reasoning) {
        try {
            reasoning = readFileSync(args.reasoning, 'utf8');
        } catch (error) {
            process.stderr.write(`${message(error)}\n`);
            return 2;
        }
    }

    let answer: unknown;
    try {
        answer = JSON.parse(readFileSync(args.answer, 'utf8'));
    } catch (error) {
        process.stderr.write(`${args.answer}: ${message(error)}\n`);
        return 1;
    }

    const schemaErrors = answerErrors(answer);
    const ruleErrors = [
        ...historyErrors(answer),
        ...commitCountErrors(answer),
        ...(args.reports.length > 0
            ? [
                  ...coverageErrors(answer, [...failing]),
                  ...stoppedErrors(answer, counts),
              ]
            : []),
        ...(reasoning === undefined ? [] : reasoningErrors(reasoning, answer)),
    ];
    if (schemaErrors.length > 0) {
        process.stderr.write(
            `${args.answer} does not match ${ANSWER_SCHEMA_FILE}:\n- ${schemaErrors.join('\n- ')}\n`
        );
    }
    if (ruleErrors.length > 0) {
        process.stderr.write(
            `${[args.answer, args.reasoning].filter(Boolean).join(' and ')} break these rules:\n- ${ruleErrors.join('\n- ')}\n`
        );
    }
    if (schemaErrors.length > 0 || ruleErrors.length > 0) return 1;

    const lines = [`${args.answer} matches ${ANSWER_SCHEMA_FILE}.`];
    if (args.reports.length > 0) {
        lines.push(
            `Each of the ${failing.size} failing tests of ${args.reports.length} report(s) is in exactly one group.`
        );
        const stopped = stoppedRuns(counts).length;
        if (stopped > 0) {
            lines.push(`${stopped} of ${counts.size} run(s) stopped early.`);
        }
    }
    if (args.reasoning) {
        lines.push(
            `${args.reasoning} has one heading per group, each with its history line and at most ${ITEM_LINES_PER_GROUP} item lines.`
        );
    }
    process.stdout.write(`${lines.join('\n')}\n${groupTable(answer)}\n`);
    return 0;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
