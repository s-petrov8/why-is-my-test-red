import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportTests } from './history-outcomes.ts';
import {
    findPlace,
    findReports,
    fromBlob,
    outcomeOf,
    splitError,
    withPlace,
} from './playwright-reports.ts';
import { htmlReport, jsonReport, zip } from './test-build.ts';
import type { ZipFiles } from './zip.ts';

const files = (content: Record<string, string | Buffer>): ZipFiles =>
    new Map(
        Object.entries(content).map(([name, text]) => [
            name,
            () => Buffer.from(text),
        ])
    );
const TESTS = [
    { title: 'adds up' },
    { title: 'shows the total', error: 'Error: expected 3, got 4' },
];
const IDS = ['tests/shop.spec.ts > cart > shows the total'];

/** A blob report's events, in the older or the newer shape. */
function events(version: 1 | 2): string {
    const made = {
        testId: 't1',
        title: 'shows the total',
        location: { file: 'shop.spec.ts', line: 3 },
    };
    const cart =
        version === 1
            ? { title: 'cart', suites: [], tests: [made] }
            : { title: 'cart', entries: [made] };
    const file =
        version === 1
            ? { title: 'shop.spec.ts', suites: [cart], tests: [] }
            : { title: 'shop.spec.ts', entries: [cart] };
    const run = (id: string, status: string) => [
        {
            method: 'onTestBegin',
            params: { testId: 't1', result: { id, startTime: 0 } },
        },
        {
            method: 'onStepBegin',
            params: {
                testId: 't1',
                resultId: id,
                step: { id: 's1', title: 'add', category: 'test.step' },
            },
        },
        {
            method: 'onStepBegin',
            params: {
                testId: 't1',
                resultId: id,
                step: { id: 's2', title: 'click', category: 'pw:api' },
            },
        },
        {
            method: 'onStepEnd',
            params: {
                testId: 't1',
                resultId: id,
                step: { id: 's1', error: { message: 'no' } },
            },
        },
        {
            method: 'onTestEnd',
            params: {
                test: { testId: 't1', expectedStatus: 'passed' },
                result: {
                    id,
                    status,
                    duration: 5,
                    errors: [
                        {
                            message: 'Error: got 4',
                            stack: 'Error: got 4\n    at /w/tests/shop.spec.ts:4:9',
                        },
                    ],
                },
            },
        },
    ];
    return [
        {
            method: 'onConfigure',
            params: {
                config: {
                    rootDir: '/w/tests',
                    configFile: '../playwright.config.ts',
                },
            },
        },
        {
            method: 'onProject',
            params: { project: { name: 'webkit', suites: [file] } },
        },
        ...run('r1', 'failed'),
        ...run('r2', 'failed'),
    ]
        .map((event) => JSON.stringify(event))
        .join('\n');
}

test('reads a JSON report under any name', () => {
    const { reports } = findReports(
        files({
            'out/r.json': jsonReport(TESTS),
            'package.json': '{}',
            'x.json': 'no',
        })
    );
    assert.deepEqual(
        reports.map(({ kind }) => kind),
        ['json']
    );
    assert.deepEqual(reportTests(reports[0].report).failingIds, IDS);
});

test('reads an HTML report and its files', () => {
    const { reports } = findReports(
        files({
            'report/index.html': htmlReport(TESTS),
            'report/trace/index.html': '<html></html>',
            'report/data/a.png': 'picture',
        })
    );
    assert.equal(reports.length, 1);
    const [{ kind, report, attachment }] = reports;
    assert.equal(kind, 'html');
    assert.equal(attachment('data/a.png')?.toString(), 'picture');
    const place = findPlace(
        ['shop.spec.ts'],
        ['playwright.config.ts', 'tests/shop.spec.ts']
    );
    const placed = withPlace(report, place, '/checkout');
    assert.deepEqual(placed.config, {
        rootDir: '/home/runner/work/shop/shop/tests',
        configFile: '/home/runner/work/shop/shop/playwright.config.ts',
    });
    assert.deepEqual(reportTests(placed).failingIds, IDS);
});

for (const version of [1, 2] as const) {
    test(`reads a blob report of version ${version}`, () => {
        const { reports } = findReports(
            files({ 'report.zip': zip({ 'report.jsonl': events(version) }) })
        );
        assert.equal(reports[0].kind, 'blob');
        const { failingIds, entries } = reportTests(reports[0].report);
        assert.deepEqual(failingIds, IDS);
        const [{ test: read }] = entries;
        assert.equal(read.projectName, 'webkit');
        assert.equal(read.results?.length, 2);
        assert.equal(read.results?.[1].error?.message, 'Error: got 4');
        assert.deepEqual(
            read.results?.[1].steps?.map(({ title }) => title),
            ['add']
        );
    });
}

test('says which report it cannot read', () => {
    const broken = htmlReport(TESTS).replace(/base64,.{40}/, 'base64,AAAA');
    const { reports, problems } = findReports(files({ 'index.html': broken }));
    assert.deepEqual(reports, []);
    assert.match(problems[0], /^index\.html: /);
    assert.throws(() => fromBlob(''), /no config/);
});

test('takes the message and the stack out of an error text', () => {
    const text =
        '\u001b[31mError: got 4\u001b[39m\n\n  3 | x\n> 4 | y\n    |  ^\n    at total (/w/a.ts:4:9)';
    assert.deepEqual(splitError(text), {
        message: '\u001b[31mError: got 4\u001b[39m',
        stack: '\u001b[31mError: got 4\u001b[39m\n    at total (/w/a.ts:4:9)',
    });
});

test('sums up the attempts of a test', () => {
    assert.equal(outcomeOf(['failed', 'passed'], 'passed'), 'flaky');
    assert.equal(outcomeOf(['failed', 'timedOut'], 'passed'), 'unexpected');
    assert.equal(outcomeOf(['failed'], 'failed'), 'expected');
    assert.equal(outcomeOf(['skipped'], 'passed'), 'skipped');
    assert.equal(outcomeOf(['interrupted'], 'passed'), 'unexpected');
});

test('finds the folder of a suite among several', () => {
    const repo = [
        'a/playwright.config.ts',
        'a/tests/x.spec.ts',
        'b/playwright.config.ts',
        'b/tests/x.spec.ts',
        'b/tests/y.spec.ts',
    ];
    assert.equal(findPlace(['x.spec.ts', 'y.spec.ts'], repo).specs, 'b/tests/');
    assert.equal(findPlace(['x.spec.ts'], repo).ambiguous, true);
    const place = findPlace(['x.spec.ts'], repo, ['/w/a/tests/x.spec.ts']);
    assert.equal(place.config, 'a/');
    assert.equal(place.ambiguous, false);
    assert.throws(() => findPlace(['z.spec.ts'], repo), /no folder/);
});
