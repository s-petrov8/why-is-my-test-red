import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig, parseYaml } from './config.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const BLOCK = `# a comment
test_workflow: suite.yml
artifact_prefix: evidence-run-   # trailing comment
test_paths:
    - tests/**
    - playwright.config.ts
logs:
    - path: app-logs/containers.log
      about: Apache lines, PHP errors, with timestamps
    - path: "app-logs/app.log"
      about: the app's own log
`;

void describe('parseConfig', () => {
    void it('reads block lists and lists of maps', () => {
        assert.deepEqual(parseConfig(BLOCK), {
            test_workflow: 'suite.yml',
            artifact_prefix: 'evidence-run-',
            test_paths: ['tests/**', 'playwright.config.ts'],
            logs: [
                {
                    path: 'app-logs/containers.log',
                    about: 'Apache lines, PHP errors, with timestamps',
                },
                { path: 'app-logs/app.log', about: "the app's own log" },
            ],
        });
    });

    void it('reads a flow list of test paths', () => {
        const config = parseConfig(
            "test_workflow: suite.yml\nartifact_prefix: 'run-'\ntest_paths: [e2e/**, 'package.json']\n"
        );
        assert.deepEqual(config.test_paths, ['e2e/**', 'package.json']);
        assert.equal(config.artifact_prefix, 'run-');
        assert.deepEqual(config.logs, []);
    });

    void it('leaves out keys it does not use', () => {
        const config = parseConfig(`${BLOCK}extra: value\n`);
        assert.equal('extra' in config, false);
    });

    void it('refuses a config without test paths', () => {
        assert.throws(
            () =>
                parseConfig(
                    'test_workflow: suite.yml\nartifact_prefix: run-\ntest_paths: []\n'
                ),
            /test_paths/
        );
    });

    void it('refuses a missing workflow', () => {
        assert.throws(
            () => parseConfig('artifact_prefix: run-\ntest_paths: [a]\n'),
            /test_workflow/
        );
    });

    void it('refuses a log without an about', () => {
        assert.throws(
            () =>
                parseConfig(
                    'test_workflow: s.yml\nartifact_prefix: r-\ntest_paths: [a]\nlogs:\n  - path: x.log\n'
                ),
            /logs\[0\]/
        );
    });

    void it('refuses YAML outside the subset', () => {
        assert.throws(() => parseYaml('key: |\n  text\n'), /unsupported/);
        assert.throws(() => parseYaml('  indented: x\n'), /unexpected indent/);
    });

    void it('prints a config file as JSON on the command line', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'config-'));
        try {
            const file = path.join(dir, 'config.yml');
            writeFileSync(file, BLOCK);
            const result = spawnSync(process.execPath, [
                path.join(HERE, 'config.ts'),
                file,
            ]);
            assert.equal(result.status, 0, result.stderr.toString());
            const config = JSON.parse(result.stdout.toString());
            assert.equal(config.test_workflow, 'suite.yml');
            assert.deepEqual(
                config.logs.map((log: { path: string }) => log.path),
                ['app-logs/containers.log', 'app-logs/app.log']
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

void describe('the command line', () => {
    void it('exits 2 with a message on a bad file', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'config-'));
        try {
            const file = path.join(dir, 'bad.yml');
            writeFileSync(file, 'test_workflow: [unclosed\n');
            const result = spawnSync(process.execPath, [
                path.join(HERE, 'config.ts'),
                file,
            ]);
            assert.equal(result.status, 2);
            assert.match(result.stderr.toString(), /bad\.yml: line 1/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
