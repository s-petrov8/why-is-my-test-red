import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AmbiguousTestRoot, readReport, testRoot } from './test-root.ts';

const SCRIPT = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'test-root.ts'
);

void describe('testRoot', () => {
    void it('gives an empty prefix when the config sits at the repo root', () => {
        assert.equal(
            testRoot({
                configFile:
                    '/home/runner/work/why-is-my-test-red/why-is-my-test-red/playwright.config.ts',
                repoFiles: [
                    'package.json',
                    'playwright.config.ts',
                    'tests/a.spec.ts',
                ],
            }),
            ''
        );
    });

    void it("gives the config's folder when the suite lives in a subfolder", () => {
        assert.equal(
            testRoot({
                configFile:
                    '/home/runner/work/orangehrm/orangehrm/e2e/playwright.config.ts',
                repoFiles: [
                    'src/plugins/x.php',
                    'e2e/playwright.config.ts',
                    'e2e/tests/a.spec.ts',
                ],
            }),
            'e2e/'
        );
    });

    void it('finds a config with another name', () => {
        assert.equal(
            testRoot({
                configFile: '/w/repo/repo/qa/playwright.e2e.config.mts',
                repoFiles: [
                    'playwright.config.ts',
                    'qa/playwright.e2e.config.mts',
                ],
            }),
            'qa/'
        );
    });

    void it('reads an absolute posix path outside a GitHub workspace', () => {
        assert.equal(
            testRoot({
                configFile:
                    '/srv/ci/build-42/checkout/suite/playwright.config.ts',
                repoFiles: ['suite/playwright.config.ts', 'README.md'],
            }),
            'suite/'
        );
    });

    void it('reads a Windows runner path in a subfolder', () => {
        assert.equal(
            testRoot({
                configFile: 'D:\\a\\repo\\repo\\e2e\\playwright.config.ts',
                repoFiles: ['e2e/playwright.config.ts'],
            }),
            'e2e/'
        );
    });

    void it('reads a Windows runner path at the repo root', () => {
        assert.equal(
            testRoot({
                configFile: 'D:\\a\\repo\\repo\\playwright.config.ts',
                repoFiles: ['playwright.config.ts', 'tests\\a.spec.ts'],
            }),
            ''
        );
    });

    void it('matches whole path segments only', () => {
        assert.throws(
            () =>
                testRoot({
                    configFile: '/work/repo/my-playwright.config.ts',
                    repoFiles: ['playwright.config.ts'],
                }),
            /No file in the test repo matches/
        );
    });

    void describe('when several configs match', () => {
        // The repo is checked out at /w/e2e/e2e/, so both of its configs end the recorded path.
        const configFile = '/w/e2e/e2e/playwright.config.ts';
        const both = ['playwright.config.ts', 'e2e/playwright.config.ts'];

        void it("keeps the one whose folder holds the report's spec files", () => {
            assert.equal(
                testRoot({
                    configFile,
                    repoFiles: [...both, 'tests/a.spec.ts'],
                    specFiles: ['tests/a.spec.ts'],
                }),
                ''
            );
            assert.equal(
                testRoot({
                    configFile,
                    repoFiles: [...both, 'e2e/tests/a.spec.ts'],
                    specFiles: ['tests/a.spec.ts'],
                }),
                'e2e/'
            );
        });

        void it("lets the runner's checkout folder decide when the specs don't", () => {
            const repoFiles = [
                ...both,
                'tests/a.spec.ts',
                'e2e/tests/a.spec.ts',
            ];
            const specFiles = ['tests/a.spec.ts'];
            assert.equal(
                testRoot({
                    configFile,
                    repoFiles,
                    specFiles,
                    repo: 'acme/e2e',
                }),
                ''
            );
            assert.equal(
                testRoot({
                    configFile:
                        '/home/runner/work/app/app/e2e/playwright.config.ts',
                    repoFiles: [
                        ...both,
                        'e2e/e2e/playwright.config.ts',
                        'tests/a.spec.ts',
                        'e2e/tests/a.spec.ts',
                        'e2e/e2e/tests/a.spec.ts',
                    ],
                    specFiles,
                    repo: 'https://github.com/acme/app.git',
                }),
                'e2e/'
            );
        });

        void it('refuses to guess when nothing tells them apart', () => {
            assert.throws(
                () =>
                    testRoot({
                        configFile,
                        repoFiles: [
                            ...both,
                            'tests/a.spec.ts',
                            'e2e/tests/a.spec.ts',
                        ],
                        specFiles: ['tests/a.spec.ts'],
                        repo: 'acme/other',
                    }),
                (error: unknown) =>
                    error instanceof AmbiguousTestRoot &&
                    error.candidates.length === 2 &&
                    /ambiguous/.test(error.message)
            );
        });
    });
});

void describe('readReport', () => {
    void it('lists the spec files relative to the config folder', () => {
        const { configFile, specFiles } = readReport({
            config: {
                configFile: '/w/r/r/e2e/playwright.config.ts',
                rootDir: '/w/r/r/e2e/tests',
            },
            suites: [
                {
                    title: 'app/a.spec.ts',
                    specs: [{ title: 'x', file: 'app/a.spec.ts' }],
                    suites: [
                        {
                            title: 'inner',
                            specs: [{ title: 'y', file: 'app/a.spec.ts' }],
                        },
                    ],
                },
            ],
        });
        assert.equal(configFile, '/w/r/r/e2e/playwright.config.ts');
        assert.deepEqual(specFiles, ['tests/app/a.spec.ts']);
    });
});

void describe('test-root command', () => {
    const run = (
        report: unknown,
        files: string,
        args: string[] = []
    ): ReturnType<typeof spawnSync> => {
        const dir = mkdtempSync(path.join(tmpdir(), 'test-root-'));
        const file = path.join(dir, 'results.json');
        writeFileSync(file, JSON.stringify(report));
        const result = spawnSync(process.execPath, [SCRIPT, file, ...args], {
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

    void it('reads a NUL-separated list with odd file names', () => {
        const result = run(
            { config: { configFile: '/w/r/r/my suite/playwright.config.ts' } },
            'a\nb.txt\0my suite/playwright.config.ts\0'
        );
        assert.equal(result.status, 0);
        assert.equal(result.stdout, 'my suite/\n');
    });

    void it('exits 3 and names the candidates when the folder is ambiguous', () => {
        const result = run(
            { config: { configFile: '/w/e2e/e2e/playwright.config.ts' } },
            'playwright.config.ts\0e2e/playwright.config.ts\0',
            ['acme/other']
        );
        assert.equal(result.status, 3);
        assert.match(String(result.stderr), /ambiguous/);
        assert.match(String(result.stderr), /'', 'e2e\/'|'e2e\/', ''/);
    });

    void it('exits 2 with the reason when the report has no config file', () => {
        const result = run({ suites: [] }, 'playwright.config.ts\n');
        assert.equal(result.status, 2);
        assert.match(String(result.stderr), /no config\.configFile/);
    });
});
