/**
 * Writes report.json, everything the report on a failed build shows. The words
 * are the analyser's, from report-text.json. The facts are read here: each
 * build's result from the downloaded reports, and the commits' dates and quoted
 * lines from git, so a commit that isn't in the build or a quoted line that
 * isn't in the commit is refused.
 *
 * Usage: node skills/failure-analyser/scripts/report-data.ts <working folder>
 *            --repo <owner/repo>
 *
 * It reads what SKILL.md's steps leave in the working folder: answer.json,
 * report-text.json, run-failing.json, history.tsv, test-root.txt, evidence/
 * and repos/.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { answerErrors, DISAGREE } from './check-answer.ts';
import { ID_SEPARATOR } from './failing-tests.ts';
import {
    buildArtifacts,
    failingProjects,
    historyOutcomes,
    REPORT,
    reportTests,
    type Projects,
} from './history-outcomes.ts';
import { compileSchema } from './json-schema.ts';
import {
    headline,
    mainLine,
    reportErrors,
    shortSha,
    type Build,
    type BuildState,
    type Commit,
    type Quote,
    type QuotedLine,
    type Report,
    type ReportGroup,
    type Step,
} from './report-page.ts';
import { stoppedNote, type StoppedRun } from './tests-run.ts';

/** The longest quoted line the report shows whole. */
const LINE_LENGTH = 240;

/** The most spec files the prompt names. */
const SPECS_IN_PROMPT = 8;

/** The fields of a group in answer.json this script reads. */
export interface AnswerGroup {
    tests: string[];
    verdict: string;
    commit: string | null;
    confidence: number;
    leaning: { verdict: string; commit: string | null } | null;
    last_passed: { run_id: number } | null;
    first_failing: { run_id: number } | null;
    commits_since_last_pass: number | null;
    flake: boolean;
}

export interface Answer {
    failing_build: number;
    stopped_early: StoppedRun[];
    groups: AnswerGroup[];
}

/** A line the analyser quotes, with its number when it says which one. */
export interface TextLine {
    change: 'added' | 'removed';
    text: string;
    line?: number;
}

/** One step of a group's story, with the commit it is about. */
export interface TextStep {
    commit: string | null;
    text: string;
}

/** One group of report-text.json, the analyser's words. */
export interface TextGroup {
    area: string;
    cause: string;
    quote: { file: string; lines: TextLine[]; note: string } | null;
    expected: string;
    received: string;
    no_pass: string | null;
    missing: string | null;
    story: TextStep[] | null;
    fix: string | null;
    if_intended: string | null;
    if_not: string | null;
}

export interface ReportText {
    note: string | null;
    groups: TextGroup[];
}

const textSchema = compileSchema(
    JSON.parse(
        readFileSync(
            new URL('../../../schema/report-text.schema.json', import.meta.url),
            'utf8'
        )
    )
);

/** The commit a group names, or its leaning does, with the verdict it backs. */
function namedCommit({
    commit,
    verdict,
    leaning,
}: AnswerGroup): { sha: string; verdict: string } | undefined {
    if (commit !== null) return { sha: commit, verdict };
    if (!leaning || leaning.commit === null) return undefined;
    return { sha: leaning.commit, verdict: leaning.verdict };
}

/**
 * Lists where the texts don't fit the answer: a group too many or too few, or
 * a field that is set or null when the answer says otherwise.
 * @param text - report-text.json, which matches its schema
 * @param answer - answer.json, which matches its own
 * @returns one message per broken rule
 */
export function textErrors(text: ReportText, answer: Answer): string[] {
    const count = answer.groups.length;
    if (text.groups.length !== count) {
        return [
            `groups has ${text.groups.length} entries for the ${count} groups of answer.json; give each group one, in the same order.`,
        ];
    }
    const errors: string[] = [];
    const only = (
        field: string,
        value: string | TextStep[] | null,
        wanted: boolean,
        reason: string
    ): void => {
        if (wanted && value === null) {
            errors.push(`${field} is null; write it, because ${reason}.`);
        } else if (!wanted && value !== null) {
            errors.push(`${field} is set; it is only for when ${reason}.`);
        }
    };
    only('note', text.note, count === 0, 'the build has no groups');
    text.groups.forEach((group, i) => {
        const answered = answer.groups[i];
        const { verdict } = answered;
        const at = `groups[${i}]`;
        only(
            `${at}.no_pass`,
            group.no_pass,
            answered.last_passed === null,
            'last_passed is null'
        );
        only(
            `${at}.missing`,
            group.missing,
            verdict === 'undetermined',
            'the verdict is undetermined'
        );
        // An undetermined group can have a fix: what to change can be known
        // when which change caused the failure isn't.
        if (verdict !== 'undetermined') {
            only(
                `${at}.fix`,
                group.fix,
                verdict === 'code change' || verdict === 'test script problem',
                'the verdict is a code change or a test script problem'
            );
        }
        for (const name of ['story', 'if_intended', 'if_not'] as const) {
            only(
                `${at}.${name}`,
                group[name],
                verdict === DISAGREE,
                `the verdict is ${DISAGREE}`
            );
        }
        if (/\btests?\b/i.test(group.area)) {
            errors.push(
                `${at}.area is "${group.area}"; leave out the word test, which the report adds.`
            );
        }
        if (group.quote && !namedCommit(answered)) {
            errors.push(
                `${at}.quote is set; it is only for a group that names a commit.`
            );
        }
    });
    return errors;
}

/**
 * Reads the added and removed lines of a diff made without context lines.
 * @param diff - the output of `git show --unified=0`
 * @returns each line with its number after the commit, or before it for a removed one
 */
export function changedLines(diff: string): QuotedLine[] {
    const lines: QuotedLine[] = [];
    let before = 0;
    let after = 0;
    let inHunk = false;
    for (const line of diff.split('\n')) {
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (hunk) {
            before = Number(hunk[1]);
            after = Number(hunk[2]);
            inHunk = true;
        } else if (line.startsWith('diff --git ')) {
            // The +++ and --- lines that follow name the files.
            inHunk = false;
        } else if (inHunk && line.startsWith('+')) {
            lines.push({ change: 'added', line: after, text: line.slice(1) });
            after++;
        } else if (inHunk && line.startsWith('-')) {
            const text = line.slice(1);
            lines.push({ change: 'removed', line: before, text });
            before++;
        }
    }
    return lines;
}

function squeeze(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

/**
 * Finds the lines the analyser quotes among a file's changed lines, whatever
 * their spacing, and gives them as git has them, without their common indent.
 * @param wanted - the lines of report-text.json
 * @param changed - the lines the commit changed in the quoted file
 * @returns the lines in file order, and one message per line that isn't there
 */
export function findLines(
    wanted: TextLine[],
    changed: QuotedLine[]
): { lines: QuotedLine[]; errors: string[] } {
    const errors: string[] = [];
    const found = new Set<QuotedLine>();
    for (const { change, text, line } of wanted) {
        const quoted = `"${squeeze(text)}"`;
        const same = changed.filter((l) => squeeze(l.text) === squeeze(text));
        const fits = same.filter(
            (l) =>
                l.change === change && (line === undefined || l.line === line)
        );
        if (fits.length === 1) {
            found.add(fits[0]);
        } else if (fits.length > 1) {
            errors.push(
                `${quoted} is ${change} on lines ${fits.map((l) => l.line).join(', ')}; give the "line" you mean.`
            );
        } else if (same.length > 0) {
            errors.push(
                `${quoted} isn't ${change}${line === undefined ? '' : ` on line ${line}`}; the commit has it as ${same.map((l) => `${l.change} on line ${l.line}`).join(', ')}.`
            );
        } else {
            errors.push(
                `${quoted} isn't a line the commit changes in that file; copy one whole line from its diff.`
            );
        }
    }
    const lines = changed.filter((line) => found.has(line));
    const texts = lines.map(({ text }) =>
        text.replaceAll('\t', '    ').trimEnd()
    );
    const indent = Math.min(...texts.map((text) => text.search(/\S/)));
    return {
        lines: lines.map((line, i) => {
            const text = texts[i].slice(indent);
            const cut = text.length > LINE_LENGTH;
            return {
                ...line,
                text: cut ? `${text.slice(0, LINE_LENGTH)}…` : text,
            };
        }),
        errors,
    };
}

/** One earlier build, as history.tsv lists it. */
export interface HistoryRun {
    run_id: number;
    created_at: string;
    sha: string;
    number: number | null;
}

/**
 * Reads history.tsv, one run per line: run id, creation time, conclusion, head
 * commit and run number.
 * @returns the runs, oldest first
 */
export function readHistory(text: string): HistoryRun[] {
    return text
        .split('\n')
        .map((line) => line.split('\t'))
        .filter((fields) => /^\d+$/.test(fields[0]) && fields.length >= 4)
        .map(([id, created_at, , sha, number = '']) => ({
            run_id: Number(id),
            created_at,
            sha,
            number: /^\d+$/.test(number) ? Number(number) : null,
        }))
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/**
 * Sums up how a group's tests did in one build.
 * @param outcomes - what history-outcomes.ts says of each test
 */
export function stateOf(outcomes: string[]): 'passed' | 'failed' | 'no result' {
    if (outcomes.some((outcome) => outcome.startsWith('failed'))) {
        return 'failed';
    }
    const passed = outcomes.some((o) => o === 'passed' || o === 'flaky');
    return passed ? 'passed' : 'no result';
}

/**
 * Writes the prompt the report's button copies. It holds the analyser's own
 * words and the names of commits, files and repos, and no other text from the
 * build, because an agent that can change code will read it. When app and test
 * disagree, the person picks a prompt by what was intended, so it says that.
 * @param group - the group, with its commit and quote
 * @param repo - the repo whose build failed
 * @param fix - the analyser's advice
 * @param specs - the repo paths of the group's spec files
 * @param intended - whether the change was, for a group with both ways out
 */
export function promptText(
    group: ReportGroup,
    repo: string,
    fix: string,
    specs: string[],
    intended?: boolean
): string {
    const { commit, quote, tests } = group;
    const app = commit?.repo;
    const start = [
        `${headline(group)} in the CI of ${repo}.`,
        ...(app && app !== repo ? [`The app's code is in ${app}.`] : []),
        intended === undefined
            ? group.verdict === 'undetermined'
                ? "It isn't certain which change caused this, so check the cause first."
                : 'Please fix the cause.'
            : intended
              ? 'The change to the app was intended, so please update the tests and leave the app as it is.'
              : "The change to the app wasn't intended, so please change the app.",
    ];
    const cause = [group.cause];
    if (commit && group.verdict !== 'undetermined') {
        const { line, change } = quote ? mainLine(quote) : {};
        const place = quote
            ? `: see line ${line} of ${quote.file}, which it ${change}`
            : '';
        const broke = `broke ${tests.length === 1 ? 'it' : 'them'}`;
        const did = intended === undefined ? broke : 'changed the app';
        cause.unshift(`Commit ${shortSha(commit.sha)} ${did}${place}.`);
    }
    const files = specs.slice(0, SPECS_IN_PROMPT);
    if (specs.length > files.length) {
        files.push(`${specs.length - files.length} more spec files`);
    }
    const last = files.pop();
    const all = files.length > 0 ? `${files.join(', ')} and ${last}` : last;
    return [
        start.join(' '),
        cause.join(' '),
        `What to do: ${fix}`,
        `Check this against the code before you change anything. Then run ${all} to verify the fix.`,
    ].join('\n\n');
}

function listed(names: string[]): string {
    return names.length < 2
        ? names.join()
        : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * Says in which browsers, or other Playwright projects, a group's tests fail.
 * @param tests - the projects of each of the group's tests
 * @returns one sentence
 */
export function browsersNote(tests: Projects[]): string {
    const fails = [...new Set(tests.flatMap((test) => test.fails))];
    const passes = [...new Set(tests.flatMap((test) => test.passes))].filter(
        (name) => !fails.includes(name)
    );
    const rest = passes.length > 0 ? `, passes in ${listed(passes)}` : '';
    return `Fails in ${listed(fails)}${rest}.`;
}

function git(clone: string, args: string[]): string {
    const run = spawnSync(
        'git',
        ['--literal-pathspecs', '-C', clone, ...args],
        // A clone without file contents fetches them when they are needed.
        { encoding: 'utf8', maxBuffer: 2 ** 28, timeout: 180_000 }
    );
    if (run.status !== 0) {
        const reason = run.error?.message ?? run.stderr;
        throw new Error(`git ${args[0]} in ${clone}: ${reason.trim()}`);
    }
    return run.stdout;
}

function isAncestor(clone: string, older: string, newer: string): boolean {
    const args = ['-C', clone, 'merge-base', '--is-ancestor', older, newer];
    return spawnSync('git', args).status === 0;
}

/** Prints a commit's changes the same way whatever the machine's git config. */
const SHOW = [
    'show',
    '--format=',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--diff-merges=first-parent',
];

/** Names a clone's repo on GitHub, or null when it comes from elsewhere. */
function githubRepo(clone: string): string | null {
    const url = git(clone, ['config', '--get', 'remote.origin.url']).trim();
    const match =
        /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url);
    return match ? match[1] : null;
}

function readJson(file: string): unknown {
    return JSON.parse(readFileSync(file, 'utf8'));
}

function field(value: unknown, key: string): unknown {
    return typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)[key]
        : undefined;
}

/** Reads the app commit an artifact's build record pins, when it has one. */
function appCommit(artifact: string): string | undefined {
    const records: [string, string][] = [
        ['why-is-my-test-red-build.json', 'app_sha'],
        ['app-logs/build-info.json', 'ohrm_sha'],
    ];
    for (const [name, key] of records) {
        const file = path.join(artifact, name);
        if (!existsSync(file)) continue;
        const sha = field(readJson(file), key);
        return typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha)
            ? sha
            : undefined;
    }
    return undefined;
}

/** Reads the reports of a build's artifacts; one without a report is left out. */
function readReports(artifacts: string[]): unknown[] {
    return artifacts
        .map((artifact) => path.join(artifact, REPORT))
        .filter((file) => existsSync(file))
        .map(readJson);
}

/** The commits a build ran, as far as they are known. */
interface Code {
    tests: string;
    app?: string;
}

/** A working folder's builds and clones. */
class Folder {
    readonly failing: Build;
    /** The failing build's reports, one per run that has one. */
    readonly reports: unknown[];
    private readonly root: string;
    private readonly tests: string;
    private readonly app: string;
    private readonly history: HistoryRun[];
    private readonly code: Code;

    constructor(root: string, failingBuild: number) {
        this.root = root;
        this.tests = path.join(root, 'repos', 'tests');
        // With the app and its tests in one repo, there is only that clone.
        const app = path.join(root, 'repos', 'app');
        this.app = existsSync(app) ? app : this.tests;
        this.history = readHistory(this.text('history.tsv')).filter(
            ({ run_id }) => run_id !== failingBuild
        );

        const run = readJson(path.join(root, 'run-failing.json'));
        const number = field(run, 'number');
        const created = field(run, 'createdAt');
        this.failing = {
            run_id: failingBuild,
            number: typeof number === 'number' ? number : null,
            created_at: typeof created === 'string' ? created : null,
            state: 'failed',
        };
        const evidence = path.join(root, 'evidence', 'failing');
        const artifacts = existsSync(evidence)
            ? readdirSync(evidence).map((name) => path.join(evidence, name))
            : [];
        this.reports = readReports(artifacts);
        this.code = {
            tests: String(field(run, 'headSha')),
            app: artifacts.map(appCommit).find((sha) => sha !== undefined),
        };
    }

    /** Reads a file of the working folder; one that isn't there is empty. */
    private text(name: string): string {
        const file = path.join(this.root, name);
        return existsSync(file) ? readFileSync(file, 'utf8') : '';
    }

    /** Lists an earlier build's downloaded artifacts, one per run. */
    private artifacts(run: number): string[] {
        return buildArtifacts(
            path.join(this.root, 'evidence', 'history', String(run))
        );
    }

    private codeOf(run: number): Code | undefined {
        if (run === this.failing.run_id) return this.code;
        const known = this.history.find(({ run_id }) => run_id === run);
        return (
            known && {
                tests: known.sha,
                app: this.artifacts(run)
                    .map(appCommit)
                    .find((sha) => sha !== undefined),
            }
        );
    }

    /** Tells whether a build ran older code on the failing build's own line. */
    private isOnLine(run: number): boolean {
        const code = this.codeOf(run);
        if (!code?.app) return false;
        return (
            isAncestor(this.tests, code.tests, this.code.tests) &&
            (this.code.app === undefined ||
                isAncestor(this.app, code.app, this.code.app))
        );
    }

    /**
     * Lists the builds of a group's timeline, oldest first: its last passed
     * build, each later build on the failing build's line that was downloaded,
     * and the failing build.
     */
    builds(group: AnswerGroup): Build[] {
        const passed = group.last_passed?.run_id;
        if (passed === undefined) return [this.failing];
        const at = (run?: number): number =>
            this.history.findIndex(({ run_id }) => run_id === run);
        const first = group.first_failing?.run_id;
        const start = at(passed);
        const later = start === -1 ? [] : this.history.slice(start + 1);
        const { number = null, created_at = null } = this.history[start] ?? {};
        return [
            { run_id: passed, number, created_at, state: 'passed' },
            ...later.flatMap(({ run_id, number, created_at }): Build[] => {
                const state =
                    run_id === first ? 'failed' : this.state(run_id, group);
                if (state === undefined) return [];
                // What failed before the first failing build had another cause.
                const early = at(first) === -1 || at(run_id) < at(first);
                const other = state === 'failed' && early;
                return [
                    {
                        run_id,
                        number,
                        created_at,
                        state: other ? 'other cause' : state,
                    },
                ];
            }),
            this.failing,
        ];
    }

    private state(run: number, group: AnswerGroup): BuildState | undefined {
        const reports = readReports(this.artifacts(run));
        if (reports.length === 0 || !this.isOnLine(run)) return undefined;
        const outcomes = historyOutcomes(this.reports, reports);
        return stateOf(
            outcomes
                .filter(([id]) => group.tests.includes(id))
                .map(([, outcome]) => outcome)
        );
    }

    /**
     * Reads the commit a group names and finds its quoted lines in it.
     * @param group - the group of answer.json
     * @param wanted - the quote of report-text.json
     * @param builds - the group's timeline
     * @returns what git has, and one message per part of the quote it hasn't
     */
    commit(
        group: AnswerGroup,
        wanted: TextGroup['quote'],
        builds: Build[]
    ): { commit: Commit | null; quote: Quote | null; errors: string[] } {
        const named = namedCommit(group);
        if (!named) return { commit: null, quote: null, errors: [] };
        const { sha } = named;
        const side = named.verdict === 'test script problem' ? 'tests' : 'app';
        const clone = this[side];
        const has = builds.find(({ run_id }) => {
            const built = this.codeOf(run_id)?.[side];
            return built !== undefined && isAncestor(clone, sha, built);
        });
        const commit: Commit = {
            sha,
            repo: githubRepo(clone),
            date: git(clone, ['show', '-s', '--format=%cI', sha]).trim(),
            first_build: has?.run_id ?? null,
            out_of: group.commits_since_last_pass,
        };
        if (wanted === null) {
            // A commit of only binary files or renames has no line to quote.
            const counts = git(clone, [...SHOW, '--numstat', sha]);
            const quotable = /^(?:[1-9]\d*\t|0\t[1-9])/m.test(counts);
            return {
                commit,
                quote: null,
                errors:
                    quotable && group.commit !== null
                        ? [
                              `quote is null; quote the line of commit ${shortSha(sha)} that broke the tests.`,
                          ]
                        : [],
            };
        }
        const { file, note } = wanted;
        const diff = git(clone, [...SHOW, '--unified=0', sha, '--', file]);
        const changed = changedLines(diff);
        if (changed.length === 0) {
            const names = git(clone, [...SHOW, '--name-only', sha]);
            const files = names.split('\n').filter(Boolean);
            const more = files.length - 12;
            return {
                commit,
                quote: null,
                errors: [
                    `quote.file is "${file}", where commit ${shortSha(sha)} changes no line; it changes ${files.slice(0, 12).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`,
                ],
            };
        }
        const { lines, errors } = findLines(wanted.lines, changed);
        return {
            commit,
            quote: errors.length === 0 ? { file, lines, note } : null,
            errors: errors.map((error) => `quote.lines: ${error}`),
        };
    }

    /**
     * Reads the commits of a group's story.
     * @param wanted - the story of report-text.json
     * @param named - the commit the group names, which the story tells of
     * @returns the steps with each commit's date, and one message per commit
     *     that is missing, not in the failing build or out of order
     */
    story(
        wanted: TextStep[],
        named: string | null
    ): { steps: Step[]; errors: string[] } {
        const errors: string[] = [];
        const seen: { clone: string; sha: string }[] = [];
        const sides = [
            { clone: this.app, built: this.code.app ?? 'HEAD' },
            { clone: this.tests, built: this.code.tests },
        ];
        const steps = wanted.map(({ commit: sha, text }, i): Step => {
            if (sha === null) return { text, commit: null };
            const clone = sides.find(({ clone, built }) =>
                isAncestor(clone, sha, built)
            )?.clone;
            if (clone === undefined) {
                errors.push(
                    `story[${i}].commit ${shortSha(sha)} isn't in the code the failing build ran.`
                );
                return { text, commit: null };
            }
            const later = seen.find(
                (other) =>
                    other.clone === clone &&
                    other.sha !== sha &&
                    isAncestor(clone, sha, other.sha)
            );
            if (later) {
                errors.push(
                    `story[${i}].commit ${shortSha(sha)} came before ${shortSha(later.sha)}, which an earlier step names; tell the steps in order.`
                );
            }
            seen.push({ clone, sha });
            const date = git(clone, ['show', '-s', '--format=%cI', sha]).trim();
            return { text, commit: { sha, repo: githubRepo(clone), date } };
        });
        if (named !== null && !wanted.some(({ commit }) => commit === named)) {
            errors.push(
                `story has no step for commit ${shortSha(named)}, which the group names.`
            );
        }
        return { steps, errors };
    }

    /** Says where a group's tests fail; null when the build has one project. */
    browsers(group: AnswerGroup): string | null {
        const names = this.reports.flatMap((report) =>
            reportTests(report).entries.map(({ test }) => test.projectName)
        );
        if (new Set(names).size < 2) return null;
        const projects = failingProjects(this.reports);
        const tests = group.tests.flatMap((id) => projects.get(id) ?? []);
        return tests.length > 0 ? browsersNote(tests) : null;
    }

    /** Lists the repo paths of a group's spec files. */
    specs(group: AnswerGroup): string[] {
        const testRoot = this.text('test-root.txt').trim();
        const files = group.tests.map(
            (id) => `${testRoot}${id.split(ID_SEPARATOR)[0]}`
        );
        return [...new Set(files)];
    }
}

/**
 * Puts the report together from a working folder.
 * @param root - the working folder
 * @param repo - the repo whose build failed, as owner/repo
 * @param answer - the checked answer.json
 * @param text - the checked report-text.json
 * @returns the report, and one message per quote that git doesn't bear out
 */
export function buildReport(
    root: string,
    repo: string,
    answer: Answer,
    text: ReportText
): { report: Report; errors: string[] } {
    const folder = new Folder(root, answer.failing_build);
    const errors: string[] = [];
    const groups = answer.groups.map((answered, i): ReportGroup => {
        const {
            quote: wanted,
            fix,
            story: told,
            if_intended,
            if_not,
            ...words
        } = text.groups[i];
        const builds = folder.builds(answered);
        const found = folder.commit(answered, wanted, builds);
        errors.push(...found.errors.map((error) => `groups[${i}].${error}`));
        const story = told && folder.story(told, answered.commit);
        errors.push(
            ...(story?.errors ?? []).map((error) => `groups[${i}].${error}`)
        );
        const group: ReportGroup = {
            ...words,
            tests: answered.tests,
            browsers: folder.browsers(answered),
            verdict: answered.verdict,
            confidence: answered.confidence,
            flake: answered.flake,
            leaning: answered.leaning?.verdict ?? null,
            commit: found.commit,
            quote: found.quote,
            builds,
            first_failing: answered.first_failing?.run_id ?? null,
            story: story?.steps ?? null,
            ways_out: null,
            prompt: null,
        };
        const specs = folder.specs(answered);
        if (fix !== null) {
            group.prompt = promptText(group, repo, fix, specs);
        }
        if (if_intended !== null && if_not !== null) {
            const way = (
                text: string,
                intended: boolean
            ): { text: string; prompt: string } => ({
                text,
                prompt: promptText(group, repo, text, specs, intended),
            });
            group.ways_out = {
                intended: way(if_intended, true),
                not_intended: way(if_not, false),
            };
        }
        return group;
    });
    const stopped = answer.stopped_early;
    return {
        report: {
            repo,
            failing_build: folder.failing,
            stopped_early:
                stopped.length === 0
                    ? null
                    : stoppedNote(stopped, folder.reports.length),
            note: text.note,
            groups,
        },
        errors,
    };
}

function parseArgs(argv: string[]): { root: string; repo: string } | undefined {
    const [root, flag, repo = '', ...rest] = argv;
    if (!root || flag !== '--repo' || rest.length > 0) return undefined;
    return /^[\w.-]+\/[\w.-]+$/.test(repo) ? { root, repo } : undefined;
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function refuse(file: string, errors: string[]): number {
    process.stderr.write(`${file}:\n- ${errors.join('\n- ')}\n`);
    return 1;
}

function main(argv: string[]): number {
    const args = parseArgs(argv);
    if (!args) {
        process.stderr.write(
            'Usage: node skills/failure-analyser/scripts/report-data.ts <working folder> --repo <owner/repo>\n'
        );
        return 2;
    }
    const { root, repo } = args;
    let answer: unknown;
    try {
        answer = readJson(path.join(root, 'answer.json'));
    } catch (error) {
        return refuse('answer.json', [message(error)]);
    }
    if (answerErrors(answer).length > 0) {
        return refuse('answer.json', [
            'breaks its rules; run check-answer.ts.',
        ]);
    }
    let text: unknown;
    try {
        text = readJson(path.join(root, 'report-text.json'));
    } catch (error) {
        return refuse('report-text.json', [message(error)]);
    }
    const shape = textSchema(text);
    const broken =
        shape.length > 0
            ? shape
            : textErrors(text as ReportText, answer as Answer);
    if (broken.length > 0) return refuse('report-text.json', broken);

    try {
        const { report, errors } = buildReport(
            root,
            repo,
            answer as Answer,
            text as ReportText
        );
        if (errors.length > 0) return refuse('report-text.json', errors);
        const wrong = reportErrors(report);
        if (wrong.length > 0) return refuse('report.json', wrong);
        writeFileSync(
            path.join(root, 'report.json'),
            `${JSON.stringify(report, null, 4)}\n`
        );
        const lines = report.groups.map((group) => {
            const builds = `${group.builds.length} build${group.builds.length === 1 ? '' : 's'}`;
            const quote = group.quote
                ? `${group.quote.file}:${group.quote.lines.map(({ line }) => line).join(',')}`
                : 'no line quoted';
            return `${headline(group)} (${builds}, ${quote})\n`;
        });
        process.stdout.write(`Wrote report.json.\n${lines.join('')}`);
        return 0;
    } catch (error) {
        process.stderr.write(`${message(error)}\n`);
        return 2;
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
