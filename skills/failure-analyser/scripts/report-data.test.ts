import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    browsersNote,
    changedLines,
    findLines,
    promptText,
    readHistory,
    stateOf,
    textErrors,
    type Answer,
    type AnswerGroup,
    type ReportText,
    type TextGroup,
    type TextStep,
} from './report-data.ts';
import type { QuotedLine, Report, ReportGroup } from './report-page.ts';

const script = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'report-data.ts'
);
const SHA = '0123456789abcdef0123456789abcdef01234567';

const answered: AnswerGroup = {
    tests: ['tests/cart.spec.ts > should add up'],
    verdict: 'code change',
    commit: SHA,
    confidence: 0.9,
    leaning: null,
    last_passed: { run_id: 1 },
    first_failing: { run_id: 3 },
    commits_since_last_pass: 2,
    flake: false,
};

const words: TextGroup = {
    area: 'cart total',
    cause: 'The cart rounds each price.',
    quote: {
        file: 'src/total.ts',
        lines: [{ change: 'added', text: 'return sum(items.map(round));' }],
        note: 'Rounds each item',
    },
    expected: '€59.97',
    received: '€60.00',
    no_pass: null,
    missing: null,
    story: null,
    fix: 'Round the sum once.',
    if_intended: null,
    if_not: null,
};

function answerOf(...groups: AnswerGroup[]): Answer {
    return { failing_build: 4, stopped_early: [], groups };
}

function textOf(...groups: TextGroup[]): ReportText {
    return { note: null, groups };
}

void describe('browsersNote', () => {
    void it('says where the tests of a group fail and pass', () => {
        const webkit = { fails: ['webkit'], passes: ['chromium', 'firefox'] };
        const both = { fails: ['webkit', 'firefox'], passes: ['chromium'] };
        assert.equal(
            browsersNote([webkit]),
            'Fails in webkit, passes in chromium and firefox.'
        );
        assert.equal(
            browsersNote([webkit, both]),
            'Fails in webkit and firefox, passes in chromium.'
        );
        assert.equal(
            browsersNote([{ fails: ['webkit'], passes: [] }]),
            'Fails in webkit.'
        );
    });
});

void describe('textErrors', () => {
    void it('accepts texts that fit the answer', () => {
        assert.deepEqual(textErrors(textOf(words), answerOf(answered)), []);
        const none: ReportText = { note: 'The build failed.', groups: [] };
        assert.deepEqual(textErrors(none, answerOf()), []);
    });

    void it('needs one entry per group', () => {
        assert.deepEqual(
            textErrors(textOf(words), answerOf(answered, answered)),
            [
                'groups has 1 entries for the 2 groups of answer.json; give each group one, in the same order.',
            ]
        );
    });

    void it('names each field that is set or null when it should not be', () => {
        const unsure: AnswerGroup = {
            ...answered,
            verdict: 'undetermined',
            commit: null,
            last_passed: null,
        };
        assert.deepEqual(textErrors(textOf(words), answerOf(unsure)), [
            'groups[0].no_pass is null; write it, because last_passed is null.',
            'groups[0].missing is null; write it, because the verdict is undetermined.',
            'groups[0].quote is set; it is only for a group that names a commit.',
        ]);
        const text = { note: 'x', groups: [{ ...words, fix: null }] };
        assert.deepEqual(textErrors(text, answerOf(answered)), [
            'note is set; it is only for when the build has no groups.',
            'groups[0].fix is null; write it, because the verdict is a code change or a test script problem.',
        ]);
    });

    void it('allows a fix for an undetermined group and refuses one for infra', () => {
        const text = { ...words, quote: null };
        const no = { ...answered, commit: null };
        const unsure = { ...no, verdict: 'undetermined' };
        for (const fix of ['x', null]) {
            const told = textOf({ ...text, missing: 'x', fix });
            assert.deepEqual(textErrors(told, answerOf(unsure)), []);
        }
        const infra = { ...no, verdict: 'infra problem' };
        assert.deepEqual(textErrors(textOf(text), answerOf(infra)), [
            'groups[0].fix is set; it is only for when the verdict is a code change or a test script problem.',
        ]);
    });

    void it('allows a quote for the commit of a leaning', () => {
        const leaning = { verdict: 'code change', commit: SHA };
        const unsure: AnswerGroup = {
            ...answered,
            verdict: 'undetermined',
            commit: null,
            leaning,
        };
        const text = { ...words, missing: 'x', fix: null };
        assert.deepEqual(textErrors(textOf(text), answerOf(unsure)), []);
    });

    void it('wants a story and both ways out exactly when app and test disagree', () => {
        const both: AnswerGroup = {
            ...answered,
            verdict: 'app and test disagree',
        };
        const reason = 'the verdict is app and test disagree';
        assert.deepEqual(textErrors(textOf(words), answerOf(both)), [
            'groups[0].fix is set; it is only for when the verdict is a code change or a test script problem.',
            `groups[0].story is null; write it, because ${reason}.`,
            `groups[0].if_intended is null; write it, because ${reason}.`,
            `groups[0].if_not is null; write it, because ${reason}.`,
        ]);
        const told = {
            ...words,
            fix: null,
            story: [{ commit: SHA, text: 'x' }],
            if_intended: 'x',
            if_not: 'x',
        };
        assert.deepEqual(textErrors(textOf(told), answerOf(both)), []);
        assert.equal(textErrors(textOf(told), answerOf(answered)).length, 4);
    });

    void it('refuses the word test in an area', () => {
        const text = textOf({ ...words, area: 'cart tests' });
        assert.deepEqual(textErrors(text, answerOf(answered)), [
            'groups[0].area is "cart tests"; leave out the word test, which the report adds.',
        ]);
    });
});

void describe('changedLines', () => {
    void it('numbers added lines after the commit and removed ones before it', () => {
        const diff = [
            'diff --git a/a.sql b/a.sql',
            'index 1111111..2222222 100644',
            '--- a/a.sql',
            '+++ b/a.sql',
            '@@ -3 +3,2 @@ create table',
            '--- old note',
            '+++ new note',
            '+  id int',
            '@@ -10,2 +11,0 @@',
            '-gone',
            '-gone too',
            '\\ No newline at end of file',
            'diff --git a/b.sql b/b.sql',
            '--- a/b.sql',
            '+++ b/b.sql',
            '@@ -0,0 +1 @@',
            '+first',
            '',
        ].join('\n');
        assert.deepEqual(changedLines(diff), [
            { change: 'removed', line: 3, text: '-- old note' },
            { change: 'added', line: 3, text: '++ new note' },
            { change: 'added', line: 4, text: '  id int' },
            { change: 'removed', line: 10, text: 'gone' },
            { change: 'removed', line: 11, text: 'gone too' },
            { change: 'added', line: 1, text: 'first' },
        ]);
    });
});

void describe('findLines', () => {
    const added = (line: number, text: string): QuotedLine => ({
        change: 'added',
        line,
        text,
    });
    const changed: QuotedLine[] = [
        { change: 'removed', line: 7, text: '\tif (a) {' },
        added(7, '\tif (a  &&  b) {'),
        added(8, '\t\treturn;'),
        added(20, '\t\treturn;'),
    ];

    void it("gives git's own text and number, without the common indent", () => {
        const wanted = [
            { change: 'added', text: 'return;', line: 8 },
            { change: 'added', text: 'if (a && b) {' },
        ] as const;
        assert.deepEqual(findLines([...wanted], changed), {
            lines: [added(7, 'if (a  &&  b) {'), added(8, '    return;')],
            errors: [],
        });
    });

    void it('refuses a line that is not there, and says what is', () => {
        const errors = (
            change: 'added' | 'removed',
            text: string,
            line?: number
        ): string[] => findLines([{ change, text, line }], changed).errors;
        assert.deepEqual(errors('added', 'if (a || b) {'), [
            `"if (a || b) {" isn't a line the commit changes in that file; copy one whole line from its diff.`,
        ]);
        assert.deepEqual(errors('added', 'if (a) {'), [
            `"if (a) {" isn't added; the commit has it as removed on line 7.`,
        ]);
        assert.deepEqual(errors('added', 'return;', 9), [
            `"return;" isn't added on line 9; the commit has it as added on line 8, added on line 20.`,
        ]);
        assert.deepEqual(errors('added', 'return;'), [
            '"return;" is added on lines 8, 20; give the "line" you mean.',
        ]);
    });

    void it('cuts a very long line', () => {
        const long = 'x'.repeat(500);
        const { lines } = findLines(
            [{ change: 'added', text: long }],
            [added(1, long)]
        );
        assert.equal(lines[0].text, `${'x'.repeat(240)}…`);
    });
});

void describe('readHistory', () => {
    void it('gives the runs from old to new, with a number when there is one', () => {
        const text = `12\t2027-03-02T09:00:00Z\tfailure\t${SHA}\t8\n11\t2027-03-01T09:00:00Z\tsuccess\t${SHA}\n`;
        assert.deepEqual(readHistory(text), [
            {
                run_id: 11,
                created_at: '2027-03-01T09:00:00Z',
                sha: SHA,
                number: null,
            },
            {
                run_id: 12,
                created_at: '2027-03-02T09:00:00Z',
                sha: SHA,
                number: 8,
            },
        ]);
    });
});

void describe('stateOf', () => {
    void it('lets one failure win, then one pass', () => {
        assert.equal(stateOf(['passed', 'failed: x', 'absent']), 'failed');
        assert.equal(stateOf(['absent', 'flaky']), 'passed');
        assert.equal(stateOf(['skipped', 'interrupted']), 'no result');
        assert.equal(stateOf([]), 'no result');
    });
});

void describe('promptText', () => {
    const group: ReportGroup = {
        area: 'cart total',
        tests: ['a', 'b'],
        verdict: 'code change',
        confidence: 0.9,
        flake: false,
        leaning: null,
        cause: 'The cart rounds each price.',
        commit: {
            sha: SHA,
            repo: 'example/shop',
            date: '2027-03-01T09:00:00Z',
            first_build: 3,
            out_of: 2,
        },
        quote: {
            file: 'src/total.ts',
            lines: [
                { change: 'removed', line: 3, text: 'OLD LINE' },
                { change: 'added', line: 4, text: 'NEW LINE' },
            ],
            note: 'Rounds each item',
        },
        expected: 'EXPECTED',
        received: 'RECEIVED',
        builds: [{ run_id: 3, number: 41, created_at: null, state: 'failed' }],
        first_failing: 3,
        no_pass: null,
        missing: null,
        prompt: null,
    };

    void it('names what fails, the commit, the line and what to do', () => {
        assert.equal(
            promptText(group, 'example/shop', 'Round once.', [
                'tests/a.spec.ts',
            ]),
            [
                'Cart total: 2 tests fail since build 41 in the CI of example/shop. Please fix the cause.',
                'Commit 01234567 broke them: see line 4 of src/total.ts, which it added. The cart rounds each price.',
                'What to do: Round once.',
                'Check this against the code before you change anything. Then run tests/a.spec.ts to verify the fix.',
            ].join('\n\n')
        );
    });

    void it('says whether the change was intended when there are two ways out', () => {
        const ask = (intended: boolean): string =>
            promptText(group, 'example/shop', 'x', ['a'], intended);
        assert.match(
            ask(true),
            /The change to the app was intended, so please update the tests .*\n\nCommit 01234567 changed the app: see line 4/
        );
        assert.match(
            ask(false),
            /The change to the app wasn't intended, so please change the app\.\n/
        );
    });

    void it('says where the code of an app in another repo is', () => {
        assert.match(
            promptText(group, 'example/tests', 'x', ['a']),
            /in the CI of example\/tests\. The app's code is in example\/shop\. Please/
        );
    });

    void it('blames no commit when the verdict is undetermined', () => {
        const prompt = promptText(
            { ...group, verdict: 'undetermined' },
            'example/shop',
            'x',
            ['a']
        );
        assert.match(prompt, /It isn't certain which change caused this/);
        assert.doesNotMatch(prompt, /Commit|Please fix the cause/);
    });

    void it('names no commit for a problem in the test data', () => {
        const alone = { ...group, tests: ['a'], commit: null, quote: null };
        assert.match(
            promptText(alone, 'example/shop', 'x', ['a']),
            /^Cart total: 1 test fails .*\n\nThe cart rounds each price\.\n\n/
        );
    });

    void it('names at most eight spec files', () => {
        const run = (count: number): string | undefined =>
            /Then run (.*) to verify/.exec(
                promptText(
                    group,
                    'example/shop',
                    'x',
                    Array.from({ length: count }, (_, i) => `${i + 1}`)
                )
            )?.[1];
        assert.equal(run(3), '1, 2 and 3');
        assert.equal(run(8), '1, 2, 3, 4, 5, 6, 7 and 8');
        assert.equal(run(10), '1, 2, 3, 4, 5, 6, 7, 8 and 2 more spec files');
    });
});

/** A Playwright report whose tests, by title, passed or failed. */
function playwright(results: Record<string, 'passed' | 'failed'>): unknown {
    return {
        config: { rootDir: '/w/e2e/tests', configFile: '/w/e2e/playwright.ts' },
        suites: [
            {
                title: 'cart.spec.ts',
                specs: Object.entries(results).map(([title, status]) => ({
                    title,
                    file: 'cart.spec.ts',
                    tests: [
                        {
                            status:
                                status === 'passed' ? 'expected' : 'unexpected',
                            results: [
                                { status, error: { message: 'Error: 60.00' } },
                            ],
                        },
                    ],
                })),
            },
        ],
    };
}

void describe('report-data command line', () => {
    let root: string;
    const commits: Record<string, string> = {};

    function git(...args: string[]): string {
        const run = spawnSync(
            'git',
            [
                ...['-C', path.join(root, 'repos', 'tests')],
                ...['-c', 'user.name=Test', '-c', 'user.email=t@example.com'],
                ...args,
            ],
            {
                encoding: 'utf8',
                env: {
                    ...process.env,
                    GIT_COMMITTER_DATE: '2027-03-01T10:00:00+01:00',
                },
            }
        );
        assert.equal(run.status, 0, run.stderr);
        return run.stdout.trim();
    }

    function write(file: string, value: unknown): void {
        const target = path.join(root, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(
            target,
            typeof value === 'string' ? value : JSON.stringify(value)
        );
    }

    function commit(name: string, file: string, text: string): void {
        write(`repos/tests/${file}`, text);
        git('add', '-A');
        git('commit', '-q', '--no-gpg-sign', '-m', name);
        commits[name] = git('rev-parse', 'HEAD');
    }

    function run(): { status: number | null; output: string } {
        const result = spawnSync(
            process.execPath,
            [script, root, '--repo', 'example/shop'],
            { encoding: 'utf8' }
        );
        return {
            status: result.status,
            output: result.stdout + result.stderr,
        };
    }

    /** Runs the script on these texts and gives the errors it lists. */
    function errorsFor(text: Partial<TextGroup>): string[] {
        write('report-text.json', textOf({ ...words, ...text }));
        const { status, output } = run();
        assert.equal(status, 1, output);
        return output.split('\n').filter((line) => line.startsWith('- '));
    }

    // Build 1 passes, build 2 fails while the database is down, and builds 3
    // and 4 fail because of the commit "round".
    before(() => {
        root = mkdtempSync(path.join(tmpdir(), 'report-data-'));
        mkdirSync(path.join(root, 'repos', 'tests'), { recursive: true });
        git('init', '-q', '-b', 'main');
        git('remote', 'add', 'origin', 'https://github.com/example/shop.git');
        commit('start', 'src/total.ts', 'function total() {\n\treturn 1;\n}\n');
        commit('note', 'README.md', 'A shop.\n');
        commit(
            'round',
            'src/total.ts',
            'function total() {\n\treturn sum(items.map(round));\n}\n'
        );
        commit('later', 'README.md', 'A good shop.\n');

        const heads = ['start', 'note', 'round', 'later'];
        const results = [
            { 'should add up': 'passed', other: 'passed' },
            { 'should add up': 'failed', other: 'failed' },
            { 'should add up': 'failed', other: 'passed' },
            { 'should add up': 'failed', other: 'passed' },
        ] as const;
        heads.forEach((head, i) => {
            const artifact =
                i === 3
                    ? 'evidence/failing/evidence-run-1'
                    : `evidence/history/${i + 1}`;
            write(
                `${artifact}/json-report/results.json`,
                playwright(results[i])
            );
            write(`${artifact}/why-is-my-test-red-build.json`, {
                app_sha: commits[head],
            });
        });
        write(
            'history.tsv',
            heads
                .slice(0, 3)
                .map(
                    (head, i) =>
                        `${i + 1}\t2027-03-0${i + 1}T12:00:00Z\tfailure\t${commits[head]}\t${i + 41}\n`
                )
                .reverse()
                .join('')
        );
        write('run-failing.json', {
            databaseId: 4,
            headSha: commits.later,
            createdAt: '2027-03-04T12:00:00Z',
            number: 44,
        });
        write('test-root.txt', 'e2e/\n');
        const build = (run_id: number, head: string): unknown => ({
            run_id,
            ohrm_sha: commits[head],
            test_sha: commits[head],
        });
        write('answer.json', {
            schema_version: 2,
            failing_build: 4,
            stopped_early: [{ run: 1, tests_ran: 2, tests_total: 5 }],
            groups: [
                {
                    ...answered,
                    commit: commits.round,
                    last_passed: build(1, 'start'),
                    first_failing: build(3, 'round'),
                    explanation: 'x',
                    evidence: ['x'],
                },
            ],
        });
    });

    after(() => rmSync(root, { recursive: true, force: true }));

    void it('writes the report with what git and the builds show', () => {
        write('report-text.json', textOf(words));
        const { status, output } = run();
        assert.equal(status, 0, output);
        assert.equal(
            output,
            'Wrote report.json.\nCart total: 1 test fails since build 43 (4 builds, src/total.ts:2)\n'
        );
        const report = JSON.parse(
            readFileSync(path.join(root, 'report.json'), 'utf8')
        ) as Report;
        assert.equal(
            report.stopped_early,
            'This build stopped early: 2 of 5 tests ran.'
        );
        assert.deepEqual(report.failing_build, {
            run_id: 4,
            number: 44,
            created_at: '2027-03-04T12:00:00Z',
            state: 'failed',
        });
        const [group] = report.groups;
        assert.deepEqual(
            group.builds.map(({ number, state }) => [number, state]),
            [
                [41, 'passed'],
                [42, 'other cause'],
                [43, 'failed'],
                [44, 'failed'],
            ]
        );
        assert.deepEqual(group.commit, {
            sha: commits.round,
            repo: 'example/shop',
            date: '2027-03-01T10:00:00+01:00',
            first_build: 3,
            out_of: 2,
        });
        assert.deepEqual(group.quote, {
            file: 'src/total.ts',
            lines: [
                {
                    change: 'added',
                    line: 2,
                    text: 'return sum(items.map(round));',
                },
            ],
            note: 'Rounds each item',
        });
        assert.match(
            group.prompt ?? '',
            /Then run e2e\/tests\/cart\.spec\.ts to verify the fix\.$/
        );
    });

    void it('tells the story with dates from git and gives both ways out', () => {
        const file = path.join(root, 'answer.json');
        const before = readFileSync(file, 'utf8');
        const answer = JSON.parse(before) as Answer;
        answer.groups[0].verdict = 'app and test disagree';
        write('answer.json', answer);
        const step = (commit: string | null): TextStep => ({
            commit,
            text: 'A step.',
        });
        const told = (...story: TextStep[]): Partial<TextGroup> => ({
            story,
            fix: null,
            if_intended: 'Expect 60.',
            if_not: 'Round once.',
        });
        const { start, note, round } = commits;
        const short = (sha: string): string => sha.slice(0, 8);
        assert.deepEqual(errorsFor(told(step(round), step(note))), [
            `- groups[0].story[1].commit ${short(note)} came before ${short(round)}, which an earlier step names; tell the steps in order.`,
        ]);
        assert.deepEqual(errorsFor(told(step(SHA), step(start))), [
            `- groups[0].story[0].commit 01234567 isn't in the code the failing build ran.`,
            `- groups[0].story has no step for commit ${short(round)}, which the group names.`,
        ]);
        write(
            'report-text.json',
            textOf({ ...words, ...told(step(start), step(round), step(null)) })
        );
        const { status, output } = run();
        write('answer.json', before);
        assert.equal(status, 0, output);
        const report = JSON.parse(
            readFileSync(path.join(root, 'report.json'), 'utf8')
        ) as Report;
        const [group] = report.groups;
        assert.deepEqual(group.story?.slice(1), [
            {
                text: 'A step.',
                commit: {
                    sha: round,
                    repo: 'example/shop',
                    date: '2027-03-01T10:00:00+01:00',
                },
            },
            { text: 'A step.', commit: null },
        ]);
        assert.equal(group.prompt, null);
        assert.match(group.ways_out?.intended.prompt ?? '', /Expect 60\./);
        assert.match(group.ways_out?.not_intended.prompt ?? '', /Round once\./);
    });

    void it('reads every part of an earlier build of a split suite', () => {
        const build = path.join(root, 'evidence/history/2');
        const whole = path.join(root, 'whole');
        renameSync(build, whole);
        const at = 'evidence/history/2/evidence-run';
        write(`${at}-1/json-report/results.json`, playwright({}));
        cpSync(whole, path.join(root, `${at}-2`), { recursive: true });
        write('report-text.json', textOf(words));
        const { status, output } = run();
        rmSync(build, { recursive: true });
        renameSync(whole, build);
        assert.equal(status, 0, output);
        const report = JSON.parse(
            readFileSync(path.join(root, 'report.json'), 'utf8')
        ) as Report;
        assert.deepEqual(
            report.groups[0].builds.map(({ state }) => state),
            ['passed', 'other cause', 'failed', 'failed']
        );
    });

    void it('leaves out a build on another line of history', () => {
        const artifact = 'evidence/history/2/why-is-my-test-red-build.json';
        write(artifact, { app_sha: SHA });
        write('report-text.json', textOf(words));
        const { output } = run();
        write(artifact, { app_sha: commits.note });
        assert.match(output, /since build 43 \(3 builds/);
    });

    void it('refuses a quote that git does not bear out', () => {
        const quote = (file: string, text: string): TextGroup['quote'] => ({
            file,
            lines: [{ change: 'added', text }],
            note: 'x',
        });
        rmSync(path.join(root, 'report.json'), { force: true });
        assert.deepEqual(errorsFor({ quote: quote('src/total.ts', 'a()') }), [
            `- groups[0].quote.lines: "a()" isn't a line the commit changes in that file; copy one whole line from its diff.`,
        ]);
        const short = commits.round.slice(0, 8);
        assert.deepEqual(errorsFor({ quote: quote('README.md', 'A shop.') }), [
            `- groups[0].quote.file is "README.md", where commit ${short} changes no line; it changes src/total.ts.`,
        ]);
        assert.deepEqual(errorsFor({ quote: null }), [
            `- groups[0].quote is null; quote the line of commit ${short} that broke the tests.`,
        ]);
        assert.equal(existsSync(path.join(root, 'report.json')), false);
    });

    void it('refuses texts over their limits', () => {
        assert.deepEqual(errorsFor({ cause: 'x'.repeat(301) }), [
            '- groups[0].cause has 301 characters, more than 300.',
        ]);
    });

    void it('exits 2 with a usage line without a repo', () => {
        const result = spawnSync(process.execPath, [script, root], {
            encoding: 'utf8',
        });
        assert.equal(result.status, 2);
        assert.match(result.stderr, /^Usage: /);
    });
});
