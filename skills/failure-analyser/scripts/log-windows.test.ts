import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    type Attempt,
    collapse,
    findStretches,
    inWindow,
    isNotable,
    lifecycleKind,
    lineRuns,
    parseLineTimes,
    parseLog,
    requestMs,
    timeline,
    toEntries,
    windowRanges,
} from './log-windows.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'log-windows.ts');
const FIXTURE = path.join(HERE, 'fixtures', 'log-windows');

const at = (iso: string): number => Date.parse(iso);
/** Times keep sub-millisecond digits; compare them to the millisecond. */
const whole = (ms: number | undefined): number | undefined =>
    ms === undefined ? undefined : Math.floor(ms);

function line(text: string) {
    return parseLog(`${text}\n`)[0];
}

void describe('parseLineTimes', () => {
    void it('reads the docker compose prefix as the write time, with its service', () => {
        const times = parseLineTimes(
            'db-1   | 2026-11-26T18:31:59.838327571Z 2026-11-26 18:31:59 0 [Note] mariadbd: Normal shutdown'
        );
        assert.equal(times.service, 'db-1');
        assert.equal(whole(times.time), at('2026-11-26T18:31:59.838327571Z'));
    });

    void it('reads an access line: completion from the docker prefix, receipt from %t', () => {
        const times = parseLineTimes(
            'app-1  | 2026-11-26T18:32:55.179672308Z 172.18.0.1 - - [26/Nov/2026:18:32:10 +0000] "GET /x HTTP/1.1" 200 378 "-" "UA"'
        );
        assert.equal(whole(times.time), at('2026-11-26T18:32:55.179672308Z'));
        assert.equal(times.receipt, at('2026-11-26T18:32:10Z'));
    });

    void it('reads a plain access line by %t, with its offset', () => {
        const times = parseLineTimes(
            '10.0.0.1 - - [26/Nov/2026:20:32:10 +0200] "GET /x HTTP/1.1" 200 3'
        );
        assert.equal(whole(times.time), at('2026-11-26T18:32:10Z'));
    });

    void it('reads the other formats in these logs', () => {
        const cases: [string, string][] = [
            [
                '[Thu Nov 26 18:32:56.560938 2026] [mpm_prefork:notice] [pid 1:tid 1] AH00170: caught SIGWINCH, shutting down gracefully',
                '2026-11-26T18:32:56.560938Z',
            ],
            [
                '[26-Nov-2026 18:31:59 UTC] PHP Fatal error:  Uncaught PDOException',
                '2026-11-26T18:31:59Z',
            ],
            [
                '[2026-11-26T20:31:36.306979+02:00] orangehrm.ERROR: Unauthorized [] []',
                '2026-11-26T18:31:36.306979Z',
            ],
            [
                '2026-11-26 18:31:59 0 [Note] mariadbd: ready for connections.',
                '2026-11-26T18:31:59Z',
            ],
            [
                '2026/11/26 18:31:59 [notice] 1#1: signal 3 (SIGQUIT) received',
                '2026-11-26T18:31:59Z',
            ],
        ];
        for (const [text, iso] of cases) {
            assert.equal(whole(parseLineTimes(text).time), at(iso), text);
        }
    });

    void it('finds no time on a stack frame', () => {
        assert.equal(
            parseLineTimes('#0 /var/www/src/Driver.php(33): PDO->__construct()')
                .time,
            undefined
        );
    });
});

void describe('parseLog', () => {
    void it('carries the last timestamp forward to lines without one', () => {
        const lines = parseLog(
            [
                '[26-Nov-2026 18:31:59 UTC] PHP Fatal error:  Uncaught PDOException',
                'Stack trace:',
                '#0 /var/www/src/Driver.php(33): PDO->__construct()',
            ].join('\n')
        );
        assert.deepEqual(
            lines.map((l) => [l.no, l.time, l.carried]),
            [
                [1, at('2026-11-26T18:31:59Z'), false],
                [2, at('2026-11-26T18:31:59Z'), true],
                [3, at('2026-11-26T18:31:59Z'), true],
            ]
        );
    });

    void it('carries the timestamp per compose service', () => {
        const lines = parseLog(
            [
                'db-1   | 2026-11-26T18:31:09.000000000Z ready',
                'app-1  | 2026-11-26T18:31:21.000000000Z AH00558: apache2',
                'db-1   | no timestamp here',
            ].join('\n')
        );
        assert.equal(lines[2].service, 'db-1');
        assert.equal(lines[2].time, at('2026-11-26T18:31:09Z'));
    });

    void it('marks access lines with their status and request time', () => {
        const slow = line(
            'app-1  | 2026-11-26T18:32:55.179672308Z 172.18.0.1 - - [26/Nov/2026:18:32:10 +0000] "GET /x HTTP/1.1" 200 378 "-" "UA"'
        );
        assert.equal(slow.status, 200);
        assert.equal(Math.round(requestMs(slow)! / 1000), 45);
        const plain = line(
            'app-1  | 2026-11-26T18:32:58.447790890Z [Thu Nov 26 18:32:58.447 2026] [core:notice] AH00094'
        );
        assert.equal(plain.status, undefined);
        assert.equal(requestMs(plain), undefined);
    });
});

void describe('isNotable', () => {
    const access = (status: number, receipt: string, done: string) =>
        line(
            `app-1  | 2026-11-26T${done}Z 172.18.0.1 - - [26/Nov/2026:${receipt} +0000] "GET /x HTTP/1.1" ${status} 3 "-" "UA"`
        );

    void it('keeps non-access lines, failed requests and slow requests', () => {
        assert.equal(
            isNotable(line('[26-Nov-2026 18:31:59 UTC] PHP Notice: x')),
            true
        );
        assert.equal(isNotable(access(404, '18:31:59', '18:31:59.100')), true);
        assert.equal(isNotable(access(200, '18:32:10', '18:32:55.100')), true);
    });

    void it('drops fast requests that succeeded', () => {
        assert.equal(isNotable(access(200, '18:31:59', '18:31:59.100')), false);
        assert.equal(isNotable(access(302, '18:31:59', '18:32:03.900')), false);
    });
});

void describe('inWindow', () => {
    void it('counts an access line whose request overlaps the window', () => {
        const slow = line(
            'app-1  | 2026-11-26T18:32:55.179672308Z 172.18.0.1 - - [26/Nov/2026:18:32:10 +0000] "GET /x HTTP/1.1" 200 378 "-" "UA"'
        );
        assert.equal(
            inWindow(
                slow,
                at('2026-11-26T18:32:20Z'),
                at('2026-11-26T18:32:30Z')
            ),
            true
        );
        assert.equal(
            inWindow(
                slow,
                at('2026-11-26T18:32:56Z'),
                at('2026-11-26T18:32:58Z')
            ),
            false
        );
    });
});

void describe('lifecycleKind', () => {
    void it('names stops, starts, kills and exits from several servers', () => {
        const cases: [string, string][] = [
            [
                '[Thu Nov 26 18:32:56.560938 2026] [mpm_prefork:notice] [pid 1:tid 1] AH00170: caught SIGWINCH, shutting down gracefully',
                'stop',
            ],
            [
                '2026-11-26 18:31:59 0 [Note] mariadbd (initiated by: unknown): Normal shutdown',
                'stop',
            ],
            [
                '2026-11-26 18:32:06 0 [Note] mariadbd: ready for connections.',
                'start',
            ],
            [
                '[Thu Nov 26 18:32:57.828228 2026] [mpm_prefork:notice] AH00163: Apache/2.4.67 configured -- resuming normal operations',
                'start',
            ],
            [
                '2026-11-26 18:31:59.123 UTC [1] LOG:  received fast shutdown request',
                'stop',
            ],
            [
                '2026-11-26 18:32:06.456 UTC [1] LOG:  database system is ready to accept connections',
                'start',
            ],
            ['Out of memory: Killed process 4242 (php-fpm)', 'killed'],
            ['app-1 exited with code 137', 'exit'],
        ];
        for (const [text, kind] of cases) {
            assert.equal(lifecycleKind(line(text)), kind, text);
        }
    });

    void it('ignores access lines and ordinary lines', () => {
        assert.equal(
            lifecycleKind(
                line(
                    '172.18.0.1 - - [26/Nov/2026:18:31:59 +0000] "POST /api/shutdown HTTP/1.1" 200 3'
                )
            ),
            undefined
        );
        assert.equal(
            lifecycleKind(
                line('[2026-11-26T18:31:36+00:00] app.ERROR: Unauthorized')
            ),
            undefined
        );
    });
});

void describe('toEntries and collapse', () => {
    void it('joins continuation lines to their entry and folds repeats ignoring times', () => {
        const lines = parseLog(
            [
                '[26-Nov-2026 18:32:00 UTC] PHP Fatal error:  getaddrinfo for db failed',
                'Stack trace:',
                '#0 /var/www/src/Driver.php(33): PDO->__construct()',
                '[26-Nov-2026 18:32:01 UTC] PHP Fatal error:  getaddrinfo for db failed',
                'Stack trace:',
                '#0 /var/www/src/Driver.php(33): PDO->__construct()',
                '[26-Nov-2026 18:32:02 UTC] PHP Warning: something else',
            ].join('\n')
        );
        const entries = toEntries(lines);
        assert.deepEqual(
            entries.map((e) => [e.head.no, e.rest.map((l) => l.no)]),
            [
                [1, [2, 3]],
                [4, [5, 6]],
                [7, []],
            ]
        );
        const folded = collapse(entries);
        assert.deepEqual(
            folded.map((g) => [g.entries[0].head.no, g.repeat, g.lastNo]),
            [
                [1, 2, 6],
                [7, 1, 7],
            ]
        );
    });

    void it('folds a repeated block of two entries', () => {
        const pair = (s: number) => [
            `[2026-11-26T18:31:3${s}.1+00:00] app.ERROR: Unauthorized [] []`,
            `[2026-11-26T18:31:3${s}.2+00:00] app.ERROR: #0 Subscriber->onControllerEvent()`,
        ];
        const lines = parseLog([...pair(1), ...pair(2), ...pair(3)].join('\n'));
        const folded = collapse(toEntries(lines));
        assert.equal(folded.length, 1);
        assert.equal(folded[0].entries.length, 2);
        assert.equal(folded[0].repeat, 3);
        assert.equal(folded[0].members.length, 6);
    });
});

void describe('timeline and findStretches', () => {
    const result = (
        status: string,
        startTime: string,
        duration: number,
        retry = 0
    ) => ({ status, startTime, duration, retry });
    const spec = (
        title: string,
        status: string,
        results: ReturnType<typeof result>[]
    ) => ({
        title,
        file: 'api/a.spec.ts',
        tests: [{ projectName: 'chromium', status, results }],
    });
    const report = {
        config: {
            rootDir: '/w/repo/e2e/tests',
            configFile: '/w/repo/e2e/playwright.config.ts',
        },
        suites: [
            {
                title: 'api/a.spec.ts',
                specs: [],
                suites: [
                    {
                        title: 'outer',
                        specs: [
                            spec('second', 'unexpected', [
                                result('failed', '2026-11-26T18:00:02Z', 500),
                            ]),
                            spec('first', 'expected', [
                                result('passed', '2026-11-26T18:00:01Z', 500),
                            ]),
                            spec('flaky', 'flaky', [
                                result('failed', '2026-11-26T18:00:03Z', 500),
                                result(
                                    'passed',
                                    '2026-11-26T18:00:04Z',
                                    500,
                                    1
                                ),
                            ]),
                            spec('skipped', 'skipped', [
                                result('skipped', '2026-11-26T18:00:05Z', 0),
                            ]),
                            spec('times out', 'unexpected', [
                                result('timedOut', '2026-11-26T18:00:06Z', 500),
                            ]),
                            spec('interrupted', 'unexpected', [
                                result(
                                    'interrupted',
                                    '2026-11-26T18:00:07Z',
                                    500
                                ),
                            ]),
                        ],
                    },
                ],
            },
        ],
    };

    void it('lists every attempt in start order with the lister ids', () => {
        const attempts = timeline(report);
        assert.deepEqual(
            attempts.map((a) => [a.n, a.id, a.status, a.retry, a.listed]),
            [
                [1, 'tests/api/a.spec.ts > outer > first', 'passed', 0, false],
                [2, 'tests/api/a.spec.ts > outer > second', 'failed', 0, true],
                [3, 'tests/api/a.spec.ts > outer > flaky', 'failed', 0, false],
                [4, 'tests/api/a.spec.ts > outer > flaky', 'passed', 1, false],
                [
                    5,
                    'tests/api/a.spec.ts > outer > skipped',
                    'skipped',
                    0,
                    false,
                ],
                [
                    6,
                    'tests/api/a.spec.ts > outer > times out',
                    'timedOut',
                    0,
                    true,
                ],
                [
                    7,
                    'tests/api/a.spec.ts > outer > interrupted',
                    'interrupted',
                    0,
                    false,
                ],
            ]
        );
        assert.equal(attempts[1].end - attempts[1].start, 500);
    });

    void it('ends a stretch at a pass, and lets skipped attempts neither end nor join one', () => {
        const attempts: Attempt[] = timeline(report);
        const stretches = findStretches(attempts);
        assert.deepEqual(
            stretches.map((s) => [
                s.index,
                s.attempts.map((a) => a.n),
                s.before?.n,
                s.after?.n,
            ]),
            [
                [1, [2, 3], 1, 4],
                [2, [6], 4, undefined],
            ]
        );
        assert.equal(attempts[1].stretch, 1);
        assert.equal(attempts[4].stretch, undefined);
    });
});

void describe('line ranges', () => {
    void it('collapses runs of line numbers', () => {
        assert.equal(lineRuns([3, 4, 5, 9, 11, 12]), 'L3-L5, L9, L11-L12');
    });

    void it('names one range per compose service', () => {
        const lines = parseLog(
            [
                'db-1   | 2026-11-26T18:31:59.8Z Normal shutdown',
                'db-1   | 2026-11-26T18:31:59.9Z Shutdown complete',
                'app-1  | 2026-11-26T18:31:59.7Z AH00558: apache2',
            ].join('\n')
        );
        assert.equal(windowRanges(lines), 'db-1 L1-L2, app-1 L3');
    });
});

void describe('log-windows.ts', () => {
    const run = (...args: string[]) =>
        spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

    void it('lays out the fixture run: stretches, markers and windows', () => {
        const out = run(
            path.join(FIXTURE, 'run'),
            path.join(FIXTURE, 'config.json')
        );
        assert.equal(out.status, 0, out.stderr);
        const text = out.stdout;
        const section = (n: number) =>
            text.slice(
                text.indexOf(`## ${n}.`),
                n < 4 ? text.indexOf(`## ${n + 1}.`) : undefined
            );

        assert.match(
            text,
            /app-logs\/missing\.log: MISSING from this artifact/
        );
        assert.match(
            section(1),
            /#2 S1 {2}FAIL {4}18:31:58\.983 18:31:59\.849 {2}tests\/api\/leave\.spec\.ts > leave > cancels leave/
        );
        assert.match(section(1), /#7 {5}skip/);
        assert.match(
            section(1),
            /S1: #2-#3, 2 failing.*after pass #1 ended 18:31:57\.500, until pass #4 started 18:32:06\.800/
        );
        assert.match(section(1), /S2: #5-#5, 1 failing/);

        assert.match(
            section(2),
            /\[stop\] during #2 S1 {2}L1: .*Normal shutdown/
        );
        assert.match(
            section(2),
            /\[start\] between #3 S1 and #4 {2}L3: .*ready for connections/
        );
        assert.match(
            section(2),
            /\[stop\] during #5 S2 {2}L10: .*caught SIGWINCH, shutting down gracefully/
        );

        const s1 = section(3).slice(0, section(3).indexOf('### S2'));
        const s2 = section(3).slice(section(3).indexOf('### S2'));
        assert.match(s1, /L1 \(#2 #3\): .*Normal shutdown/);
        assert.match(s1, /\[the entry above x2 in a row, last L8\]/);
        assert.match(s1, /L5: Next Doctrine/);
        assert.match(s1, /\[3 frame lines, L2-L4\]/);
        assert.doesNotMatch(s1, /leave-requests HTTP\/1\.1" 200/);
        assert.match(s1, /db-1 L1-L2, app-1 L4-L8: 1 other access line/);
        assert.match(s2, /L9 \(#5\): .*leave-period.*\[took 45\.2 s\]/);
        assert.match(s2, /L10 \(#5\): .*caught SIGWINCH/);
        assert.doesNotMatch(s2, /AH00163/);

        assert.match(
            section(4),
            /### #5 S2 failed tests\/api\/leave\.spec\.ts > leave > updates the leave period\n.*\n {2}app-logs\/containers\.log app-1 L9-L10: 0 other access lines; shown in S2: L9-L10/
        );
        assert.match(
            section(4),
            /### #2 S1 failed .*\n.*\n {2}app-logs\/containers\.log db-1 L1-L2, app-1 L4-L8: 1 other access line; shown in S1: L1-L2, L5-L8/
        );
    });

    void it('fails with a message when the run has no results.json', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'log-windows-'));
        try {
            const out = run(dir, path.join(FIXTURE, 'config.json'));
            assert.equal(out.status, 2);
            assert.match(out.stderr, /this run ran no tests/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    void it('prints usage without arguments', () => {
        const out = run();
        assert.equal(out.status, 2);
        assert.match(out.stderr, /Usage:/);
    });
});
