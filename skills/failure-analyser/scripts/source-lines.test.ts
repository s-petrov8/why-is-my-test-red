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

    void it('names the failing step, from the outermost to the innermost', () => {
        assert.match(
            eligible,
            /^failing step: THEN the type they hold days of is listed > AND the other type is not$/m
        );
        assert.doesNotMatch(eligible, /GIVEN an employee/);
    });

    void it('prints no failing step for a test without steps', () => {
        assert.doesNotMatch(overlap, /^failing step:/m);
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

    void it('prints a file again when a later test adds a frame line', () => {
        const raw = report() as {
            suites: {
                suites: {
                    specs: {
                        title: string;
                        tests: { results: { error: { stack: string } }[] }[];
                    }[];
                }[];
            }[];
        };
        const specs = raw.suites[0].suites[0].specs;
        const extra = structuredClone(specs[0]);
        extra.title = 'a test with one more frame';
        const [result] = extra.tests[0].results;
        result.error.stack += `\n    at ${CONFIG_DIR}/tests/app/functional/applyLeave.spec.ts:4:5`;
        specs.push(extra);
        const [, , again] = blocks(sourceLines(raw, repoDir, 'e2e/'));
        assert.doesNotMatch(again, /shown above/);
        assert.match(again, /^> {2}4 \| /m);
    });
});

void describe('sourceLines with soft assertions', () => {
    void it('adds the first line of each further error', () => {
        const raw = report() as {
            suites: {
                suites: {
                    specs: {
                        tests: { results: Record<string, unknown>[] }[];
                    }[];
                }[];
            }[];
        };
        const [result] = raw.suites[0].suites[0].specs[0].tests[0].results;
        result.errors = [
            result.error,
            { message: 'Error: second soft failure\ndetail' },
        ];
        const [first] = blocks(sourceLines(raw, repoDir, 'e2e/'));
        assert.match(first, /^also: Error: second soft failure$/m);
        assert.doesNotMatch(first, /^detail$/m);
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

void describe('testCodeFrames outside the repo', () => {
    void it('skips a frame whose path leads out of the repo folder', () => {
        const climb = '../'.repeat(12);
        const stack = [
            'Error: boom',
            `    at f (${CONFIG_DIR}/${climb}etc/hosts:3:1)`,
            `    at g (${CONFIG_DIR}/tests/../../outside.ts:4:1)`,
            `    at h (${CONFIG_DIR}/tests/a/../b.spec.ts:5:1)`,
        ].join('\n');
        assert.deepEqual(testCodeFrames({ error: { stack } }, CONFIG_DIR, ''), [
            { repoPath: 'tests/b.spec.ts', line: 5 },
        ]);
        assert.deepEqual(
            testCodeFrames(
                { error: { stack: `Error\n    at ${CONFIG_DIR}/../x.ts:1:1` } },
                CONFIG_DIR,
                'e2e/'
            ),
            []
        );
    });

    void it('prints no source for such a frame', () => {
        const raw = report() as {
            suites: {
                suites: {
                    specs: {
                        tests: {
                            results: {
                                error?: { message?: string; stack?: string };
                            }[];
                        }[];
                    }[];
                }[];
            }[];
        };
        const [result] = raw.suites[0].suites[0].specs[0].tests[0].results;
        result.error = {
            message: 'Error: boom',
            stack: `Error\n    at f (${CONFIG_DIR}/${'../'.repeat(12)}etc/hosts:3:1)`,
        };
        const [first] = blocks(sourceLines(raw, repoDir, 'e2e/'));
        assert.doesNotMatch(first, /hosts/);
        assert.match(first, /^no stack frame in the test code$/m);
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
