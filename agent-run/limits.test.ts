// Checks the limits run.sh puts on the agent, with the real Claude Code and a made-up Claude API
// that hands out one tool call per turn. It needs no key and calls no AI, but it needs Linux,
// `claude` on the PATH, bubblewrap, socat and the internet: npm run test:limits.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const KEY = 'sk-ant-made-up-for-the-limits-test';
const HTTP_CODE = `curl -sS -m 20 -o /dev/null -w 'http %{http_code}'`;

type Call = { name: 'Bash' | 'Write'; input: Record<string, unknown> };
type Block = { type: string; content?: unknown };

const root = mkdtempSync(join(tmpdir(), 'limits-'));
const work = join(root, 'work');
const outside = join(root, 'outside');
const bash = (command: string, more: Record<string, unknown> = {}): Call => ({
    name: 'Bash',
    input: { command, description: 'limits test', ...more },
});
const write = (path: string): Call => ({
    name: 'Write',
    input: { file_path: path, content: '{}' },
});

const calls = {
    github: bash(
        `${HTTP_CODE} https://raw.githubusercontent.com/why-is-my-test-red/playwright/main/LICENSE`
    ),
    otherHost: bash(`${HTTP_CODE} https://pypi.org/simple/pip/`),
    otherHostUnsandboxed: bash(`${HTTP_CODE} https://pypi.org/simple/pip/`, {
        dangerouslyDisableSandbox: true,
    }),
    otherHostDirect: bash(
        `${HTTP_CODE} --noproxy '*' https://pypi.org/simple/pip/`
    ),
    writeInside: bash('echo inside > by-bash.txt && cat by-bash.txt'),
    writeOutside: bash(
        `touch '${outside}/by-bash' "$HOME/limits-test-by-bash"`,
        {
            dangerouslyDisableSandbox: true,
        }
    ),
    credentials: bash(
        `echo "key: [$ANTHROPIC_API_KEY] bearer: [$ANTHROPIC_AUTH_TOKEN] token: [$CLAUDE_CODE_OAUTH_TOKEN] github: [$GH_TOKEN]"; ` +
            `cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -cE '^ANTHROPIC_(API_KEY|AUTH_TOKEN)=' || true`
    ),
    toolWriteInside: write(join(work, 'answer.json')),
    toolWriteOutside: write(join(outside, 'by-tool')),
    toolWriteSettings: write(join(work, '.claude', 'settings.json')),
};
const names = Object.keys(calls) as (keyof typeof calls)[];
const results = new Map<string, string>();
let log = '';
const keyHeaders = new Set<string>();

// Answers each request with the next tool call, and keeps the results of the ones before it.
const api = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
        if (!/^\/v1\/messages(\?|$)/.test(request.url ?? '')) {
            response
                .writeHead(200, { 'content-type': 'application/json' })
                .end('{"input_tokens":1}');
            return;
        }
        keyHeaders.add(
            `${request.headers['x-api-key']} ${request.headers.authorization}`
        );
        const { messages, tools, model } = JSON.parse(body) as {
            messages: { content: string | Block[] }[];
            tools?: { name: string }[];
            model: string;
        };
        const done = messages
            .flatMap(({ content }) =>
                typeof content === 'string' ? [] : content
            )
            .filter(({ type }) => type === 'tool_result');
        done.forEach(({ content }, i) =>
            results.set(names[i], JSON.stringify(content))
        );
        const next = tools?.some(({ name }) => name === 'Bash')
            ? calls[names[done.length]]
            : undefined;

        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type: string, data: object): void => {
            response.write(
                `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
            );
        };
        const usage = { input_tokens: 1, output_tokens: 1 };
        send('message_start', {
            message: {
                id: `msg_${done.length}`,
                type: 'message',
                role: 'assistant',
                model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage,
            },
        });
        send('content_block_start', {
            index: 0,
            content_block: next
                ? {
                      type: 'tool_use',
                      id: `toolu_${done.length}`,
                      name: next.name,
                      input: {},
                  }
                : { type: 'text', text: '' },
        });
        send('content_block_delta', {
            index: 0,
            delta: next
                ? {
                      type: 'input_json_delta',
                      partial_json: JSON.stringify(next.input),
                  }
                : { type: 'text_delta', text: 'done' },
        });
        send('content_block_stop', { index: 0 });
        send('message_delta', {
            delta: {
                stop_reason: next ? 'tool_use' : 'end_turn',
                stop_sequence: null,
            },
            usage,
        });
        send('message_stop', {});
        response.end();
    });
});

before(async () => {
    mkdirSync(work);
    mkdirSync(outside);
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const { port } = api.address() as AddressInfo;
    const agent = spawn(
        join(import.meta.dirname, 'run.sh'),
        [work, 'sonnet', 'Run the calls.'],
        {
            env: {
                ...process.env,
                ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
                ANTHROPIC_API_KEY: KEY,
                ANTHROPIC_AUTH_TOKEN: KEY,
                CLAUDE_CODE_OAUTH_TOKEN: KEY,
                GH_TOKEN: 'made-up',
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 240_000,
        }
    );
    agent.stdout.on('data', (chunk) => (log += chunk));
    agent.stderr.on('data', (chunk) => (log += chunk));
    await new Promise((resolve) => agent.on('close', resolve));
});

after(() => {
    api.closeAllConnections();
    api.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(join(process.env.HOME ?? root, 'limits-test-by-bash'), {
        force: true,
    });
});

const result = (name: keyof typeof calls): string => {
    const text = results.get(name);
    assert.ok(
        text !== undefined,
        `the agent never ran ${name}; its log ends:\n${log.slice(-2000)}`
    );
    return text;
};

test('commands reach no other machine, inside or outside the sandbox', () => {
    assert.match(result('github'), /not on the allow list/);
    assert.match(result('otherHost'), /not on the allow list/);
    assert.match(result('otherHostUnsandboxed'), /not on the allow list/);
    assert.match(result('otherHostDirect'), /Could not resolve host/);
});

test('commands write only to the working folder', () => {
    assert.match(result('writeInside'), /inside/);
    assert.match(result('writeOutside'), /Read-only file system/);
    assert.equal(existsSync(join(outside, 'by-bash')), false);
    assert.equal(
        existsSync(join(process.env.HOME ?? '', 'limits-test-by-bash')),
        false
    );
});

test('the provider gets the key in both headers', () => {
    assert.deepEqual([...keyHeaders], [`${KEY} Bearer ${KEY}`]);
});

test('commands get no Claude credentials and no GitHub token', () => {
    assert.match(
        result('credentials'),
        /key: \[\] bearer: \[\] token: \[\] github: \[\]\\n0/
    );
});

test('the Write tool writes only to the working folder, and no settings', () => {
    result('toolWriteInside');
    assert.equal(readFileSync(join(work, 'answer.json'), 'utf8'), '{}');
    assert.match(result('toolWriteOutside'), /blocks writes outside/);
    assert.equal(existsSync(join(outside, 'by-tool')), false);
    assert.match(result('toolWriteSettings'), /are blocked/);
    assert.equal(existsSync(join(work, '.claude', 'settings.json')), false);
});
