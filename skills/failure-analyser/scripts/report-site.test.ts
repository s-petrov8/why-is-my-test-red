import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { htmlPage, type Report } from './report-page.ts';
import { indexPage, pageName, readReports } from './report-site.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'report-site.ts');

function sample(name: string): Report {
    const file = path.join(here, 'fixtures', 'report-page', `${name}.json`);
    return JSON.parse(readFileSync(file, 'utf8')) as Report;
}

const ONE = sample('one-cause');
const FOUR = sample('four-causes');

/** Gives a report another failing build. */
function onBuild(report: Report, run_id: number): Report {
    const failing_build = { ...report.failing_build, run_id, number: run_id };
    return { ...report, failing_build };
}

let root: string;

beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'report-site-'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Saves a file of the analysis of a build, as the workflow downloads it. */
function save(run: number, build: number, name: string, text: string): void {
    const folder = path.join(root, 'in', `${run}`, `analysis-${build}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, name), text);
}

function saveReport(run: number, report: Report): void {
    const build = report.failing_build.run_id;
    save(run, build, 'report.json', JSON.stringify(report));
}

void describe('readReports', () => {
    void it('takes the newest analysis of each build, newest build first', () => {
        const again = { ...onBuild(ONE, 12), stopped_early: 'Newest.' };
        saveReport(900, onBuild(FOUR, 12));
        saveReport(1001, again);
        saveReport(1000, onBuild(ONE, 12));
        saveReport(901, onBuild(ONE, 14));
        const { reports, skipped } = readReports(path.join(root, 'in'));
        assert.deepEqual(reports, [onBuild(ONE, 14), again]);
        assert.deepEqual(skipped, []);
    });

    void it('leaves out what is no good and says why', () => {
        const good = onBuild(ONE, 12);
        const text = JSON.stringify(good);
        saveReport(1, good);
        save(6, 12, 'answer.json', '{}');
        save(5, 12, 'report.json', text);
        save(5, 12, 'answer-check.txt', 'groups[0]: …');
        save(4, 12, 'report.json', '{');
        save(3, 12, 'report.json', JSON.stringify({ ...good, extra: 1 }));
        save(2, 13, 'report.json', text);
        const { reports, skipped } = readReports(path.join(root, 'in'));
        assert.deepEqual(reports, [good]);
        assert.deepEqual(skipped, [
            '6/analysis-12: it has no report',
            '5/analysis-12: its answer broke a rule',
            '4/analysis-12: its report is not JSON',
            '3/analysis-12: its report breaks the schema: extra is not a known field.',
            '2/analysis-13: its report is on another build, 12',
        ]);
    });
});

void describe('indexPage', () => {
    /** Gives the links of a page, each as its text and where it leads. */
    function links(page: string): string[] {
        return [...page.matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map(
            ([, url, text]) => `${text} -> ${url}`
        );
    }

    void it('links each build to its page and each cause to its card', () => {
        assert.deepEqual(links(indexPage([FOUR, onBuild(ONE, 12)])), [
            'example/shop -> https://github.com/example/shop',
            'Build 219 -> 7000000219.html',
            'Delivery date: 1 test fails since build 215 -> 7000000219.html#cause-1',
            'Order search: 1 test fails since build 218 -> 7000000219.html#cause-2',
            'Gift card: 2 tests fail in build 219 -> 7000000219.html#cause-3',
            'Wish list: 1 test fails in build 219 -> 7000000219.html#cause-4',
            'Build 12 -> 12.html',
            'Cart total: 3 tests fail since build 213 -> 12.html#cause-1',
        ]);
    });

    void it('names four causes when there are more than five', () => {
        const [cart] = ONE.groups;
        const names = (count: number): string[] => {
            const groups = Array.from({ length: count }, () => cart);
            return links(indexPage([{ ...ONE, groups }])).slice(2);
        };
        assert.equal(names(5).length, 5);
        assert.equal(names(6).length, 5);
        assert.equal(names(6)[4], '2 more -> 7000000219.html');
    });

    void it('says when a build failed outside the tests', () => {
        const report = { ...ONE, groups: [], note: 'The app did not start.' };
        assert.match(indexPage([report]), /Failed outside the tests/);
    });

    void it('shows odd text as it is written and loads nothing', () => {
        const [cart] = ONE.groups;
        const groups = [{ ...cart, area: '<img src=x>' }];
        const page = indexPage([{ ...ONE, groups }]);
        assert.match(page, /&lt;img src=x&gt;: 3 tests fail/);
        assert.doesNotMatch(page, /<img|<script/);
        assert.match(page, /default-src &#39;none&#39;/);
    });
});

void describe('report-site command line', () => {
    function run(...args: string[]): { status: number | null; output: string } {
        const { status, stdout, stderr } = spawnSync(
            process.execPath,
            [script, ...args],
            { encoding: 'utf8' }
        );
        return { status, output: stdout + stderr };
    }

    void it('writes a page for each report and the list of them', () => {
        const old = onBuild(ONE, 12);
        saveReport(2, FOUR);
        saveReport(1, old);
        save(3, 14, 'answer.json', '{}');
        const site = path.join(root, 'out');
        const { status, output } = run(path.join(root, 'in'), site);
        assert.equal(status, 0, output);
        assert.equal(
            output,
            'Left out 3/analysis-14: it has no report\n7000000219.html: build 219\n12.html: build 12\n'
        );
        const read = (name: string): string =>
            readFileSync(path.join(site, name), 'utf8');
        assert.deepEqual(readdirSync(site).sort(), [
            '12.html',
            '7000000219.html',
            'index.html',
        ]);
        assert.equal(read('index.html'), indexPage([FOUR, old]));
        assert.equal(read(pageName(FOUR)), htmlPage(FOUR, 'index.html'));
        assert.match(read(pageName(FOUR)), /<a href="index\.html">All failed/);
    });

    void it('writes no site without a report', () => {
        save(3, 14, 'answer.json', '{}');
        const site = path.join(root, 'out');
        const { status, output } = run(path.join(root, 'in'), site);
        assert.equal(status, 0);
        assert.match(output, /There is no report for a site\./);
        assert.equal(existsSync(site), false);
    });

    void it('exits 2 without its two folders', () => {
        assert.equal(run(root).status, 2);
        assert.equal(run(path.join(root, 'none'), root).status, 2);
        assert.equal(run(root, '--out').status, 2);
    });
});
