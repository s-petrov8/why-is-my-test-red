// Checks that the HTML and blob reports of a Playwright version give the analyser the same results
// as its JSON report. Playwright doesn't document what is in the first two, so a new version can
// change them. It installs that version in a temp folder and runs a small suite, with no browser.
//
//   node playwright-versions/check.ts <version, such as 1.54.2 or latest>
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
    reportTests,
    stripAnsi,
} from '../skills/failure-analyser/scripts/history-outcomes.ts';
import {
    findPlace,
    findReports,
    framePaths,
    specFiles,
    withPlace,
    type JsonReport,
} from '../skills/failure-analyser/scripts/playwright-reports.ts';
import {
    failingSteps,
    testCodeFrames,
} from '../skills/failure-analyser/scripts/source-lines.ts';
import {
    isZip,
    readZip,
    type ZipFiles,
} from '../skills/failure-analyser/scripts/zip.ts';

const SUITE = {
    'web/package.json': '{ "private": true }',
    'web/playwright.config.ts': `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './specs',
  retries: 1,
  workers: 2,
  reporter: [['html', { open: 'never' }], ['blob'], ['json', { outputFile: 'json-report/results.json' }]],
  use: { trace: 'on-first-retry' },
  projects: [{ name: 'one' }, { name: 'two' }],
});
`,
    'web/specs/helper.ts': `import { expect } from '@playwright/test';
export function same(a: unknown, b: unknown) {
  expect(a).toBe(b);
}
`,
    'web/specs/cart/total.spec.ts': `import { test, expect } from '@playwright/test';
import { same } from '../helper';
test.describe('cart', () => {
  test.describe('total', () => {
    test('adds prices', async () => {
      await test.step('add', () => test.step('check', async () => same(3, 4)));
    });
    test('fails in one project', async ({}, info) => {
      expect(info.project.name).not.toBe('two');
    });
  });
  test('is flaky', async ({}, info) => {
    expect(info.retry).toBe(1);
  });
  test.skip('is skipped', async () => {});
  test('fails with a file', async ({}, info) => {
    await info.attach('note', { body: 'kept', contentType: 'text/plain' });
    throw new Error('no answer');
  });
});
test('passes', async () => {});
`,
};

const version = process.argv[2] ?? 'latest';
const root = mkdtempSync(path.join(tmpdir(), 'playwright-version-'));
const web = path.join(root, 'web');

function run(command: string, args: string[], cwd: string): string {
    const { stdout, stderr } = spawnSync(command, args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, CI: '1', GITHUB_ACTIONS: '' },
    });
    return stdout + stderr;
}

function read(folder: string): ZipFiles {
    const files: ZipFiles = new Map();
    for (const name of readdirSync(folder, {
        recursive: true,
        encoding: 'utf8',
    })) {
        const file = path.join(folder, name);
        files.set(name, () => readFileSync(file));
    }
    return files;
}

/** Sums up what the analyser reads of each test. */
function results(report: JsonReport): string[] {
    const { configDir, entries } = reportTests(report);
    return entries
        .map(({ id, spec, test }) =>
            JSON.stringify({
                id,
                project: test.projectName,
                line: spec.line,
                status: test.status,
                notes: test.annotations?.map(({ type }) => type),
                attempts: test.results?.map((result) => ({
                    status: result.status,
                    error: stripAnsi(result.error?.message ?? ''),
                    // The HTML report also lists hooks and each expect.
                    steps: failingSteps(result.steps).filter((title) =>
                        ['add', 'check'].includes(title)
                    ),
                    frames: testCodeFrames(result, configDir, 'web/'),
                    files: result.attachments?.map(({ name }) => name).sort(),
                })),
            })
        )
        .sort();
}

try {
    for (const [name, content] of Object.entries(SUITE)) {
        const file = path.join(root, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content);
    }
    run('npm', ['install', '--no-audit', `@playwright/test@${version}`], web);
    const log = run('npx', ['playwright', 'test'], web);

    const only = (folder: string) => {
        const { reports, problems } = findReports(read(path.join(web, folder)));
        assert.deepEqual(problems, []);
        assert.equal(reports.length, 1, `${folder} has one report\n${log}`);
        return reports[0];
    };
    const json = only('json-report');
    const html = only('playwright-report');
    const blob = only('blob-report');
    assert.deepEqual([html.kind, blob.kind], ['html', 'blob']);

    const place = findPlace(
        specFiles(html.report),
        ['web/playwright.config.ts', 'web/specs/cart/total.spec.ts'],
        framePaths(html.report)
    );
    const expected = results(json.report);
    assert.equal(expected.length, 12);
    html.report = withPlace(html.report, place, '/checkout');
    assert.deepEqual(results(html.report), expected);
    assert.deepEqual(results(blob.report), expected);

    for (const { report, attachment } of [html, blob]) {
        const files = reportTests(report).entries.flatMap(({ test }) =>
            (test.results ?? []).flatMap((result) => result.attachments ?? [])
        );
        const notes = files.filter(({ name }) => name === 'note');
        assert.equal(notes.length, 4);
        for (const { body = '', path: file = '' } of notes) {
            const kept = body ? Buffer.from(body, 'base64') : attachment(file);
            assert.equal(kept?.toString(), 'kept');
        }
        const traces = files.filter(({ name }) => name === 'trace');
        assert.ok(traces.length > 0);
        for (const { path: file = '' } of traces) {
            const trace = attachment(file);
            assert.ok(trace && isZip(trace) && readZip(trace).size > 0);
        }
    }
    console.log(`Playwright ${version}: ${expected.length} tests read alike.`);
} finally {
    rmSync(root, { recursive: true, force: true });
}
