/**
 * Turns report.json into what a person reads: a web page that stands on its
 * own, and a short version for the CI run page. It uses no AI, so every report
 * looks the same. It escapes every text and builds every link itself, so
 * nothing in report.json can add markup or lead to another site.
 *
 * Usage: node skills/failure-analyser/scripts/report-page.ts <report.json>
 *            [--html <file>] [--summary <file> [--report-url <url>]]
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compileSchema } from './json-schema.ts';

export type BuildState = 'passed' | 'failed' | 'other cause' | 'no result';

export interface Build {
    run_id: number;
    number: number | null;
    created_at: string | null;
    state: BuildState;
}

export interface QuotedLine {
    change: 'added' | 'removed';
    line: number;
    text: string;
}

export interface Quote {
    file: string;
    lines: QuotedLine[];
    note: string;
}

export interface Commit {
    sha: string;
    repo: string | null;
    date: string;
    first_build: number | null;
    out_of: number | null;
}

/** One step of a group's story, with the commit it is about. */
export interface Step {
    text: string;
    commit: Pick<Commit, 'sha' | 'repo' | 'date'> | null;
}

/** One way to fix a failure, with the prompt its button copies. */
export interface WayOut {
    text: string;
    prompt: string;
}

export interface ReportGroup {
    area: string;
    tests: string[];
    /** Where the tests fail and pass, for a build that ran them in several. */
    browsers?: string | null;
    verdict: string;
    confidence: number;
    flake: boolean;
    leaning: string | null;
    cause: string;
    commit: Commit | null;
    quote: Quote | null;
    expected: string;
    received: string;
    builds: Build[];
    first_failing: number | null;
    no_pass: string | null;
    missing: string | null;
    /** What changed, in order, when app and test disagree. */
    story?: Step[] | null;
    /** Both fixes, when app and test disagree. */
    ways_out?: { intended: WayOut; not_intended: WayOut } | null;
    prompt: string | null;
}

/** Everything the report shows, as schema/report.schema.json describes it. */
export interface Report {
    repo: string;
    failing_build: Build;
    stopped_early: string | null;
    note: string | null;
    groups: ReportGroup[];
}

const GITHUB = 'https://github.com';

/** The most builds a timeline names each of. */
const NAMED_BUILDS = 4;

/** The fewest causes a report needs to start with an overview. */
const OVERVIEW_FROM = 3;

/** The most builds the overview names each of. */
const NAMED_COLUMNS = 8;

const reportSchema = compileSchema(
    JSON.parse(
        readFileSync(
            new URL('../../../schema/report.schema.json', import.meta.url),
            'utf8'
        )
    )
);

/** Lists how a parsed report.json breaks its schema; empty when it doesn't. */
export function reportErrors(value: unknown): string[] {
    return reportSchema(value);
}

/** Names a commit by its first eight characters. */
export function shortSha(sha: string): string {
    return sha.slice(0, 8);
}

/** Names a build by its number, or by its run id when that isn't known. */
export function buildName({ number, run_id }: Build): string {
    return number === null ? `run ${run_id}` : `build ${number}`;
}

function runUrl(repo: string, build: Build): string {
    return `${GITHUB}/${repo}/actions/runs/${build.run_id}`;
}

function commitUrl({ repo, sha }: Pick<Commit, 'sha' | 'repo'>): string | null {
    return repo === null ? null : `${GITHUB}/${repo}/commit/${sha}`;
}

/**
 * Links to a line on the commit's page, by the anchor GitHub gives it: the
 * hash of the file's path, then the line's number on the new or the old side.
 */
export function lineUrl(
    commit: Commit,
    file: string,
    { change, line }: Pick<QuotedLine, 'change' | 'line'>
): string | null {
    const url = commitUrl(commit);
    if (url === null) return null;
    const anchor = createHash('sha256').update(file).digest('hex');
    return `${url}#diff-${anchor}${change === 'added' ? 'R' : 'L'}${line}`;
}

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/**
 * Writes a date and time in UTC, such as `12 Nov, 08:47 UTC`.
 * @param date - the date as report.json holds it
 * @param thisYear - the year to leave out
 */
export function when(date: string, thisYear?: number): string {
    const d = new Date(date);
    const two = (n: number): string => String(n).padStart(2, '0');
    const year =
        d.getUTCFullYear() === thisYear ? '' : ` ${d.getUTCFullYear()}`;
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}

/** The failing build's year, which dates on the report leave out. */
function yearOf({ failing_build: { created_at } }: Report): number | undefined {
    return created_at === null
        ? undefined
        : new Date(created_at).getUTCFullYear();
}

export function capital(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Finds a build on a group's timeline, or gives the failing one. */
function buildOf({ builds }: ReportGroup, run: number | null): Build {
    return (
        builds.find(({ run_id }) => run_id === run) ?? builds[builds.length - 1]
    );
}

/** Gives the first build that failed for the group's cause. */
function firstFailing(group: ReportGroup): Build {
    return buildOf(group, group.first_failing);
}

/** Gives the first build that has the commit. */
function firstWith(commit: Commit, group: ReportGroup): Build {
    return buildOf(group, commit.first_build ?? group.first_failing);
}

/** Gives the commit that broke the tests, unless the analyser isn't sure. */
function brokenBy({ commit, verdict }: ReportGroup): Commit | null {
    return verdict === 'undetermined' ? null : commit;
}

/** Names a group by its area; a first word such as iPhone keeps its letters. */
function nameOf({ area }: ReportGroup): string {
    return /^\S*\p{Lu}/u.test(area) ? area : capital(area);
}

function testCount({ tests }: ReportGroup): string {
    return `${tests.length} test${tests.length === 1 ? '' : 's'}`;
}

/**
 * Says what fails and since when, such as `Cart: 2 tests fail since build 12`.
 * What a commit broke stays broken, so it is `since` also in its first build;
 * an event of one build, such as an outage, is `in` that build.
 */
export function headline(group: ReportGroup): string {
    const { tests, builds } = group;
    const failing = builds[builds.length - 1];
    const first = builds.find(({ run_id }) => run_id === group.first_failing);
    const since =
        first && (brokenBy(group) || first !== failing)
            ? `since ${buildName(first)}`
            : `in ${buildName(failing)}`;
    const fail = tests.length === 1 ? 'fails' : 'fail';
    return `${nameOf(group)}: ${testCount(group)} ${fail} ${since}`;
}

/** The verdict in a few words, and how sure the analyser is of it. */
export function verdictWords(group: ReportGroup): {
    tag: string;
    sure: string;
} {
    const percent = `${Math.round(group.confidence * 100)}%`;
    if (group.verdict !== 'undetermined') {
        return { tag: capital(group.verdict), sure: `${percent} sure` };
    }
    return {
        tag: 'Not sure',
        sure:
            group.leaning === null
                ? 'no best guess'
                : `best guess: ${group.leaning}, ${percent}`,
    };
}

/** One stop on a timeline: a build, the commit, or that no pass was found. */
export interface Stop {
    kind: BuildState | 'commit' | 'no pass';
    label: string;
    lines: string[];
    url: string | null;
    /** Whether it is one of a row of builds that shows only its dot. */
    quiet: boolean;
}

const STATE_WORDS: Record<BuildState, string> = {
    passed: 'passed',
    failed: 'failed',
    'other cause': 'failed for another reason',
    'no result': 'no result',
};

/**
 * Lays out a group's timeline: the last passed build, or that there is none,
 * each build after it, and the commit just before the first build that has it.
 * A long row names only the builds where something changes, and the last one.
 */
export function timeline(group: ReportGroup, report: Report): Stop[] {
    const { builds, commit, no_pass } = group;
    const last = builds.length - 1;
    const first = builds.indexOf(firstFailing(group));
    const stops = builds.map(
        (build, i): Stop => ({
            kind: build.state,
            label: capital(buildName(build)),
            lines: [STATE_WORDS[build.state]],
            url: runUrl(report.repo, build),
            quiet:
                builds.length > NAMED_BUILDS && ![0, first, last].includes(i),
        })
    );
    if (commit) {
        stops.splice(builds.indexOf(firstWith(commit, group)), 0, {
            kind: 'commit',
            label: `${group.verdict === 'undetermined' ? 'Maybe' : 'Commit'} ${shortSha(commit.sha)}`,
            lines: [when(commit.date, yearOf(report)), ...outOf(commit.out_of)],
            url: commitUrl(commit),
            quiet: false,
        });
    }
    if (no_pass !== null) {
        stops.unshift({
            kind: 'no pass',
            label: 'No pass found',
            lines: [no_pass],
            url: null,
            quiet: false,
        });
    }
    return stops;
}

function outOf(count: number | null): string[] {
    if (count === null || count === 0) return [];
    return [
        count === 1 ? 'the only new commit' : `one of ${count} new commits`,
    ];
}

/** The colour of the line between two builds: whether the tests still passed. */
type Side = 'ok' | 'bad' | 'none';

/** One build in a cause's row of the overview. */
export interface Cell {
    /** How the tests did; null for a build that isn't on their timeline. */
    state: BuildState | null;
    /** The line on each side of the build; null outside the timeline. */
    into: Side | null;
    out: Side | null;
    /** Whether the commit that broke the tests came just before this build. */
    commit: boolean;
}

/** A row for each cause and a column for each build, both oldest first. */
export interface Overview {
    columns: { build: Build; quiet: boolean }[];
    rows: { group: ReportGroup; cells: Cell[] }[];
}

/** Sorts groups by the build they began in, then by their number of tests. */
export function oldestFirst(groups: ReportGroup[]): ReportGroup[] {
    return [...groups].sort(
        (a, b) =>
            firstFailing(a).run_id - firstFailing(b).run_id ||
            b.tests.length - a.tests.length
    );
}

/**
 * Lays out what broke when, for a report with several causes. With many
 * builds, it names only those where a cause has its last pass or its first
 * failure, and the ones at both ends.
 * @returns null for a report whose few cards need no overview
 */
export function overview({ groups }: Report): Overview | null {
    if (groups.length < OVERVIEW_FROM) return null;
    const known = new Map(
        groups.flatMap(({ builds }) =>
            builds.map((build) => [build.run_id, build])
        )
    );
    // GitHub gives a later run a higher id.
    const builds = [...known.values()].sort((a, b) => a.run_id - b.run_id);
    const end = builds[builds.length - 1].run_id;
    const named = new Set([
        builds[0].run_id,
        end,
        ...groups.flatMap((group) => [
            group.builds[0].run_id,
            firstFailing(group).run_id,
        ]),
    ]);
    const cellsOf = (group: ReportGroup): Cell[] => {
        const states = new Map(
            group.builds.map(({ run_id, state }) => [run_id, state])
        );
        const start = group.builds[0].run_id;
        const commit = brokenBy(group);
        const turn = commit ? firstWith(commit, group) : firstFailing(group);
        const before = group.no_pass === null ? 'ok' : 'none';
        return builds.map(({ run_id }) => {
            const side = run_id < turn.run_id ? before : 'bad';
            return {
                state: states.get(run_id) ?? null,
                into: run_id > start ? side : null,
                out: run_id >= start && run_id < end ? side : null,
                commit: commit !== null && run_id === turn.run_id,
            };
        });
    };
    return {
        columns: builds.map((build) => ({
            build,
            quiet: builds.length > NAMED_COLUMNS && !named.has(build.run_id),
        })),
        rows: oldestFirst(groups).map((group) => ({
            group,
            cells: cellsOf(group),
        })),
    };
}

/** Picks the quoted line to point at: an added one, which the code still has. */
export function mainLine({ lines }: Quote): QuotedLine {
    return lines.find(({ change }) => change === 'added') ?? lines[0];
}

/** Says where the quoted lines are, such as `line 111` or `lines 3, 7`. */
export function lineNames(lines: QuotedLine[]): string {
    const numbers = [...new Set(lines.map(({ line }) => line))];
    const gone = lines.every(({ change }) => change === 'removed');
    return `line${numbers.length === 1 ? '' : 's'} ${numbers.join(', ')}${gone ? ', removed' : ''}`;
}

/**
 * Gives the mark in front of a quoted line. Lines that were all added need
 * none; when one was removed, each says which it is.
 */
function markOf(line: QuotedLine, lines: QuotedLine[]): string {
    if (lines.every(({ change }) => change === 'added')) return '';
    return line.change === 'added' ? '+ ' : '- ';
}

/** Names what the tests wanted and got, for one test or for several. */
function valueNames(group: ReportGroup): {
    expected: string;
    received: string;
} {
    return group.tests.length === 1
        ? { expected: 'The test expected', received: 'It got' }
        : { expected: 'The tests expected', received: 'They got' };
}

/** Heads each way out of a failure that app and test can both fix. */
function wayNames({ tests }: ReportGroup): {
    intended: string;
    not_intended: string;
} {
    const them = tests.length === 1 ? 'the test' : 'the tests';
    return {
        intended: `If the change was intended, fix ${them}`,
        not_intended: "If it wasn't, change the app",
    };
}

/** Text that is HTML already, so it goes into the page as it is. */
export interface Html {
    html: string;
}

/** Escapes a text for HTML, in an element or in a quoted attribute. */
export function escapeHtml(text: string): string {
    return text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

/** Builds HTML from a template and escapes every value that isn't HTML yet. */
export function markup(
    parts: TemplateStringsArray,
    ...values: (string | Html | Html[])[]
): Html {
    const text = (value: string | Html | Html[]): string => {
        if (typeof value === 'string') return escapeHtml(value);
        return [value]
            .flat()
            .map(({ html }) => html)
            .join('');
    };
    return {
        html: parts.reduce(
            (page, part, i) => page + text(values[i - 1]) + part
        ),
    };
}

const NOTHING: Html = { html: '' };

const STYLE = `
:root{color-scheme:light dark;--page:#f4f4f2;--card:#fff;--edge:rgba(0,0,0,.14);--text:#1b1b1a;--soft:#5d5d59;--fill:#f1f1ef;--link:#0b5cad;--none:#a3a39d;--ok:#2da44e;--ok-text:#1a7f37;--bad:#d93025;--bad-text:#b3261e;--bad-fill:#fdecea;--mark:#f2b63c;--mark-edge:#8a5a00;--tag:#fff1cf;--tag-text:#734700}
@media (prefers-color-scheme:dark){:root{--page:#161615;--card:#1f1f1e;--edge:rgba(255,255,255,.17);--text:#ededeb;--soft:#a6a6a1;--fill:#2a2a28;--link:#7ab7ff;--none:#7b7b76;--ok:#3fa65c;--ok-text:#6fcf87;--bad:#e5534b;--bad-text:#ff9d94;--bad-fill:#3d1f1c;--mark:#d9a62e;--mark-edge:#f0cd7a;--tag:#3a2f12;--tag-text:#f0cd7a}}
*,*::before{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--text);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:760px;margin:0 auto;padding:24px 16px 48px}
a{color:var(--link)}
p{margin:0 0 16px}
h1{margin:0 4px 12px;font-size:14px;font-weight:400;color:var(--soft)}
h2{margin:0;font-size:18px;line-height:1.4;font-weight:600}
.stopped{padding:10px 14px;border-radius:8px;background:var(--tag);color:var(--tag-text);font-size:14px}
.card{margin:0 0 20px;padding:18px 20px;scroll-margin-top:12px;background:var(--card);border:1px solid var(--edge);border-radius:12px}
.card>:last-child{margin-bottom:0}
.card:target{border-color:var(--link);box-shadow:0 0 0 1px var(--link)}
.head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px}
.verdict{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:14px;color:var(--soft)}
.tag{padding:2px 10px;border-radius:8px;background:var(--tag);color:var(--tag-text)}
.timeline{display:flex;list-style:none;margin:20px 0 14px;padding:4px 0;overflow-x:auto}
.stop{position:relative;flex:4 1 0;min-width:84px;text-align:center;font-size:14px;line-height:1.4}
.stop.quiet{flex-grow:1;min-width:16px}
.stop::before,.stop::after{content:"";position:absolute;top:10px;width:50%;height:3px;background:var(--none)}
.cell::before,.cell::after{position:absolute;top:9px;width:50%;height:2px;background:var(--none)}
.cell[class*="in-"]::before,.cell[class*="out-"]::after{content:""}
.stop::before,.cell::before{left:0}
.stop::after,.cell::after{left:50%}
.stop:first-child::before,.stop:last-child::after{display:none}
.in-ok::before,.out-ok::after{background:var(--ok)}
.in-bad::before,.out-bad::after{background:var(--bad)}
.name{position:relative;z-index:1;display:block;padding:0 2px;text-decoration:none}
.dot{display:grid;place-items:center;height:22px}
.dot::before{content:"";width:min(22px,90%);aspect-ratio:1;border-radius:50%;background:var(--none)}
.passed .dot::before{background:var(--ok)}
.failed .dot::before{background:var(--bad)}
.other-cause .dot::before{background:var(--card);border:3px solid var(--bad)}
.no-result .dot::before,.no-pass .dot::before{background:var(--card);border:3px solid var(--none)}
.commit .dot::before{width:18px;border-radius:3px;background:var(--mark);border:1px solid var(--mark-edge);transform:rotate(45deg)}
.label{display:block;margin-top:6px;font-weight:600}
a .label{text-decoration:underline;text-underline-offset:2px}
.sub{display:block;padding:0 4px;font-size:13px;color:var(--soft)}
.legend{font-size:13px;color:var(--soft)}
.rows{list-style:none;margin:10px 0 12px;padding:0}
.row{display:grid;grid-template-columns:1fr auto;align-items:baseline;gap:2px 14px;margin:0 -10px;padding:6px 10px;border-radius:8px;color:inherit;font-size:15px;line-height:1.35;text-decoration:none}
a.row:hover{background:var(--fill)}
.what{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.what b{font-weight:500;text-decoration:underline;text-decoration-color:var(--none);text-underline-offset:3px;overflow-wrap:anywhere}
.count,.kind,.numbers{font-size:13px;color:var(--soft)}
.count{white-space:nowrap}
.kind{text-align:right}
.cells{display:flex;grid-column:1/-1;grid-row:2}
.cell{position:relative;flex:4 1 0;min-width:0;text-align:center;white-space:nowrap}
.cell.quiet{flex-grow:1}
.cell .dot{position:relative;z-index:1;height:20px}
.cell .dot::before{width:min(14px,90%)}
.cell .mark{position:absolute;z-index:2;top:0;left:0;transform:translateX(-50%)}
.cell .mark .dot::before,.key.commit .dot::before{width:11px;border-radius:2px}
.keys{display:flex;flex-wrap:wrap;gap:4px 18px}
.key{display:inline-flex;align-items:center;gap:7px}
.key .dot::before{width:12px}
@media (min-width:700px){.overview:not(.many) .row{grid-template-columns:240px 1fr 124px;align-items:center}.overview:not(.many) .cells{grid-column:auto;grid-row:auto}}
@media (max-width:699px){.many .numbers .cell{display:grid;place-items:center end;writing-mode:vertical-rl;line-height:1}}
.hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.quote{margin:0 0 16px;border:1px solid var(--edge);border-radius:8px;overflow:hidden}
.quote figcaption{display:flex;flex-wrap:wrap;justify-content:space-between;gap:2px 16px;padding:8px 12px;border-bottom:1px solid var(--edge);font-size:13px;color:var(--soft)}
code,pre,dd{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.quote pre{margin:0;padding:8px 0;background:var(--bad-fill);font-size:13px;line-height:1.6;white-space:pre-wrap}
.quote pre span{display:block;padding:0 12px}
.quote p{margin:0;padding:8px 12px;border-top:1px solid var(--edge);font-size:14px;color:var(--bad-text)}
.values{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(200px,100%),1fr));gap:12px;margin:0 0 16px;font-size:14px}
.values div{padding:10px 14px;border-radius:8px;background:var(--fill)}
.values dt{color:var(--soft)}
.values dd{margin:0}
.expected{color:var(--ok-text)}
.received{color:var(--bad-text)}
.story{margin:0 0 16px;padding-left:22px}
.story li{margin:0 0 6px}
.story .sub{padding:0}
.ways{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));gap:12px;margin:0 0 16px}
.ways section{display:flex;flex-direction:column;padding:12px 14px;border:1px solid var(--edge);border-radius:8px;font-size:14px}
.ways h3{margin:0 0 6px;font-size:14px;font-weight:600}
.ways p{margin:0 0 12px;overflow-wrap:anywhere}
.ways .actions{margin:auto 0 0}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin:0 0 16px;font-size:14px}
button{display:inline-flex;align-items:center;gap:8px;padding:7px 14px;border:1px solid var(--none);border-radius:8px;background:transparent;color:inherit;font:inherit;cursor:pointer}
button:hover{background:var(--fill)}
button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--link);outline-offset:2px}
.copied{color:var(--soft)}
details{font-size:14px;color:var(--soft)}
summary{cursor:pointer}
details ul{margin:8px 0 0;padding-left:20px;overflow-wrap:anywhere}
.home{margin:0 4px 6px;font-size:14px}
.builds{list-style:none;margin:0;padding:0}
.causes{list-style:none;margin:6px 0 0;padding:0}
`;

const SCRIPT = `
for (const button of document.querySelectorAll('button[data-prompt]')) {
    const status = button.nextElementSibling;
    let timer;
    button.addEventListener('click', async () => {
        const text = button.dataset.prompt;
        let copied = false;
        try {
            await navigator.clipboard.writeText(text);
            copied = true;
        } catch {
            const area = document.createElement('textarea');
            area.value = text;
            area.className = 'hidden';
            document.body.append(area);
            area.select();
            copied = document.execCommand('copy');
            area.remove();
            button.focus();
        }
        status.textContent = copied ? 'Copied' : 'Your browser blocked the copy';
        clearTimeout(timer);
        timer = setTimeout(() => (status.textContent = ''), 4000);
    });
}
`;

const COPY_ICON: Html = {
    html: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
};

function hashOf(text: string): string {
    return `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
}

/** Links an inner text, or shows it plain when there is nowhere to link to. */
function link(url: string | null, inner: Html | string): Html {
    return url === null
        ? markup`<span>${inner}</span>`
        : markup`<a href="${url}">${inner}</a>`;
}

function timelineHtml(stops: Stop[]): Html {
    // The line turns red at the commit, or at the first failure without one.
    const commit = stops.findIndex(({ kind }) => kind === 'commit');
    const turn =
        commit === -1
            ? stops.findIndex(({ kind }) => kind === 'failed')
            : commit;
    const before = stops[0].kind === 'no pass' ? 'none' : 'ok';
    const items = stops.map((stop, i) => {
        const into = i < turn || i === commit ? before : 'bad';
        const out = i < turn ? before : 'bad';
        const words = [stop.label, ...stop.lines].join(', ');
        const inner = stop.quiet
            ? markup`<span class="dot"></span><span class="hidden">${words}</span>`
            : markup`<span class="dot"></span><span class="label">${stop.label}</span>`;
        const name =
            stop.url === null
                ? markup`<span class="name">${inner}</span>`
                : markup`<a class="name" href="${stop.url}" title="${words}">${inner}</a>`;
        const lines = stop.quiet
            ? []
            : stop.lines.map(
                  (line) => markup`<span class="sub">${line}</span>`
              );
        const kind = stop.kind.replace(' ', '-');
        return markup`<li class="stop ${kind}${stop.quiet ? ' quiet' : ''} in-${into} out-${out}">${name}${lines}</li>`;
    });
    const quiet = new Set(stops.filter((s) => s.quiet).map(({ kind }) => kind));
    const legend = [
        ...(quiet.has('other cause')
            ? ['A red ring is a build that failed for another reason.']
            : []),
        ...(quiet.has('no result')
            ? ['A grey ring is a build with no result for these tests.']
            : []),
    ].join(' ');
    return markup`<ol class="timeline">${items}</ol>
${legend ? markup`<p class="legend">${legend}</p>` : NOTHING}`;
}

/** Names a build by its number alone, or by the end of its run id. */
function shortName({ number, run_id }: Build): string {
    return number === null ? `…${String(run_id).slice(-4)}` : `${number}`;
}

const KEYS: [kind: BuildState | 'commit', words: string][] = [
    ['passed', 'Passed'],
    ['commit', 'Commit that broke it'],
    ['failed', 'Failed'],
    ['other cause', 'Failed for another reason'],
    ['no result', 'No result'],
];

/** Draws the overview, with each row a link to its cause's card. */
function overviewHtml({ columns, rows }: Overview, report: Report): Html {
    const dot = markup`<span class="dot"></span>`;
    const mark = markup`<span class="mark commit">${dot}</span>`;
    const names = columns.map(({ build }) => capital(buildName(build)));
    const numbers = columns.map(({ build, quiet }, i) =>
        quiet
            ? markup`<span class="cell quiet"></span>`
            : markup`<a class="cell" href="${runUrl(report.repo, build)}" title="${names[i]}">${shortName(build)}</a>`
    );
    const cellHtml = ({ state, into, out, commit }: Cell, i: number): Html => {
        const classes = [
            'cell',
            ...(columns[i].quiet ? ['quiet'] : []),
            ...(into === null ? [] : [`in-${into}`]),
            ...(out === null ? [] : [`out-${out}`]),
        ].join(' ');
        return state === null
            ? markup`<span class="${classes}"></span>`
            : markup`<span class="${classes} ${state.replace(' ', '-')}" title="${names[i]}, ${STATE_WORDS[state]}">${commit ? mark : NOTHING}${dot}</span>`;
    };
    const items = rows.map(({ group, cells }, row) => {
        const { tag } = verdictWords(group);
        return markup`<li><a class="row" href="#${cardId(row)}" aria-label="${headline(group)}, ${tag}"><span class="what"><b>${nameOf(group)}</b><span class="count">${testCount(group)}</span></span><span class="cells">${cells.map(cellHtml)}</span><span class="kind">${tag}</span></a></li>
`;
    });
    const used = new Set(
        rows.flatMap(({ cells }) =>
            cells.flatMap(({ state, commit }) => [state, commit && 'commit'])
        )
    );
    const keys = KEYS.filter(([kind]) => used.has(kind)).map(
        ([kind, words]) =>
            markup`<span class="key ${kind.replace(' ', '-')}">${dot}${words}</span>`
    );
    return markup`<nav class="card overview${columns.length > NAMED_COLUMNS ? ' many' : ''}" aria-label="What broke when">
<h2>What broke when</h2>
<ol class="rows">
<li class="row numbers"><span class="what">Build</span><span class="cells">${numbers}</span></li>
${items}</ol>
<p class="legend keys">${keys}</p>
</nav>
`;
}

/** Names the card of a cause, so a row of the overview can link to it. */
export function cardId(row: number): string {
    return `cause-${row + 1}`;
}

function quoteHtml(quote: Quote, commit: Commit): Html {
    const { file, lines, note } = quote;
    const url = lineUrl(commit, file, mainLine(quote));
    const code = lines.map(
        (line) => markup`<span>${markOf(line, lines)}${line.text}</span>`
    );
    return markup`<figure class="quote">
<figcaption><span><code>${file}</code>, ${lineNames(lines)}</span>${link(url, `See it in ${shortSha(commit.sha)}`)}</figcaption>
<pre>${code}</pre>
<p>${note}</p>
</figure>`;
}

function promptButton(prompt: string): Html {
    return markup`<div class="actions"><button type="button" data-prompt="${prompt}">${COPY_ICON}Copy prompt</button><span class="copied" role="status"></span></div>`;
}

function storyHtml(story: Step[], report: Report): Html {
    const steps = story.map(({ text, commit }) =>
        commit === null
            ? markup`<li>${text}</li>`
            : markup`<li>${text} <span class="sub">${link(commitUrl(commit), shortSha(commit.sha))}, ${when(commit.date, yearOf(report))}</span></li>`
    );
    return markup`<p><strong>What happened:</strong></p>
<ol class="story">${steps}</ol>`;
}

function waysHtml(group: ReportGroup): Html {
    const { ways_out: ways } = group;
    if (!ways) return NOTHING;
    const names = wayNames(group);
    const way = (name: string, { text, prompt }: WayOut): Html =>
        markup`<section><h3>${name}</h3><p>${text}</p>${promptButton(prompt)}</section>`;
    return markup`<div class="ways">${way(names.intended, ways.intended)}${way(names.not_intended, ways.not_intended)}</div>`;
}

function groupHtml(group: ReportGroup, row: number, report: Report): Html {
    const { tag, sure } = verdictWords(group);
    const names = valueNames(group);
    const count = group.tests.length;
    return markup`<article class="card" id="${cardId(row)}">
<div class="head"><h2>${headline(group)}</h2><div class="verdict"><span class="tag">${tag}</span>${group.flake ? markup`<span class="tag">Flaky</span>` : NOTHING}<span>${sure}</span></div></div>
${timelineHtml(timeline(group, report))}
<p>${group.cause}</p>
${group.browsers ? markup`<p>${group.browsers}</p>` : NOTHING}
${group.story ? storyHtml(group.story, report) : NOTHING}
${group.quote && group.commit ? quoteHtml(group.quote, group.commit) : NOTHING}
<dl class="values">
<div><dt>${names.expected}</dt><dd class="expected">${group.expected}</dd></div>
<div><dt>${names.received}</dt><dd class="received">${group.received}</dd></div>
</dl>
${group.missing === null ? NOTHING : markup`<p><strong>What is missing:</strong> ${group.missing}</p>`}
${waysHtml(group)}
${group.prompt === null ? NOTHING : promptButton(group.prompt)}
<details><summary>${count === 1 ? 'The test' : `The ${count} tests`}</summary><ul>${group.tests.map((test) => markup`<li>${test}</li>`)}</ul></details>
</article>
`;
}

/** Heads the report of a build that failed with no failing test. */
function noGroupsTitle(report: Report): string {
    return `${capital(buildName(report.failing_build))} failed outside the tests`;
}

/**
 * Puts a page around its content. The page's policy lets the browser run only
 * its own script and style, and it asks search engines to leave the page out.
 */
export function pageAround(title: string, content: Html, script = ''): string {
    const policy = [
        `default-src 'none'`,
        `style-src ${hashOf(STYLE)}`,
        ...(script === '' ? [] : [`script-src ${hashOf(script)}`]),
        `base-uri 'none'`,
        `form-action 'none'`,
    ].join('; ');
    return markup`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title>${title}</title>
<style>${{ html: STYLE }}</style>
</head>
<body>
<main>
${content}</main>
${script === '' ? NOTHING : markup`<script>${{ html: script }}</script>`}
</body>
</html>
`.html;
}

/**
 * Builds the web page: one card per group, or a note for a build with none.
 * Several groups get an overview above their cards, in the same order.
 * @param report - the parsed report.json
 * @param home - where the list of all reports is, when the page is on a site
 */
export function htmlPage(report: Report, home?: string): string {
    const { failing_build: build, note, stopped_early } = report;
    const groups = oldestFirst(report.groups);
    const causes = overview(report);
    const name = buildName(build);
    const about = [
        report.repo,
        ...(build.created_at === null ? [] : [when(build.created_at)]),
        ...(groups.length > 1 ? [`failed for ${groups.length} reasons`] : []),
    ].join(' · ');
    const content = markup`${home === undefined ? NOTHING : markup`<p class="home">${link(home, 'All failed builds')}</p>`}
<h1>${link(runUrl(report.repo, build), capital(name))} · ${about}</h1>
${stopped_early === null ? NOTHING : markup`<p class="stopped">${stopped_early}</p>`}
${note === null ? NOTHING : markup`<article class="card"><h2>${noGroupsTitle(report)}</h2><p>${note}</p></article>`}
${causes === null ? NOTHING : overviewHtml(causes, report)}
${groups.map((group, row) => groupHtml(group, row, report))}`;
    return pageAround(`Why ${name} failed`, content, SCRIPT);
}

/** Escapes a text for Markdown, so it shows as written, also in a table. */
export function escapeMarkdown(text: string): string {
    return text.replace(/\s+/g, ' ').replace(/[!-/:-@[-`{-~]/g, '\\$&');
}

/** Gives a run of backticks longer than any in the text it will fence. */
function fence(text: string, shortest: number): string {
    const runs = text.match(/`+/g) ?? [];
    return '`'.repeat(Math.max(shortest, ...runs.map((r) => r.length + 1)));
}

function inlineCode(text: string): string {
    const line = text.replace(/\s+/g, ' ');
    const marks = fence(line, 1);
    const space = line.startsWith('`') || line.endsWith('`') ? ' ' : '';
    return `${marks}${space}${line}${space}${marks}`;
}

const DOTS: Record<Stop['kind'], string> = {
    passed: '🟢',
    failed: '🔴',
    'other cause': '🟠',
    'no result': '⚪',
    'no pass': '⚪',
    commit: '🔶',
};

/** Splits items into columns: quiet neighbours share one, others get their own. */
function shareColumns<T extends { quiet: boolean }>(items: T[]): T[][] {
    const columns: T[][] = [];
    for (const item of items) {
        const last = columns.at(-1);
        if (item.quiet && last?.[0].quiet) last.push(item);
        else columns.push([item]);
    }
    return columns;
}

function markdownLink(label: string, url: string | null): string {
    const name = escapeMarkdown(label);
    return url === null ? name : `[${name}](${url})`;
}

function tableRow(cells: string[]): string {
    return `| ${cells.join(' | ')} |`;
}

/** Lays out a timeline as a table, with a row of quiet builds in one column. */
function timelineTable(stops: Stop[]): string[] {
    const columns = shareColumns(stops);
    return [
        tableRow(
            columns.map((row) => row.map(({ kind }) => DOTS[kind]).join(''))
        ),
        tableRow(columns.map(() => ':-:')),
        tableRow(
            columns.map(([{ label, url }, ...more]) =>
                more.length > 0
                    ? `${more.length + 1} builds`
                    : markdownLink(label, url)
            )
        ),
        tableRow(
            columns.map((row) =>
                [...new Set(row.flatMap(({ lines }) => lines))]
                    .map(escapeMarkdown)
                    .join('<br>')
            )
        ),
    ];
}

/** Lays out the overview as a table, with the commit beside the verdict. */
function overviewTable({ columns, rows }: Overview, report: Report): string[] {
    const builds = shareColumns(columns.map((column, i) => ({ ...column, i })));
    const names = builds.map(([{ build }, ...more], column) => {
        if (more.length > 0) return `${more.length + 1}&nbsp;builds`;
        // The first name says what the numbers after it are.
        const start = column === 0 ? 'Build&nbsp;' : '';
        return `[${start}${shortName(build)}](${runUrl(report.repo, build)})`;
    });
    const kindOf = (group: ReportGroup): string => {
        const { tag } = verdictWords(group);
        const commit = brokenBy(group);
        return commit
            ? `${tag} ${group.ways_out ? 'since' : 'in'} ${markdownLink(shortSha(commit.sha), commitUrl(commit))}`
            : tag;
    };
    const states = rows.flatMap(({ cells }) => cells.map(({ state }) => state));
    const legend = (['other cause', 'no result'] as const)
        .filter((state) => states.includes(state))
        .map((state) => `${DOTS[state]} ${STATE_WORDS[state]}`);
    return [
        tableRow(['What broke', ...names, 'Why']),
        tableRow([':--', ...names.map(() => ':-:'), ':--']),
        ...rows.map(({ group, cells }) =>
            tableRow([
                `${escapeMarkdown(nameOf(group))}, ${testCount(group).replace(' ', '&nbsp;')}`,
                ...builds.map((column) =>
                    column
                        .map(({ i }) => cells[i].state)
                        .map((state) => (state === null ? '' : DOTS[state]))
                        .join('')
                ),
                kindOf(group),
            ])
        ),
        '',
        ...(legend.length > 0 ? [legend.join(', '), ''] : []),
    ];
}

function quoteMarkdown(quote: Quote, commit: Commit): string[] {
    const { file, lines, note } = quote;
    const url = lineUrl(commit, file, mainLine(quote));
    const name = `${inlineCode(file)}, ${lineNames(lines)}`;
    const code = lines.map((line) => `${markOf(line, lines)}${line.text}`);
    const marks = fence(code.join('\n'), 3);
    // Only a diff colours its lines, by their marks.
    const language = markOf(lines[0], lines) === '' ? '' : 'diff';
    return [
        url === null ? name : `[${name}](${url})`,
        '',
        `${marks}${language}`,
        ...code,
        marks,
        '',
        escapeMarkdown(note),
        '',
    ];
}

function storyMarkdown(story: Step[], report: Report): string[] {
    return [
        '**What happened:**',
        '',
        ...story.map(({ text, commit }, i) => {
            const named =
                commit === null
                    ? ''
                    : ` (${markdownLink(shortSha(commit.sha), commitUrl(commit))}, ${when(commit.date, yearOf(report))})`;
            return `${i + 1}. ${escapeMarkdown(text)}${named}`;
        }),
        '',
    ];
}

function waysMarkdown(group: ReportGroup): string[] {
    const { ways_out: ways } = group;
    if (!ways) return [];
    const names = wayNames(group);
    return [
        `- **${names.intended}:** ${escapeMarkdown(ways.intended.text)}`,
        `- **${names.not_intended}:** ${escapeMarkdown(ways.not_intended.text)}`,
        '',
    ];
}

function groupMarkdown(group: ReportGroup, report: Report): string[] {
    const { tag, sure } = verdictWords(group);
    const names = valueNames(group);
    return [
        `**${escapeMarkdown(tag)}**${group.flake ? ', flaky' : ''}, ${escapeMarkdown(sure)}`,
        '',
        ...timelineTable(timeline(group, report)),
        '',
        escapeMarkdown(group.cause),
        '',
        ...(group.browsers ? [escapeMarkdown(group.browsers), ''] : []),
        ...(group.story ? storyMarkdown(group.story, report) : []),
        ...(group.quote && group.commit
            ? quoteMarkdown(group.quote, group.commit)
            : []),
        `${names.expected} ${inlineCode(group.expected)}. ${names.received} ${inlineCode(group.received)}.`,
        '',
        ...(group.missing === null
            ? []
            : [`**What is missing:** ${escapeMarkdown(group.missing)}`, '']),
        ...waysMarkdown(group),
    ];
}

/**
 * Folds a group's details away under its headline. That line is HTML, in which
 * GitHub reads no Markdown up to the next empty line.
 */
function foldedMarkdown(group: ReportGroup, report: Report): string[] {
    const title = escapeHtml(headline(group).replace(/\s+/g, ' '));
    return [
        `<details><summary><b>${title}</b></summary>`,
        '',
        ...groupMarkdown(group, report),
        '</details>',
        '',
    ];
}

/**
 * Writes the short version for the CI run page, in Markdown. That page strips
 * buttons, so it links to the web page for the prompt. Several groups get an
 * overview, with their details folded away below it.
 * @param report - the parsed report.json
 * @param reportUrl - where the web page is, when it was uploaded
 */
export function summaryText(report: Report, reportUrl?: string): string {
    const { repo, failing_build: build, note, stopped_early } = report;
    const groups = oldestFirst(report.groups);
    const causes = overview(report);
    const lines = [
        `## Why [${buildName(build)}](${runUrl(repo, build)}) failed`,
        '',
    ];
    if (stopped_early !== null) {
        lines.push(`> ${escapeMarkdown(stopped_early)}`, '');
    }
    if (note !== null) {
        lines.push(`### ${escapeMarkdown(noGroupsTitle(report))}`, '');
        lines.push(escapeMarkdown(note), '');
    }
    if (causes === null) {
        for (const group of groups) {
            lines.push(`### ${escapeMarkdown(headline(group))}`, '');
            lines.push(...groupMarkdown(group, report));
        }
    } else {
        lines.push(...overviewTable(causes, report));
        for (const group of groups) {
            lines.push(...foldedMarkdown(group, report));
        }
    }
    if (reportUrl !== undefined) {
        const button = groups.some((g) => g.prompt !== null || g.ways_out)
            ? ', with a button that copies a prompt for the fix'
            : '';
        lines.push(`**[Open the full report](${reportUrl})**${button}`, '');
    }
    return lines.join('\n');
}

interface Args {
    report: string;
    html?: string;
    summary?: string;
    reportUrl?: string;
}

function parseArgs(argv: string[]): Args | undefined {
    const args: Args = { report: '' };
    const named: Record<string, 'html' | 'summary' | 'reportUrl'> = {
        '--html': 'html',
        '--summary': 'summary',
        '--report-url': 'reportUrl',
    };
    for (let i = 0; i < argv.length; i++) {
        const name = Object.hasOwn(named, argv[i]) ? named[argv[i]] : undefined;
        if (name) {
            const value = argv[++i];
            if (!value || value.startsWith('--')) return undefined;
            args[name] = value;
        } else if (!argv[i].startsWith('--') && !args.report) {
            args.report = argv[i];
        } else {
            return undefined;
        }
    }
    if (!args.report || (!args.html && !args.summary)) return undefined;
    const { reportUrl } = args;
    if (reportUrl && !/^https:\/\/github\.com\/[\w./-]+$/.test(reportUrl)) {
        return undefined;
    }
    return args;
}

function main(argv: string[]): number {
    const args = parseArgs(argv);
    if (!args) {
        process.stderr.write(
            `Usage: node skills/failure-analyser/scripts/report-page.ts <report.json> [--html <file>] [--summary <file> [--report-url <${GITHUB}/...>]]\n`
        );
        return 2;
    }
    let report: unknown;
    try {
        report = JSON.parse(readFileSync(args.report, 'utf8'));
    } catch (error) {
        process.stderr.write(
            `${args.report}: ${error instanceof Error ? error.message : String(error)}\n`
        );
        return 2;
    }
    const errors = reportErrors(report);
    if (errors.length > 0) {
        process.stderr.write(
            `${args.report} does not match schema/report.schema.json:\n- ${errors.join('\n- ')}\n`
        );
        return 1;
    }
    const checked = report as Report;
    if (args.html) writeFileSync(args.html, htmlPage(checked));
    if (args.summary) {
        writeFileSync(args.summary, summaryText(checked, args.reportUrl));
    }
    return 0;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
