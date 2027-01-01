import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    escapeMarkdown,
    headline,
    htmlPage,
    lineNames,
    lineUrl,
    oldestFirst,
    overview,
    reportErrors,
    summaryText,
    timeline,
    verdictWords,
    when,
    type Build,
    type BuildState,
    type Cell,
    type Report,
    type ReportGroup,
} from './report-page.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'report-page.ts');
const fixtures = path.join(here, 'fixtures', 'report-page');

function sample(name: string): Report {
    return JSON.parse(
        readFileSync(path.join(fixtures, `${name}.json`), 'utf8')
    ) as Report;
}

const ONE = sample('one-cause');
const FOUR = sample('four-causes');
const [cart] = ONE.groups;
const [renamed, outage, unsure, newTest] = FOUR.groups;

const SHA = '0123456789abcdef0123456789abcdef01234567';
const COMMIT = {
    sha: SHA,
    repo: 'example/shop',
    date: '2027-03-01T09:00:00+02:00',
    first_build: null,
    out_of: null,
};

/** Builds 1, 2, 3 and so on with these states. */
function builds(...states: BuildState[]): Build[] {
    return states.map((state, i) => ({
        run_id: 1000 + i,
        number: i + 1,
        created_at: '2027-03-02T09:00:00Z',
        state,
    }));
}

/** Lays out a timeline as short words, such as `passed 1` or `(failed 3)`. */
function stops(group: Partial<ReportGroup>): string[] {
    const { builds: list = [], ...rest } = group;
    const stops = timeline({ ...cart, ...rest, builds: list }, ONE);
    return stops.map(({ kind, label, quiet }) => {
        const words = `${kind} ${label.split(' ').at(-1)}`;
        return quiet ? `(${words})` : words;
    });
}

void describe('the sample reports', () => {
    void it('match the report schema', () => {
        assert.deepEqual(reportErrors(ONE), []);
        assert.deepEqual(reportErrors(FOUR), []);
        assert.deepEqual(reportErrors({ ...ONE, repo: 'example/shop/../..' }), [
            'repo is "example/shop/../..", which does not match ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$.',
        ]);
    });
});

void describe('headline', () => {
    void it('says since when a commit broke the tests, also in its first build', () => {
        const since = 'Cart total: 3 tests fail since build 213';
        assert.equal(headline(cart), since);
        const first = { ...cart, builds: cart.builds.slice(0, 2) };
        assert.equal(headline(first), since);
    });

    void it('names only the build of an event such as an outage', () => {
        assert.equal(headline(outage), 'Gift card: 2 tests fail in build 219');
    });

    void it('names the failing build when no pass was found', () => {
        assert.equal(headline(newTest), 'Wish list: 1 test fails in build 219');
    });

    void it('gives the run id of a build whose number is not known', () => {
        const [run] = builds('failed');
        const group = { ...newTest, builds: [{ ...run, number: null }] };
        assert.equal(headline(group), 'Wish list: 1 test fails in run 1000');
    });

    void it('leaves the letters of a name such as iPhone alone', () => {
        const named = (area: string): string =>
            headline({ ...outage, area }).split(':')[0];
        assert.equal(named('iPhone layout'), 'iPhone layout');
        assert.equal(named('login on iPhone'), 'Login on iPhone');
    });
});

void describe('verdictWords', () => {
    void it('says how sure the analyser is, and its best guess when it is not', () => {
        assert.deepEqual(verdictWords(cart), {
            tag: 'Code change',
            sure: '92% sure',
        });
        assert.deepEqual(verdictWords(unsure), {
            tag: 'Not sure',
            sure: 'best guess: code change, 55%',
        });
        assert.equal(
            verdictWords({ ...unsure, leaning: null }).sure,
            'no best guess'
        );
    });
});

void describe('when', () => {
    void it('gives the time in UTC, with the year only when it is another', () => {
        const date = '2027-03-01T00:30:00+01:00';
        assert.equal(when(date, 2027), '28 Feb, 23:30 UTC');
        assert.equal(when(date, 2028), '28 Feb 2027, 23:30 UTC');
        assert.equal(when(date), '28 Feb 2027, 23:30 UTC');
    });
});

void describe('timeline', () => {
    void it('puts the commit before the first build that has it', () => {
        const states = builds('passed', 'other cause', 'other cause', 'failed');
        const first_failing = 1003;
        assert.deepEqual(
            stops({
                builds: states,
                first_failing,
                commit: { ...COMMIT, first_build: 1002 },
            }),
            [
                'passed 1',
                'other cause 2',
                'commit 01234567',
                'other cause 3',
                'failed 4',
            ]
        );
        // Without that build, it goes before the first failing one.
        assert.deepEqual(
            stops({ builds: states, first_failing, commit: COMMIT }),
            [
                'passed 1',
                'other cause 2',
                'other cause 3',
                'commit 01234567',
                'failed 4',
            ]
        );
    });

    void it('names only the builds where something changes in a long row', () => {
        assert.deepEqual(
            stops({
                builds: builds(
                    'passed',
                    'no result',
                    'failed',
                    'failed',
                    'failed',
                    'failed'
                ),
                first_failing: 1002,
                commit: COMMIT,
            }),
            [
                'passed 1',
                '(no result 2)',
                'commit 01234567',
                'failed 3',
                '(failed 4)',
                '(failed 5)',
                'failed 6',
            ]
        );
    });

    void it('starts with the reason when no pass was found', () => {
        const [start, end] = timeline(newTest, FOUR);
        assert.equal(start.label, 'No pass found');
        assert.deepEqual(start.lines, ['the test is new']);
        assert.equal(end.label, 'Build 219');
    });

    void it('says the commit is a guess when the analyser is not sure', () => {
        const stop = timeline(unsure, FOUR).find((s) => s.kind === 'commit');
        assert.match(stop?.label ?? '', /^Maybe [0-9a-f]{8}$/);
        assert.deepEqual(stop?.lines, [
            '2 Mar, 17:40 UTC',
            'one of 9 new commits',
        ]);
    });
});

/** A group with this many tests, failing since the build with this run id. */
function failingSince(
    run: number,
    tests: number,
    group: Partial<ReportGroup> = {}
): ReportGroup {
    return {
        ...cart,
        tests: Array.from({ length: tests }, (_, i) => `test ${i}`),
        first_failing: run,
        commit: { ...COMMIT, first_build: run },
        ...group,
    };
}

void describe('oldestFirst', () => {
    void it('sorts by the first failing build, then by the number of tests', () => {
        const list = builds('passed', 'failed', 'failed');
        const groups = [
            failingSince(1002, 1, { builds: list }),
            failingSince(1002, 3, { builds: list }),
            failingSince(1001, 2, { builds: list }),
            // Without a last pass, only the failing build is known.
            failingSince(0, 2, { builds: [list[2]], first_failing: null }),
        ];
        const order = oldestFirst(groups).map((group) => groups.indexOf(group));
        assert.deepEqual(order, [2, 1, 3, 0]);
    });
});

/** Writes the cells of a row as words: line in, commit, build, line out. */
function words(cells: Cell[]): string[] {
    return cells.map(({ state, into, out, commit }) =>
        [into, commit ? 'commit' : null, state, out]
            .filter((word) => word !== null)
            .join(' ')
    );
}

/** Lays out the overview of a report with these groups. */
function laidOut(...groups: ReportGroup[]): {
    columns: string[];
    rows: string[][];
} {
    const found = overview({ ...ONE, groups });
    assert.ok(found);
    return {
        columns: found.columns.map(({ build, quiet }) =>
            quiet ? `(${build.number})` : `${build.number}`
        ),
        rows: found.rows.map(({ cells }) => words(cells)),
    };
}

void describe('overview', () => {
    const list = builds('passed', 'other cause', 'failed', 'failed');

    void it('is only for a report with three causes or more', () => {
        assert.equal(overview(ONE), null);
        assert.equal(overview({ ...FOUR, groups: [renamed, outage] }), null);
        const three = overview({ ...FOUR, groups: [renamed, outage, unsure] });
        assert.deepEqual(
            three?.rows.map(({ group }) => group.area),
            ['delivery date', 'order search', 'gift card']
        );
    });

    void it('gives each cause a row in the same columns of builds', () => {
        assert.deepEqual(
            laidOut(
                failingSince(1002, 1, { builds: list }),
                failingSince(1003, 1, {
                    builds: [{ ...list[2], state: 'passed' }, list[3]],
                }),
                failingSince(1003, 1, { builds: list.slice(3), no_pass: 'x' })
            ),
            {
                columns: ['1', '2', '3', '4'],
                rows: [
                    [
                        'passed ok',
                        'ok other cause ok',
                        'bad commit failed bad',
                        'bad failed',
                    ],
                    ['', '', 'passed ok', 'bad commit failed'],
                    ['', '', '', 'commit failed'],
                ],
            }
        );
    });

    void it('puts the commit before the first build that has it', () => {
        const early = { ...COMMIT, first_build: 1001 };
        const group = failingSince(1002, 1, { builds: list, commit: early });
        assert.deepEqual(laidOut(group, group, group).rows[0].slice(0, 3), [
            'passed ok',
            'bad commit other cause bad',
            'bad failed bad',
        ]);
    });

    void it('shows no commit that the analyser is not sure of', () => {
        const group = failingSince(1002, 1, {
            builds: list,
            verdict: 'undetermined',
            commit: { ...COMMIT, first_build: 1001 },
        });
        assert.deepEqual(laidOut(group, group, group).rows[0], [
            'passed ok',
            'ok other cause ok',
            'bad failed bad',
            'bad failed',
        ]);
    });

    void it('draws only the line for a build missing from a timeline', () => {
        const gap = failingSince(1002, 1, {
            builds: list.filter((_, i) => i !== 1),
        });
        const full = failingSince(1002, 1, { builds: list });
        assert.deepEqual(laidOut(gap, full, full).rows[0].slice(0, 3), [
            'passed ok',
            'ok ok',
            'bad commit failed bad',
        ]);
    });

    void it('names only the builds where something changes among many', () => {
        const states: BuildState[] = Array<BuildState>(9).fill('failed');
        const many = builds('passed', ...states);
        const old = failingSince(1001, 1, { builds: many });
        const later = failingSince(1006, 1, {
            builds: [{ ...many[5], state: 'passed' }, ...many.slice(6)],
        });
        assert.deepEqual(laidOut(old, old, later).columns, [
            '1',
            '2',
            '(3)',
            '(4)',
            '(5)',
            '6',
            '7',
            '(8)',
            '(9)',
            '10',
        ]);
        const few = { ...old, builds: many.slice(0, 8) };
        assert.equal(laidOut(few, few, few).columns.join(), '1,2,3,4,5,6,7,8');
    });
});

void describe('lineUrl', () => {
    void it("uses GitHub's anchor for the line on its side of the diff", () => {
        const page = `https://github.com/example/shop/commit/${SHA}#diff-b335630551682c19a781afebcf4d07bf978fb1f8ac04c6bf87428ed5106870f5`;
        const url = (change: 'added' | 'removed'): string | null =>
            lineUrl(COMMIT, 'README.md', { change, line: 12 });
        assert.equal(url('added'), `${page}R12`);
        assert.equal(url('removed'), `${page}L12`);
    });

    void it('gives no link for a commit that is not on GitHub', () => {
        const commit = { ...COMMIT, repo: null };
        const line = { change: 'added', line: 1 } as const;
        assert.equal(lineUrl(commit, 'a.ts', line), null);
    });
});

void describe('lineNames', () => {
    void it('names each line once and says when all of them are gone', () => {
        const line = (change: 'added' | 'removed', n: number) => ({
            change,
            line: n,
            text: 'x',
        });
        assert.equal(lineNames([line('added', 3)]), 'line 3');
        assert.equal(
            lineNames([line('removed', 3), line('added', 3)]),
            'line 3'
        );
        assert.equal(
            lineNames([line('added', 3), line('added', 7)]),
            'lines 3, 7'
        );
        assert.equal(lineNames([line('removed', 3)]), 'line 3, removed');
    });
});

/** Gives what a reader sees of a page: its text, without tags. */
function visible(page: string): string {
    return page
        .replace(/<(style|script|title)>[\s\S]*?<\/\1>/g, '')
        .replace(/<[^>]*>/g, ' ')
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'")
        .replaceAll('&gt;', '>')
        .replaceAll('&lt;', '<')
        .replaceAll('&amp;', '&')
        .replace(/\s+/g, ' ');
}

void describe('htmlPage', () => {
    void it('shows the cause, the line and both values', () => {
        const text = visible(htmlPage(ONE));
        for (const part of [
            'Cart total: 3 tests fail since build 213',
            'Code change 92% sure',
            cart.cause,
            'src/cart/total.ts , line 48',
            cart.quote?.lines[0].text ?? '',
            'Rounds each item. Only the sum should be rounded',
            'The tests expected Total: €59.97',
            'They got Total: €60.00',
            'tests/cart.spec.ts > cart > should add up three items',
        ]) {
            assert.ok(text.includes(part), `${part} is not in: ${text}`);
        }
    });

    void it('gives the prompt to the button and does not show it', () => {
        const page = htmlPage(ONE);
        const prompt = (cart.prompt ?? '').replaceAll("'", '&#39;');
        assert.ok(page.includes(`data-prompt="${prompt}"`));
        assert.doesNotMatch(visible(page), /What to do/);
    });

    void it('has a button only for a cause with a prompt', () => {
        const cards = htmlPage(FOUR).split('<article').slice(1);
        assert.deepEqual(
            cards.map((card) => card.includes('<button')),
            [false, true, false, true]
        );
    });

    void it('tells the story and gives both ways out with their prompts', () => {
        const page = htmlPage({ ...FOUR, groups: [renamed] });
        const text = visible(page);
        for (const part of [
            'App and test disagree 95% sure',
            'What happened:',
            '83c9a638 , 4 Mar, 10:12 UTC',
            `If the change was intended, fix the test ${renamed.ways_out?.intended.text}`,
            `If it wasn't, change the app ${renamed.ways_out?.not_intended.text}`,
        ]) {
            assert.ok(text.includes(part), `${part} is not in: ${text}`);
        }
        assert.equal(page.split('data-prompt="').length, 3);
        assert.doesNotMatch(visible(htmlPage(ONE)), /What happened|If the/);

        const short = summaryText({ ...FOUR, groups: [renamed] }, 'x');
        assert.match(short, /^2\. .*\[83c9a638\]\(.*4 Mar, 10:12 UTC\)$/m);
        assert.match(
            short,
            /\*\*If the change was intended, fix the test:\*\*/
        );
        assert.match(short, /\*\*If it wasn't, change the app:\*\*/);
        assert.match(short, /with a button that copies a prompt/);
    });

    void it('starts with an overview whose rows lead to the cards in order', () => {
        const page = htmlPage(FOUR);
        const [, nav, cards] =
            /<nav class="card overview"([\s\S]*?)<\/nav>([\s\S]*)/.exec(page) ??
            [];
        const rows = [...nav.matchAll(/<a class="row" href="#([^"]*)"/g)];
        const ids = [...cards.matchAll(/<article class="card" id="([^"]*)"/g)];
        assert.equal(rows.length, 4);
        assert.deepEqual(
            rows.map(([, id]) => id),
            ids.map(([, id]) => id)
        );
        const names = [...nav.matchAll(/<b>([^<]*)<\/b>/g)];
        const titles = [...cards.matchAll(/<h2>([^<:]*):/g)];
        assert.deepEqual(
            names.map(([, name]) => name),
            ['Delivery date', 'Order search', 'Gift card', 'Wish list']
        );
        assert.deepEqual(
            titles.map(([, name]) => name),
            names.map(([, name]) => name)
        );
    });

    void it('explains only the marks that the overview has', () => {
        const legend = (report: Report): string =>
            visible(
                /<p class="legend keys">.*<\/p>/.exec(htmlPage(report))![0]
            );
        assert.equal(
            legend(FOUR).trim(),
            'Passed Commit that broke it Failed Failed for another reason No result'
        );
        const groups = [outage, outage, outage];
        assert.equal(legend({ ...FOUR, groups }).trim(), 'Passed Failed');
    });

    void it('has no overview for one or two causes', () => {
        for (const report of [ONE, { ...FOUR, groups: [renamed, outage] }]) {
            assert.doesNotMatch(htmlPage(report), /What broke when/);
        }
    });

    void it('says what is missing only when the analyser is not sure', () => {
        const page = visible(htmlPage(FOUR));
        assert.equal(page.split('What is missing:').length, 2);
        assert.ok(page.includes(unsure.missing ?? ''));
    });

    void it('marks quoted lines only when one was removed', () => {
        assert.ok(visible(htmlPage(FOUR)).includes('- <Button type="submit">'));
        assert.doesNotMatch(visible(htmlPage(ONE)), /\+ return items/);
    });

    void it('links to the list of reports only on a site', () => {
        assert.doesNotMatch(htmlPage(ONE), /All failed builds/);
        assert.match(
            htmlPage(ONE, 'index.html'),
            /<a href="index\.html">All failed builds<\/a>/
        );
    });

    void it('asks search engines to leave it out', () => {
        assert.match(htmlPage(ONE), /<meta name="robots" content="noindex">/);
    });

    void it('notes a build that stopped early and one with no failing test', () => {
        assert.ok(
            visible(htmlPage(FOUR)).includes(
                'This build stopped early: 96 of 120 tests ran.'
            )
        );
        const report = { ...ONE, groups: [], note: 'The app did not start.' };
        assert.match(
            visible(htmlPage(report)),
            /Build 219 failed outside the tests The app did not start\./
        );
    });

    void it('runs only its own script and style and loads nothing', () => {
        const page = htmlPage(FOUR);
        for (const name of ['style', 'script']) {
            const inner = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(
                page
            );
            const hash = createHash('sha256')
                .update(inner?.[1] ?? '')
                .digest('base64');
            assert.ok(page.includes(`${name}-src &#39;sha256-${hash}&#39;`));
        }
        assert.match(page, /default-src &#39;none&#39;/);
        assert.doesNotMatch(page, / (src|style|onclick)=/);
        for (const [, url] of page.matchAll(/href="([^"]*)"/g)) {
            assert.match(
                url,
                /^(https:\/\/github\.com\/example\/shop\/|#cause-\d$)/
            );
        }
    });

    void it('shows odd text as it is written', () => {
        const odd = '</dd><script>alert("1")</script> & \'x\'';
        const page = htmlPage({
            ...ONE,
            groups: [
                {
                    ...cart,
                    area: odd,
                    tests: [odd],
                    cause: odd,
                    expected: odd,
                    received: odd,
                    prompt: odd,
                    quote: {
                        file: odd,
                        lines: [{ change: 'added', line: 1, text: odd }],
                        note: odd,
                    },
                },
            ],
        });
        assert.equal(page.match(/<script/g)?.length, 1);
        assert.equal(visible(page).split(odd).length - 1, 8);
    });

    void it('shows an odd name as it is written in the overview', () => {
        const odd = '"><script>alert(1)</script>';
        const group = { ...cart, area: odd };
        const page = htmlPage({ ...ONE, groups: [group, group, group] });
        assert.equal(page.match(/<script/g)?.length, 1);
        assert.equal(visible(page).split(odd).length - 1, 6);
    });
});

void describe('summaryText', () => {
    void it('shows the timeline, the line and a link to the full report', () => {
        const run = (id: number): string =>
            `https://github.com/example/shop/actions/runs/${id}`;
        const commit = `https://github.com/example/shop/commit/${cart.commit?.sha}`;
        const anchor = createHash('sha256')
            .update('src/cart/total.ts')
            .digest('hex');
        assert.equal(
            summaryText(ONE, `${run(1)}/artifacts/2`),
            [
                `## Why [build 219](${run(7000000219)}) failed`,
                '',
                '### Cart total\\: 3 tests fail since build 213',
                '',
                '**Code change**, 92\\% sure',
                '',
                '| 🟢 | 🔶 | 🔴 | 🔴🔴🔴🔴🔴 | 🔴 |',
                '| :-: | :-: | :-: | :-: | :-: |',
                `| [Build 212](${run(7000000212)}) | [Commit ${cart.commit?.sha.slice(0, 8)}](${commit}) | [Build 213](${run(7000000213)}) | 5 builds | [Build 219](${run(7000000219)}) |`,
                '| passed | 1 Mar\\, 13\\:05 UTC<br>one of 6 new commits | failed | failed | failed |',
                '',
                escapeMarkdown(cart.cause),
                '',
                escapeMarkdown(cart.browsers ?? ''),
                '',
                `[\`src/cart/total.ts\`, line 48](${commit}#diff-${anchor}R48)`,
                '',
                '```',
                cart.quote?.lines[0].text,
                '```',
                '',
                'Rounds each item\\. Only the sum should be rounded',
                '',
                'The tests expected `Total: €59.97`. They got `Total: €60.00`.',
                '',
                `**[Open the full report](${run(1)}/artifacts/2)**, with a button that copies a prompt for the fix`,
                '',
            ].join('\n')
        );
    });

    void it('gives several causes one table and folds their details', () => {
        const run = (n: number): string =>
            `(https://github.com/example/shop/actions/runs/${7000000000 + n})`;
        const text = summaryText(FOUR);
        const lines = text.split('\n');
        const start = lines.findIndex((line) => line.startsWith('| What'));
        assert.deepEqual(lines.slice(start, start + 8), [
            `| What broke | [Build&nbsp;212]${run(212)} | [213]${run(213)} | [214]${run(214)} | [215]${run(215)} | [216]${run(216)} | [217]${run(217)} | [218]${run(218)} | [219]${run(219)} | Why |`,
            '| :-- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-- |',
            '| Delivery date, 1&nbsp;test | 🟢 | ⚪ | 🟠 | 🔴 | 🔴 | 🔴 | 🔴 | 🔴 | Not sure |',
            `| Order search, 1&nbsp;test |  |  |  |  | 🟢 | 🟠 | 🔴 | 🔴 | App and test disagree since [83c9a638](https://github.com/example/shop/commit/${renamed.commit?.sha}) |`,
            '| Gift card, 2&nbsp;tests |  |  |  |  |  |  | 🟢 | 🔴 | Infra problem |',
            '| Wish list, 1&nbsp;test |  |  |  |  |  |  |  | 🔴 | Test script problem |',
            '',
            '🟠 failed for another reason, ⚪ no result',
        ]);
        assert.deepEqual(
            [...text.matchAll(/<summary><b>(.*)<\/b><\/summary>\n\n/g)].map(
                ([, title]) => title
            ),
            [
                'Delivery date: 1 test fails since build 215',
                'Order search: 1 test fails since build 218',
                'Gift card: 2 tests fail in build 219',
                'Wish list: 1 test fails in build 219',
            ]
        );
        assert.equal(text.match(/^<\/details>$/gm)?.length, 4);
        assert.doesNotMatch(text, /^###/m);
    });

    void it('gives builds in which nothing changes one column', () => {
        const states: BuildState[] = Array<BuildState>(9).fill('failed');
        const group = failingSince(1001, 1, {
            builds: builds('passed', ...states),
        });
        const text = summaryText({ ...ONE, groups: [group, group, group] });
        assert.match(text, /\| \[2\]\S+ \| 7&nbsp;builds \| \[10\]\S+ \|/);
        assert.match(text, /\| 🟢 \| 🔴 \| 🔴🔴🔴🔴🔴🔴🔴 \| 🔴 \|/);
    });

    void it('keeps an odd name from adding markup to a folded title', () => {
        const group = { ...cart, area: 'a\n\n<img src=x> [b](https://c)' };
        const text = summaryText({ ...ONE, groups: [group, group, group] });
        assert.equal(
            /<summary>.*/.exec(text)?.[0],
            '<summary><b>A &lt;img src=x&gt; [b](https://c): 3 tests fail since build 213</b></summary>'
        );
    });

    void it('shows a removed line beside the added one as a diff', () => {
        const text = summaryText({ ...FOUR, groups: [renamed] });
        assert.ok(
            text.includes(
                '```diff\n- <Button type="submit">Search</Button>\n+ <Button type="submit">Find orders</Button>\n```'
            )
        );
    });

    void it('leaves the button out where no cause has a prompt', () => {
        const text = summaryText(
            { ...FOUR, groups: [outage] },
            'https://github.com/example/shop/actions/runs/1/artifacts/2'
        );
        assert.match(text, /\*\*\[Open the full report\]\([^)]*\)\*\*\n$/);
        assert.doesNotMatch(
            summaryText({ ...FOUR, groups: [outage] }),
            /full report/
        );
    });

    void it('fences text that has backticks of its own', () => {
        const text = summaryText({
            ...ONE,
            groups: [
                {
                    ...cart,
                    expected: '`a`',
                    quote: {
                        file: 'a.md',
                        lines: [{ change: 'added', line: 1, text: '```' }],
                        note: 'x',
                    },
                },
            ],
        });
        assert.ok(text.includes('\n````\n```\n````\n'));
        assert.ok(text.includes('The tests expected `` `a` ``.'));
    });
});

void describe('escapeMarkdown', () => {
    void it('leaves no mark, tag, link or line break to Markdown', () => {
        assert.equal(
            escapeMarkdown('a |\n<b> [x](https://y)'),
            'a \\| \\<b\\> \\[x\\]\\(https\\:\\/\\/y\\)'
        );
    });
});

void describe('report-page command line', () => {
    function run(...args: string[]): { status: number | null; output: string } {
        const result = spawnSync(process.execPath, [script, ...args], {
            encoding: 'utf8',
        });
        return {
            status: result.status,
            output: result.stdout + result.stderr,
        };
    }

    void it('writes the page and the run-page text', () => {
        const root = mkdtempSync(path.join(tmpdir(), 'report-page-'));
        const html = path.join(root, 'report.html');
        const summary = path.join(root, 'summary.md');
        const url =
            'https://github.com/example/shop/actions/runs/1/artifacts/2';
        const result = run(
            path.join(fixtures, 'one-cause.json'),
            ...['--html', html, '--summary', summary, '--report-url', url]
        );
        const written = [html, summary].map((file) =>
            readFileSync(file, 'utf8')
        );
        rmSync(root, { recursive: true, force: true });
        assert.equal(result.status, 0, result.output);
        assert.deepEqual(written, [htmlPage(ONE), summaryText(ONE, url)]);
    });

    void it('exits 1 for a report that breaks its schema', () => {
        const root = mkdtempSync(path.join(tmpdir(), 'report-page-'));
        const file = path.join(root, 'report.json');
        writeFileSync(file, JSON.stringify({ ...ONE, extra: 1 }));
        const html = path.join(root, 'report.html');
        const result = run(file, '--html', html);
        rmSync(root, { recursive: true, force: true });
        assert.equal(result.status, 1);
        assert.match(result.output, /- extra is not a known field\./);
    });

    void it('exits 2 without a file to write, a report or a GitHub address', () => {
        const report = path.join(fixtures, 'one-cause.json');
        const out = path.join(tmpdir(), 'never-written.md');
        for (const args of [
            [report],
            ['--html', out],
            [path.join(fixtures, 'none.json'), '--html', out],
            [report, '--summary', out, '--report-url', 'https://a.example/'],
            [report, '--summary'],
        ]) {
            assert.equal(run(...args).status, 2, args.join(' '));
        }
    });
});
