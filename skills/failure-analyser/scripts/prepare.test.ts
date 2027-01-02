import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
} from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { answerErrors } from './check-answer.ts';
import { defaultTestPaths, newest, prepare } from './prepare.ts';
import { reportErrors } from './report-page.ts';
import {
    htmlReport,
    jsonReport,
    Repo,
    serve,
    zip,
    type MadeRun,
    type MadeTest,
} from './test-build.ts';

const REPO = 'ann/shop';
const root = mkdtempSync(path.join(tmpdir(), 'prepare-'));
const servers: Server[] = [];
after(() => {
    servers.forEach((server) => server.close());
    rmSync(root, { recursive: true, force: true });
});

const SPEC = `test.describe('cart', () => {
  test('adds up', async () => {});
  test('shows the total', async () => {
    expect(total()).toBe(3);
  });
});
`;
const START = {
    'playwright.config.ts': '',
    'tests/shop.spec.ts': SPEC,
    'app/cart.js': 'export const total = () => 3;\n',
};
const TOTAL = 'tests/shop.spec.ts > cart > shows the total';

let made = 0;
/** Makes a repo with a first commit, and a way to prepare one of its builds. */
function shop() {
    const base = path.join(root, String(++made));
    const repo = new Repo(path.join(base, `${REPO}.git`));
    const first = repo.commit('Start', START);
    const folder = path.join(base, 'work');
    const read = (name: string): string =>
        readFileSync(path.join(folder, name), 'utf8');
    return {
        repo,
        first,
        folder,
        read,
        json: (name: string) => JSON.parse(read(name)),
        async prepare(builds: MadeRun[], run: number, sha = '', size = 10) {
            const { api, server, asked } = await serve(REPO, builds, size);
            servers.push(server);
            const explain = await prepare({
                folder,
                repo: REPO,
                run,
                token: 'made-up',
                api,
                server: `file://${base}`,
                current: { run: sha ? run : 0, sha },
                pause: 1,
            });
            return { explain, asked };
        },
    };
}

const html = (tests: MadeTest[], more = {}) =>
    zip({ 'index.html': htmlReport(tests), ...more });
const passed: MadeTest[] = [{ title: 'adds up' }, { title: 'shows the total' }];
const failed: MadeTest[] = [
    { title: 'adds up' },
    { title: 'shows the total', error: 'Error: expected 3, got 4' },
];
const report = (tests: MadeTest[], more = {}) => ({
    name: 'playwright-report',
    files: html(tests, more),
});
const redJob = {
    id: 5,
    name: 'test',
    conclusion: 'failure',
    steps: [
        { name: 'Install', conclusion: 'success', number: 1 },
        { name: 'Run tests', conclusion: 'failure', number: 2 },
    ],
};

test('prepares a build of a project without a config', async () => {
    const { repo, first, folder, read, json, prepare } = shop();
    const readme = repo.commit('Say hello', { 'README.md': 'hello\n' });
    const broken = repo.commit('Tidy the cart', {
        'app/cart.js': 'export const total = () => 4;\n',
    });
    const withFiles: MadeTest[] = [
        {
            title: 'shows the total',
            error: 'Error: expected 3, got 4',
            attachments: [
                { name: 'trace', path: 'data/trace.zip' },
                { name: 'error-context', path: 'data/page.md' },
                { name: 'request', body: 'password=hunter2' },
            ],
        },
    ];
    const network = JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
            startedDateTime: '2026-01-05T10:00:00.000Z',
            request: {
                method: 'GET',
                url: 'http://shop/cart',
                headers: [{ name: 'Cookie', value: 'sid=hunter2' }],
            },
            response: { status: 200 },
        },
    });
    const { explain } = await prepare(
        [
            { id: 1, head_sha: first, artifacts: [report(passed)] },
            { id: 2, head_sha: readme, artifacts: [report(passed)] },
            {
                id: 3,
                head_sha: broken,
                conclusion: null,
                jobs: [redJob, { id: 6, name: 'analyse', conclusion: null }],
                artifacts: [
                    report(withFiles, {
                        'data/trace.zip': zip({
                            '0-trace.network': network,
                            'resources/page.jpeg': 'picture',
                        }),
                        'data/page.md': '- textbox "Password": hunter2\n',
                    }),
                ],
            },
        ],
        3,
        broken
    );
    assert.equal(explain, true);
    assert.deepEqual(json('last-passes.json'), [
        {
            test: TOTAL,
            last_passed: { run_id: 2, ohrm_sha: readme, test_sha: readme },
            commits_since_last_pass: 1,
            changes: ['changes-since-2.txt', 'changes-since-2.diff'],
            no_pass: null,
        },
    ]);
    assert.match(read('changes-since-2.diff'), new RegExp(`commit ${broken}`));
    assert.deepEqual(json('config.json'), {
        test_paths: ['tests', ':(glob)**/playwright*.config.*'],
        logs: [],
        test_workflow: 'playwright.yml',
        artifact_prefix: 'report-',
    });
    assert.equal(read('failing-tests.txt'), `${TOTAL}\n`);
    assert.match(read('source-lines-report-1.txt'), /> 4 \| .*toBe\(3\)/);
    assert.match(
        read('traces/report-1/1-shows-the-total/attempt-1/requests.txt'),
        /GET 200 .*http:\/\/shop\/cart/
    );
    assert.equal(existsSync(path.join(folder, 'evidence/history/1')), false);

    const all = readdirSync(folder, { recursive: true, encoding: 'utf8' });
    assert.ok(!all.some((name) => name.endsWith('.jpeg')));
    const leaks = spawnSync('grep', ['-rl', 'hunter2', folder]);
    assert.equal(leaks.stdout.toString(), '', 'every secret is masked');
    assert.equal(
        spawnSync('grep', ['-rl', 'made-up', folder]).stdout.toString(),
        '',
        "the token isn't in the folder"
    );
});

test('counts only builds on the same line, and none from a fork', async () => {
    const { repo, first, json, prepare } = shop();
    repo.git('checkout', '--quiet', '-b', 'other');
    const other = repo.commit('Elsewhere', { 'other.txt': '' });
    repo.git('checkout', '--quiet', 'main');
    const broken = repo.commit('Tidy', { 'app/cart.js': '4\n' });
    const { asked } = await prepare(
        [
            { id: 1, head_sha: first, artifacts: [report(passed)] },
            {
                id: 2,
                head_sha: first,
                head_repository: { full_name: 'stranger/shop' },
                artifacts: [report(passed)],
            },
            { id: 3, head_sha: other, artifacts: [report(passed)] },
            { id: 4, head_sha: broken, artifacts: [report(failed)] },
        ],
        4
    );
    assert.equal(json('last-passes.json')[0].last_passed.run_id, 1);
    assert.ok(!asked.some((place) => /runs\/[23]\//.test(place)));
});

test('gets a large repo without its old files', async () => {
    const { repo, first, folder, read, json, prepare } = shop();
    repo.git('checkout', '--quiet', '-b', 'other');
    const other = repo.commit('Elsewhere', { 'other.txt': '' });
    repo.git('checkout', '--quiet', 'main');
    const old = repo.commit('Try 5', { 'app/cart.js': '5\n' });
    const good = repo.commit('Back to 3', { 'app/cart.js': '3\n' });
    repo.commit('Move', { 'app/sum.js': '6\n', 'app/cart.js': '7\n' });
    const broken = repo.commit('Tidy', { 'app/cart.js': '4\n' });
    await prepare(
        [
            { id: 1, head_sha: first, artifacts: [report(passed)] },
            { id: 2, head_sha: good, artifacts: [report(passed)] },
            { id: 3, head_sha: other, artifacts: [report(passed)] },
            { id: 4, head_sha: broken, artifacts: [report(failed)] },
        ],
        4,
        '',
        600 * 1024
    );
    assert.equal(json('last-passes.json')[0].last_passed.run_id, 2);
    assert.equal(
        read('changes-since-2.diff').trim(),
        repo.git('log', '-p', '--format=commit %H %s', `${good}..${broken}`)
    );
    const clone = (...args: string[]) =>
        spawnSync('git', ['-C', path.join(folder, 'repos/tests'), ...args], {
            encoding: 'utf8',
        });
    const has = clone('cat-file', '--batch-all-objects', '--batch-check');
    assert.ok(!has.stdout.includes(other), "another branch isn't downloaded");
    assert.equal(clone('log', '-1', '--format=%s', old).stdout, 'Try 5\n');
    const gone = clone('show', `${old}:app/cart.js`);
    assert.notEqual(gone.status, 0, 'git no longer downloads an old file');
});

test('downloads earlier builds together, and reads them in order', async () => {
    const { repo, first, read, json, prepare } = shop();
    const broken = repo.commit('Tidy', { 'app/cart.js': '4\n' });
    const builds: MadeRun[] = Array.from({ length: 12 }, (_, i) => ({
        id: i + 1,
        head_sha: i < 3 ? first : broken,
        artifacts: [report(i < 3 ? passed : failed)],
    }));
    const { asked } = await prepare(builds, 12);
    assert.equal(json('last-passes.json')[0].last_passed.run_id, 3);
    const order = [...read('history-outcomes.txt').matchAll(/^== run (\d+)/gm)];
    assert.deepEqual(
        order.map(([, id]) => Number(id)),
        [11, 10, 9, 8, 7, 6, 5, 4, 3]
    );
    assert.equal(asked.filter((place) => place.endsWith('/zip')).length, 12);
});

test("reads a pull request's build at GitHub's merge commit", async () => {
    const { repo, first, json, prepare } = shop();
    repo.git('checkout', '--quiet', '-b', 'change');
    const head = repo.commit('Tidy', { 'app/cart.js': '4\n' });
    repo.git('checkout', '--quiet', 'main');
    const main = repo.commit('Say hello', { 'README.md': 'hello\n' });
    repo.git('checkout', '--quiet', '--detach', main);
    repo.git('merge', '--quiet', '--no-ff', '-m', 'Merge', head);
    const merged = repo.git('rev-parse', 'HEAD');
    repo.git('update-ref', 'refs/pull/8/merge', merged);
    const builds: MadeRun[] = [
        { id: 1, head_sha: first, artifacts: [report(passed)] },
        {
            id: 2,
            head_sha: head,
            event: 'pull_request',
            pull_requests: [{ number: 8 }],
            artifacts: [report(failed)],
        },
    ];
    await prepare(builds, 2);
    const prepared = json('prepared.json');
    assert.equal(prepared.built_commit, merged);
    assert.equal(prepared.github_merge_commit, true);
    assert.equal(json('last-passes.json')[0].commits_since_last_pass, 2);
});

test('takes a green build without a report as a pass', async () => {
    const { repo, first, read, json, prepare } = shop();
    const broken = repo.commit('Tidy', { 'app/cart.js': '4\n' });
    await prepare(
        [
            { id: 1, head_sha: first },
            { id: 2, head_sha: broken, artifacts: [report(failed)] },
        ],
        2
    );
    assert.equal(json('last-passes.json')[0].last_passed.run_id, 1);
    assert.match(read('history-outcomes.txt'), /passed, going by the green/);
});

test('says why no earlier build has a pass', async () => {
    const cases: [MadeRun[], string][] = [
        [[], 'there are no earlier builds'],
        [
            [
                {
                    id: 1,
                    head_sha: '',
                    artifacts: [report([{ title: 'adds up' }])],
                },
            ],
            'the test is new',
        ],
        [
            [{ id: 1, head_sha: '', artifacts: [report(failed)] }],
            'no pass in the last 1 build',
        ],
        [
            [
                {
                    id: 1,
                    head_sha: '',
                    artifacts: [{ name: 'playwright-report', expired: true }],
                },
                { id: 2, head_sha: '', artifacts: [report(failed)] },
            ],
            "older builds' files are deleted",
        ],
    ];
    for (const [earlier, reason] of cases) {
        const { first, json, prepare } = shop();
        const builds = earlier.map((run) => ({ ...run, head_sha: first }));
        await prepare(
            [
                ...builds,
                { id: 5, head_sha: first, artifacts: [report(failed)] },
            ],
            5
        );
        assert.equal(json('last-passes.json')[0].no_pass, reason);
    }
});

test('looks for the last pass in the browser that fails', async () => {
    const { repo, first, read, json, prepare } = shop();
    const broken = repo.commit('Tidy', { 'app/cart.js': '4\n' });
    const inBrowsers = (error?: string, other?: string): MadeTest[] => [
        { title: 'shows the total', project: 'webkit', error },
        { title: 'shows the total', project: 'chromium', error: other },
    ];
    await prepare(
        [
            {
                id: 1,
                head_sha: first,
                artifacts: [report(inBrowsers(undefined, 'Error: slow'))],
            },
            {
                id: 2,
                head_sha: broken,
                artifacts: [report(inBrowsers('Error: got 4'))],
            },
        ],
        2
    );
    assert.equal(
        read('failing-tests.txt'),
        `${TOTAL}\n    fails in webkit, passes in chromium\n`
    );
    assert.equal(json('last-passes.json')[0].last_passed.run_id, 1);
});

test('follows a config, with app logs and the build record', async () => {
    const { repo, read, json, prepare } = shop();
    const config = [
        'test_workflow: old.yml',
        'artifact_prefix: evidence-run-',
        'test_paths: [tests]',
        'logs:',
        '    - path: app-logs/app.log',
        '      about: the app',
        '',
    ].join('\n');
    const good = repo.commit('Configure', {
        '.github/why-is-my-test-red.yml': config,
    });
    const broken = repo.commit('Tidy', { 'app/cart.js': '4\n' });
    const evidence = (tests: MadeTest[]) => ({
        name: 'evidence-run-1',
        files: zip({
            'json-report/results.json': jsonReport(tests),
            'playwright-report/index.html': htmlReport(tests),
            'app-logs/app.log': '2026-01-05T10:00:00.010Z token=hunter2 down\n',
        }),
    });
    await prepare(
        [
            { id: 1, head_sha: good, artifacts: [evidence(passed)] },
            {
                id: 2,
                head_sha: broken,
                artifacts: [evidence(failed), report(passed)],
            },
        ],
        2
    );
    assert.equal(json('config.json').test_workflow, 'playwright.yml');
    assert.equal(json('config.json').artifact_prefix, 'evidence-run-');
    assert.match(read('log-windows-evidence-run-1.txt'), /token=\[masked-7/);
    assert.equal(json('last-passes.json')[0].last_passed.run_id, 1);
});

test('uses a merged report instead of the parts it was made from', async () => {
    const { first, folder, prepare } = shop();
    await prepare(
        [
            {
                id: 1,
                head_sha: first,
                artifacts: [
                    {
                        name: 'json',
                        files: zip({ 'r.json': jsonReport(failed) }),
                    },
                    report(failed),
                    { name: 'photos', files: zip({ 'a.txt': 'x' }) },
                ],
            },
        ],
        1
    );
    const names = readdirSync(path.join(folder, 'evidence/failing'));
    assert.deepEqual(names, ['report-1']);
});

test('needs no AI when there is nothing to explain', async () => {
    const cases: [MadeRun['artifacts'], RegExp][] = [
        [
            [],
            /left no Playwright report\. The job "test" failed in the step "Run tests"\. It uploaded no files/,
        ],
        [
            [{ name: 'photos', files: zip({ 'a.txt': 'x' }) }],
            /None of the files it uploaded holds one \(photos\)/,
        ],
        [[report(passed)], /No test failed in this build's Playwright report/],
    ];
    for (const [artifacts, note] of cases) {
        const { first, json, prepare } = shop();
        const { explain } = await prepare(
            [{ id: 1, head_sha: first, jobs: [redJob], artifacts }],
            1
        );
        assert.equal(explain, false);
        assert.match(json('report.json').note, note);
        assert.deepEqual(reportErrors(json('report.json')), []);
        assert.deepEqual(answerErrors(json('answer.json')), []);
    }
});

test('keeps the newest artifact of each name, and none of its own', () => {
    const artifact = (id: number, name: string, created_at: string) => ({
        id,
        name,
        created_at,
        size_in_bytes: 1,
        expired: false,
    });
    const kept = newest([
        artifact(1, 'html-report--attempt-1', '2026-01-01'),
        artifact(2, 'html-report--attempt-2', '2026-01-02'),
        artifact(3, 'blob-report-1', '2026-01-01'),
        artifact(4, 'blob-report-2', '2026-01-01'),
        artifact(5, 'analysis-12', '2026-01-01'),
        artifact(6, 'why-is-my-test-red-12.html', '2026-01-01'),
    ]);
    assert.deepEqual(
        kept.map(({ id }) => id),
        [3, 4, 2]
    );
});

test('names the test code without a config', () => {
    const config = ':(glob)**/playwright*.config.*';
    assert.deepEqual(
        defaultTestPaths(['e2e/tests/a.spec.ts', 'e2e/tests/cart/b.spec.ts']),
        ['e2e/tests', config]
    );
    assert.deepEqual(
        defaultTestPaths(['e2e/cart/a.spec.ts', 'e2e/user/b.spec.ts']),
        ['e2e', config]
    );
    assert.deepEqual(defaultTestPaths(['a/x.spec.ts', 'b/y.spec.ts']), [
        'a',
        'b',
        config,
    ]);
    assert.deepEqual(defaultTestPaths(['a.spec.ts']), [
        ':(glob)**/*.spec.*',
        ':(glob)**/*.test.*',
    ]);
});
