import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testRoot } from './test-root.ts';

const SCRIPT = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'test-root.ts'
);

void describe('testRoot', () => {
    void it('gives an empty prefix when the config sits at the repo root', () => {
        assert.equal(
            testRoot(
                '/home/runner/work/why-is-my-test-red/why-is-my-test-red/playwright.config.ts',
                ['package.json', 'playwright.config.ts', 'tests/a.spec.ts']
            ),
            ''
        );
    });

    void it("gives the config's folder when the suite lives in a subfolder", () => {
        assert.equal(
            testRoot(
                '/home/runner/work/orangehrm/orangehrm/e2e/playwright.config.ts',
                [
                    'src/plugins/x.php',
                    'e2e/playwright.config.ts',
                    'e2e/tests/a.spec.ts',
                ]
            ),
            'e2e/'
        );
    });

    void it('picks the longest match when the repo has a config at several levels', () => {
        assert.equal(
            testRoot('/work/repo/suites/ui/playwright.config.ts', [
                'playwright.config.ts',
                'ui/playwright.config.ts',
                'suites/ui/playwright.config.ts',
                'other/ui/playwright.config.ts',
            ]),
            'suites/ui/'
        );
    });

    void it('matches whole path segments only', () => {
        assert.throws(
            () =>
                testRoot('/work/repo/my-playwright.config.ts', [
                    'playwright.config.ts',
                ]),
            /No file in the test repo matches/
        );
    });

    void it('reads a Windows runner path', () => {
        assert.equal(
            testRoot('D:\\a\\repo\\repo\\e2e\\playwright.config.ts', [
                'e2e/playwright.config.ts',
            ]),
            'e2e/'
        );
    });
});

void describe('test-root command', () => {
    const run = (
        report: unknown,
        files: string
    ): ReturnType<typeof spawnSync> => {
        const dir = mkdtempSync(path.join(tmpdir(), 'test-root-'));
        const file = path.join(dir, 'results.json');
        writeFileSync(file, JSON.stringify(report));
        const result = spawnSync(process.execPath, [SCRIPT, file], {
            input: files,
            encoding: 'utf8',
        });
        rmSync(dir, { recursive: true, force: true });
        return result;
    };

    void it('prints the prefix from the report and the file list on stdin', () => {
        const result = run(
            { config: { configFile: '/w/r/r/e2e/playwright.config.ts' } },
            'README.md\ne2e/playwright.config.ts\n'
        );
        assert.equal(result.status, 0);
        assert.equal(result.stdout, 'e2e/\n');
    });

    void it('exits 2 with the reason when the report has no config file', () => {
        const result = run({ suites: [] }, 'playwright.config.ts\n');
        assert.equal(result.status, 2);
        assert.match(String(result.stderr), /no config\.configFile/);
    });
});
