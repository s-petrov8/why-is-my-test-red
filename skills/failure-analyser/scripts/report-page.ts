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

export interface ReportGroup {
    area: string;
    tests: string[];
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

function commitUrl({ repo, sha }: Commit): string | null {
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

function capital(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Says what fails and since when, such as `2 cart tests fail since build 12`.
 * What a commit broke stays broken, so it is `since` also in its first build;
 * an event of one build, such as an outage, is `in` that build.
 */
export function headline(group: ReportGroup): string {
    const { tests, area, builds, commit, verdict } = group;
    const fail = tests.length === 1 ? 'test fails' : 'tests fail';
    const failing = builds[builds.length - 1];
    const first = builds.find((build) => build.run_id === group.first_failing);
    const stays = commit !== null && verdict !== 'undetermined';
    const since =
        first && (stays || first !== failing)
            ? `since ${buildName(first)}`
            : `in ${buildName(failing)}`;
    return `${tests.length} ${area} ${fail} ${since}`;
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
    const place = (run: number | null): number => {
        const i = builds.findIndex(({ run_id }) => run_id === run);
        return i === -1 ? last : i;
    };
    const first = place(group.first_failing);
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
        const built = report.failing_build.created_at;
        const year =
            built === null ? undefined : new Date(built).getUTCFullYear();
        const at =
            commit.first_build === null ? first : place(commit.first_build);
        stops.splice(at, 0, {
            kind: 'commit',
            label: `${group.verdict === 'undetermined' ? 'Maybe' : 'Commit'} ${shortSha(commit.sha)}`,
            lines: [when(commit.date, year), ...outOf(commit.out_of)],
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

/** Text that is HTML already, so it goes into the page as it is. */
interface Html {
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
function markup(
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
.card{margin:0 0 20px;padding:18px 20px;background:var(--card);border:1px solid var(--edge);border-radius:12px}
.card>:last-child{margin-bottom:0}
.head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px}
.verdict{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:14px;color:var(--soft)}
.tag{padding:2px 10px;border-radius:8px;background:var(--tag);color:var(--tag-text)}
.timeline{display:flex;list-style:none;margin:20px 0 14px;padding:4px 0;overflow-x:auto}
.stop{position:relative;flex:4 1 0;min-width:84px;text-align:center;font-size:14px;line-height:1.4}
.stop.quiet{flex-grow:1;min-width:16px}
.stop::before,.stop::after{content:"";position:absolute;top:10px;width:50%;height:3px;background:var(--none)}
.stop::before{left:0}
.stop::after{left:50%}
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
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin:0 0 16px;font-size:14px}
button{display:inline-flex;align-items:center;gap:8px;padding:7px 14px;border:1px solid var(--none);border-radius:8px;background:transparent;color:inherit;font:inherit;cursor:pointer}
button:hover{background:var(--fill)}
button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--link);outline-offset:2px}
.copied{color:var(--soft)}
details{font-size:14px;color:var(--soft)}
summary{cursor:pointer}
details ul{margin:8px 0 0;padding-left:20px;overflow-wrap:anywhere}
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

function groupHtml(group: ReportGroup, report: Report): Html {
    const { tag, sure } = verdictWords(group);
    const names = valueNames(group);
    const count = group.tests.length;
    return markup`<article class="card">
<div class="head"><h2>${headline(group)}</h2><div class="verdict"><span class="tag">${tag}</span>${group.flake ? markup`<span class="tag">Flaky</span>` : NOTHING}<span>${sure}</span></div></div>
${timelineHtml(timeline(group, report))}
<p>${group.cause}</p>
${group.quote && group.commit ? quoteHtml(group.quote, group.commit) : NOTHING}
<dl class="values">
<div><dt>${names.expected}</dt><dd class="expected">${group.expected}</dd></div>
<div><dt>${names.received}</dt><dd class="received">${group.received}</dd></div>
</dl>
${group.missing === null ? NOTHING : markup`<p><strong>What is missing:</strong> ${group.missing}</p>`}
${group.prompt === null ? NOTHING : markup`<div class="actions"><button type="button" data-prompt="${group.prompt}">${COPY_ICON}Copy prompt</button><span class="copied" role="status"></span></div>`}
<details><summary>${count === 1 ? 'The test' : `The ${count} tests`}</summary><ul>${group.tests.map((test) => markup`<li>${test}</li>`)}</ul></details>
</article>
`;
}

/** Heads the report of a build that failed with no failing test. */
function noGroupsTitle(report: Report): string {
    return `${capital(buildName(report.failing_build))} failed outside the tests`;
}

/**
 * Builds the web page: one card per group, or a note for a build with none.
 * Its policy lets the browser run only this page's own script and style.
 */
export function htmlPage(report: Report): string {
    const { failing_build: build, groups, note, stopped_early } = report;
    const name = buildName(build);
    const policy = `default-src 'none'; style-src ${hashOf(STYLE)}; script-src ${hashOf(SCRIPT)}; base-uri 'none'; form-action 'none'`;
    const about = [
        report.repo,
        ...(build.created_at === null ? [] : [when(build.created_at)]),
        ...(groups.length > 1 ? [`failed for ${groups.length} reasons`] : []),
    ].join(' · ');
    return markup`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title>Why ${name} failed</title>
<style>${{ html: STYLE }}</style>
</head>
<body>
<main>
<h1>${link(runUrl(report.repo, build), capital(name))} · ${about}</h1>
${stopped_early === null ? NOTHING : markup`<p class="stopped">${stopped_early}</p>`}
${note === null ? NOTHING : markup`<article class="card"><h2>${noGroupsTitle(report)}</h2><p>${note}</p></article>`}
${groups.map((group) => groupHtml(group, report))}</main>
<script>${{ html: SCRIPT }}</script>
</body>
</html>
`.html;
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

/** Lays out a timeline as a table, with a row of quiet builds in one column. */
function timelineTable(stops: Stop[]): string[] {
    const columns: { dots: string; name: string; lines: string[] }[] = [];
    for (let i = 0; i < stops.length; i++) {
        const next = stops.findIndex((stop, j) => j > i && !stop.quiet);
        const row = stops.slice(i, next === -1 ? stops.length : next);
        if (stops[i].quiet && row.length > 1) {
            columns.push({
                dots: row.map(({ kind }) => DOTS[kind]).join(''),
                name: `${row.length} builds`,
                lines: [...new Set(row.flatMap(({ lines }) => lines))],
            });
            i += row.length - 1;
            continue;
        }
        const { kind, label, lines, url } = stops[i];
        const name = escapeMarkdown(label);
        columns.push({
            dots: DOTS[kind],
            name: url === null ? name : `[${name}](${url})`,
            lines,
        });
    }
    const row = (cells: string[]): string => `| ${cells.join(' | ')} |`;
    return [
        row(columns.map(({ dots }) => dots)),
        row(columns.map(() => ':-:')),
        row(columns.map(({ name }) => name)),
        row(columns.map(({ lines }) => lines.map(escapeMarkdown).join('<br>'))),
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

function groupMarkdown(group: ReportGroup, report: Report): string[] {
    const { tag, sure } = verdictWords(group);
    const names = valueNames(group);
    return [
        `### ${escapeMarkdown(headline(group))}`,
        '',
        `**${escapeMarkdown(tag)}**${group.flake ? ', flaky' : ''}, ${escapeMarkdown(sure)}`,
        '',
        ...timelineTable(timeline(group, report)),
        '',
        escapeMarkdown(group.cause),
        '',
        ...(group.quote && group.commit
            ? quoteMarkdown(group.quote, group.commit)
            : []),
        `${names.expected} ${inlineCode(group.expected)}. ${names.received} ${inlineCode(group.received)}.`,
        '',
        ...(group.missing === null
            ? []
            : [`**What is missing:** ${escapeMarkdown(group.missing)}`, '']),
    ];
}

/**
 * Writes the short version for the CI run page, in Markdown. That page strips
 * buttons, so it links to the web page for the prompt.
 * @param report - the parsed report.json
 * @param reportUrl - where the web page is, when it was uploaded
 */
export function summaryText(report: Report, reportUrl?: string): string {
    const { repo, failing_build: build, groups, note, stopped_early } = report;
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
    for (const group of groups) lines.push(...groupMarkdown(group, report));
    if (reportUrl !== undefined) {
        const button = groups.some(({ prompt }) => prompt !== null)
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
