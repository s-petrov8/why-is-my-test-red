import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    parseNetwork,
    requestBody,
    requestLine,
    resourceName,
    traceRequests,
} from './trace-requests.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const traceDir = path.join(here, 'fixtures', 'trace-requests', 'trace');
const script = path.join(here, 'trace-requests.ts');
const BASE = 'http://localhost:8080/web/index.php';

void describe('traceRequests', () => {
    const lines = traceRequests(traceDir).split('\n');
    const requests = lines.filter((line) => /^\d{4}-/.test(line));

    void it('names the network files it merged', () => {
        assert.equal(
            lines[0],
            '7 requests from 3 network files (0-trace.network, 1-trace.network, 2-trace.network), by start time'
        );
    });

    void it('merges the contexts in start-time order', () => {
        assert.deepEqual(
            requests.map((line) => line.split('  ').slice(0, 2).join(' ')),
            [
                '2026-12-05T09:42:29.187Z 0',
                '2026-12-05T09:42:29.328Z 0',
                '2026-12-05T09:42:29.604Z 1',
                '2026-12-05T09:42:31.069Z 1',
                '2026-12-05T09:42:31.069Z 1',
                '2026-12-05T09:42:31.500Z 1',
                '2026-12-05T09:42:41.179Z 0',
            ]
        );
    });

    void it('breaks a tie in start time by the monotonic clock', () => {
        assert.match(requests[3], /GET NO RESPONSE/);
        assert.match(requests[4], /POST 400/);
    });

    void it('prints method, status, duration, URL and the response file', () => {
        assert.equal(
            requests[0],
            `2026-12-05T09:42:29.187Z  0  GET 200  41ms  ${BASE}/api/v2/leave/leave-types?limit=50  resources/4444444444444444444444444444444444444444.json`
        );
    });

    void it('shows a request that got no response with its network error', () => {
        assert.equal(
            requests[3],
            `2026-12-05T09:42:31.069Z  1  GET NO RESPONSE (net::ERR_SOCKET_NOT_CONNECTED)  -  ${BASE}/api/v2/leave/leave-period`
        );
    });

    void it('reads a request body from resources/', () => {
        const after = (n: number): string =>
            lines[lines.indexOf(requests[n]) + 1];
        assert.equal(
            after(1),
            '    body: { "username": "FixtureUser", "password": "fixture-pass", "status": true }'
        );
        assert.equal(
            after(2),
            '    body: _token=abc123&username=FixtureUser&password=fixture-pass'
        );
    });

    void it('shortens a long body and names its file', () => {
        const body = lines[lines.indexOf(requests[4]) + 1];
        assert.match(
            body,
            /^ {4}body: \{ "leaveTypeId": 1, .{150,}… \(\d+ characters: resources\/1{40}\.json\)$/
        );
        assert.ok(body.length < 300);
    });

    void it('names a binary body instead of printing it', () => {
        assert.equal(
            lines[lines.indexOf(requests[5]) + 1],
            '    body: (binary, 4 bytes: resources/3333333333333333333333333333333333333333.bin)'
        );
    });

    void it('prints an inline DELETE body and no body for a GET', () => {
        assert.equal(lines.at(-1), '    body: {"ids":[102]}');
        assert.doesNotMatch(lines[lines.indexOf(requests[0]) + 1], /body:/);
    });
});

void describe('parseNetwork', () => {
    void it('skips a cut-off line and events other than resource snapshots', () => {
        const text = [
            '{"type":"other"}',
            '{"type":"resource-snapshot","snapshot":{"startedDateTime":"2026-12-05T09:00:00.000Z","time":5,"request":{"method":"GET","url":"u"},"response":{"status":204,"content":{}}}}',
            '{"type":"resource-snapsh',
        ].join('\n');
        const requests = parseNetwork(text, '3');
        assert.equal(requests.length, 1);
        assert.equal(
            requestLine(requests[0]),
            '2026-12-05T09:00:00.000Z  3  GET 204  5ms  u'
        );
    });
});

void describe('resourceName', () => {
    void it('accepts a plain file name and nothing that leaves resources/', () => {
        assert.equal(resourceName('ab12.json'), 'ab12.json');
        for (const name of ['../x.json', '..', 'a/b.json', '/etc/hosts', 7]) {
            assert.equal(resourceName(name), undefined, String(name));
        }
    });

    void it('keeps a body file named outside resources/ unread', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'trace-requests-'));
        writeFileSync(path.join(dir, 'outside.txt'), 'not for the trace');
        const line = JSON.stringify({
            type: 'resource-snapshot',
            snapshot: {
                startedDateTime: '2026-12-05T09:00:00.000Z',
                time: 1,
                request: {
                    method: 'POST',
                    url: 'u',
                    postData: { text: '', _sha1: '../outside.txt' },
                },
                response: { status: 200, content: { _sha1: '../x.json' } },
            },
        });
        const [request] = parseNetwork(line, '0');
        const body = requestBody(request, dir);
        rmSync(dir, { recursive: true, force: true });
        assert.equal(request.responseFile, undefined);
        assert.equal(body, '(empty)');
    });
});

void describe('traceRequests ordering', () => {
    void it('orders files by number and puts a request with no start time last', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'trace-requests-'));
        mkdirSync(path.join(dir, 'resources'));
        const snapshot = (started: string, url: string): string =>
            JSON.stringify({
                type: 'resource-snapshot',
                snapshot: {
                    startedDateTime: started,
                    time: 1,
                    request: { method: 'GET', url },
                    response: { status: 200, content: {} },
                },
            });
        writeFileSync(
            path.join(dir, '10-trace.network'),
            `${snapshot('', 'none')}\n${snapshot('2026-12-05T09:00:02.000Z', 'late')}\n`
        );
        writeFileSync(
            path.join(dir, '2-trace.network'),
            `${snapshot('2026-12-05T09:00:01.000Z', 'early')}\n`
        );
        const lines = traceRequests(dir).split('\n');
        rmSync(dir, { recursive: true, force: true });
        assert.match(lines[0], /\(2-trace\.network, 10-trace\.network\)/);
        assert.deepEqual(
            lines.slice(1).map((line) => line.split('  ').at(-1)),
            ['early', 'late', 'none']
        );
    });
});

void describe('trace-requests command', () => {
    void it('prints the merged list', () => {
        const run = spawnSync(process.execPath, [script, traceDir], {
            encoding: 'utf8',
        });
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /^7 requests from 3 network files/);
    });

    void it('exits 2 on a folder with no network file', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'trace-requests-'));
        const run = spawnSync(process.execPath, [script, dir], {
            encoding: 'utf8',
        });
        rmSync(dir, { recursive: true, force: true });
        assert.equal(run.status, 2);
        assert.match(run.stderr, /no \*\.network file/);
    });
});

void describe('the trace of a newer Playwright', () => {
    void it('names a body by its path in the trace', () => {
        const line = JSON.stringify({
            type: 'resource-snapshot',
            snapshot: {
                request: {
                    method: 'POST',
                    url: '/orders',
                    postData: { text: '', _file: 'resources/a1.json' },
                },
                response: {
                    status: 201,
                    content: { _file: 'resources/b2.json' },
                },
            },
        });
        const [request] = parseNetwork(line, '0');
        assert.equal(request.requestFile, 'a1.json');
        assert.equal(request.responseFile, 'b2.json');
    });

    void it('ignores a path that leads elsewhere', () => {
        const line = JSON.stringify({
            type: 'resource-snapshot',
            snapshot: {
                response: { content: { _file: 'resources/../../x.json' } },
            },
        });
        assert.equal(parseNetwork(line, '0')[0].responseFile, undefined);
    });
});
