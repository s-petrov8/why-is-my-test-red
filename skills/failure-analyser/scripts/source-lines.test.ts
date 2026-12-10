import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    excerpt,
    resultsFolder,
    sourceLines,
    testCodeFrames,
} from './source-lines.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures', 'source-lines');
const reportFile = path.join(fixtures, 'results.json');
const repoDir = path.join(fixtures, 'repo');
const script = path.join(here, 'source-lines.ts');
const CONFIG_DIR = '/home/runner/work/orangehrm/orangehrm/e2e';

function report(): unknown {
    return JSON.parse(readFileSync(reportFile, 'utf8'));
}

function blocks(text: string): string[] {
    return text.split(/\n\n(?=### )/);
}

void describe('sourceLines', () => {
    const text = sourceLines(report(), repoDir, 'e2e/');
    const [eligible, overlap] = blocks(text);

    void it('prints one block per failing test and none for passing ones', () => {
        assert.equal(blocks(text).length, 2);
        assert.doesNotMatch(text, /should apply for a day off/);
    });

    void it('heads each block with the repo path, id and result', () => {
        const lines = eligible.split('\n');
        assert.equal(
            lines[0],
            '### e2e/tests/app/functional/applyLeave.spec.ts:4 should list only eligible leave types'
        );
        assert.equal(
            lines[1],
            'id: tests/app/functional/applyLeave.spec.ts > functional apply leave > should list only eligible leave types'
        );
        assert.equal(
            lines[2],
            'failed  chromium  2026-12-05T09:42:20.004Z  10912ms  test-results/app-functional-applyLeave--5e6aa-eligible-leave-types-chromium'
        );
    });

    void it('prints the error without colour codes', () => {
        assert.match(
            eligible,
            /^Error: expect\(locator\)\.toHaveCount\(expected\) failed$/m
        );
        assert.doesNotMatch(text, /\u001b/);
    });

    void it('reads the last attempt of a retried test', () => {
        assert.match(overlap, /^timedOut {2}chromium {2}2026-12-05T09:43:02/m);
        assert.match(overlap, /chromium-retry1$/m);
    });

    void it('cuts a long error message at 600 characters', () => {
        const message = overlap.slice(
            overlap.indexOf('Error: locator.click'),
            overlap.indexOf('\n\n---')
        );
        assert.equal(message.length, 601);
        assert.ok(message.endsWith('…'));
    });

    void it('marks the frame lines in one excerpt when they are close', () => {
        const lines = eligible.split('\n');
        const start = lines.indexOf(
            '--- e2e/tests/app/functional/applyLeave.spec.ts:23,17'
        );
        assert.notEqual(start, -1);
        assert.match(lines[start + 1], /^ {3}9 \| /);
        assert.match(
            lines[start + 9],
            /^> 17 \| +await test\.step\('THEN only/
        );
        assert.match(lines[start + 15], /^> 23 \| +\)\.toHaveCount\(0\);$/);
        assert.match(lines.at(-1) ?? '', /^ {2}31 \| /);
    });

    void it('follows frames into page objects and leaves out node_modules', () => {
        assert.match(overlap, /^--- e2e\/pages\/applyLeave\.page\.ts:27$/m);
        assert.match(overlap, /^> 27 \| .*name: 'Apply'/m);
        assert.doesNotMatch(overlap, /node_modules/);
    });

    void it('reports a file missing from the repo folder and goes on', () => {
        assert.match(
            overlap,
            /^--- e2e\/helpers\/session\.ts:12\n {2}not found under .*repo: check the test root/m
        );
    });
});

void describe('sourceLines across tests', () => {
    void it('names lines already printed for an earlier test', () => {
        const raw = report() as {
            suites: { suites: { specs: { title: string }[] }[] }[];
        };
        const specs = raw.suites[0].suites[0].specs;
        specs.push({ ...structuredClone(specs[0]), title: 'a second test' });
        const [, , again] = blocks(sourceLines(raw, repoDir, 'e2e/'));
        assert.match(
            again,
            /^--- e2e\/tests\/app\/functional\/applyLeave\.spec\.ts:23,17 \(shown above\)$/m
        );
        assert.doesNotMatch(again, /^> 23 \|/m);
    });
});

void describe('testCodeFrames', () => {
    void it('falls back to the error location when the stack has no test frame', () => {
        assert.deepEqual(
            testCodeFrames(
                {
                    error: {
                        stack: 'Error: boom\n    at /usr/lib/node/x.js:1:1',
                        location: {
                            file: `${CONFIG_DIR}/tests/a.spec.ts`,
                            line: 9,
                        },
                    },
                },
                CONFIG_DIR,
                ''
            ),
            [{ repoPath: 'tests/a.spec.ts', line: 9 }]
        );
    });

    void it('lists a repeated frame once', () => {
        const frame = `    at fixture (${CONFIG_DIR}/fixtures/leave.ts:5:3)`;
        assert.deepEqual(
            testCodeFrames(
                { error: { stack: `Error\n${frame}\n${frame}` } },
                CONFIG_DIR,
                'e2e/'
            ),
            [{ repoPath: 'e2e/fixtures/leave.ts', line: 5 }]
        );
    });
});

void describe('excerpt', () => {
    const source = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join(
        '\n'
    );

    void it('keeps far-apart frames as separate excerpts', () => {
        const out = excerpt(source, [5, 35]);
        assert.equal(out[0], '   1 | line 1');
        assert.ok(out.includes('>  5 | line 5'));
        assert.ok(out.includes('  ...'));
        assert.equal(out.at(-1), '  40 | line 40');
    });

    void it('says when a line is past the end of the file', () => {
        assert.match(
            excerpt('a\nb\n', [9]).join('\n'),
            /line 9 is past the end/
        );
    });
});

void describe('resultsFolder', () => {
    void it('takes the folder under test-results/ from an attachment', () => {
        assert.equal(
            resultsFolder({
                attachments: [
                    {
                        name: 'screenshot',
                        path: '/x/test-results/a-b/shot.png',
                    },
                ],
            }),
            'a-b'
        );
        assert.equal(resultsFolder({ attachments: [] }), '');
    });
});

void describe('source-lines command', () => {
    void it('prints the blocks for the test root it is given', () => {
        const run = spawnSync(
            process.execPath,
            [script, reportFile, repoDir, 'e2e'],
            { encoding: 'utf8' }
        );
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /^### e2e\/tests\/app\/functional\//);
    });

    void it('exits 2 with the usage when the repo folder is missing', () => {
        const run = spawnSync(process.execPath, [script, reportFile], {
            encoding: 'utf8',
        });
        assert.equal(run.status, 2);
        assert.match(run.stderr, /Usage/);
    });
});
