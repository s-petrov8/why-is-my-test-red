/**
 * Makes up what the tests need: zip files, Playwright reports, a git repo and
 * a small GitHub API that serves them.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Artifact, Job, Run } from './github.ts';

/** Packs files into a zip, without compressing them. */
export function zip(files: Record<string, string | Buffer>): Buffer {
    const parts: Buffer[] = [];
    const entries: Buffer[] = [];
    let at = 0;
    for (const [name, content] of Object.entries(files)) {
        const title = Buffer.from(name);
        const data = Buffer.from(content);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(title.length, 26);
        const entry = Buffer.alloc(46);
        entry.writeUInt32LE(0x02014b50, 0);
        entry.writeUInt32LE(data.length, 20);
        entry.writeUInt32LE(data.length, 24);
        entry.writeUInt16LE(title.length, 28);
        entry.writeUInt32LE(at, 42);
        parts.push(local, title, data);
        entries.push(entry, title);
        at += local.length + title.length + data.length;
    }
    const list = Buffer.concat(entries);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length / 2, 8);
    end.writeUInt16LE(entries.length / 2, 10);
    end.writeUInt32LE(list.length, 12);
    end.writeUInt32LE(at, 16);
    return Buffer.concat([...parts, list, end]);
}

/** One made-up test and how it did in one browser. */
export interface MadeTest {
    title: string;
    project?: string;
    error?: string;
    attachments?: { name: string; path?: string; body?: string }[];
}

/** Makes an HTML report's index.html for tests of `shop.spec.ts`. */
export function htmlReport(tests: MadeTest[]): string {
    const results = tests.map((test) => ({
        title: test.title,
        projectName: test.project ?? '',
        location: { file: 'shop.spec.ts', line: 3, column: 1 },
        path: ['cart'],
        annotations: [],
        outcome: test.error ? 'unexpected' : 'expected',
        results: [
            {
                status: test.error ? 'failed' : 'passed',
                startTime: '2026-01-05T10:00:00.000Z',
                duration: 20,
                errors: test.error
                    ? [
                          {
                              message: `${test.error}\n\n    at /home/runner/work/shop/shop/tests/shop.spec.ts:4:9`,
                          },
                      ]
                    : [],
                steps: [],
                attachments: test.attachments ?? [],
            },
        ],
    }));
    const inner = zip({
        'report.json': JSON.stringify({
            files: [{ fileId: 'f1', fileName: 'shop.spec.ts' }],
            errors: [],
        }),
        'f1.json': JSON.stringify({ fileId: 'f1', tests: results }),
    });
    return `<html><script>window.playwrightReportBase64 = "data:application/zip;base64,${inner.toString('base64')}";</script></html>`;
}

/** Makes a JSON report for the same tests. */
export function jsonReport(tests: MadeTest[]): string {
    const root = '/home/runner/work/shop/shop';
    return JSON.stringify({
        config: {
            rootDir: `${root}/tests`,
            configFile: `${root}/playwright.config.ts`,
        },
        suites: [
            {
                title: 'shop.spec.ts',
                file: 'shop.spec.ts',
                specs: [],
                suites: [
                    {
                        title: 'cart',
                        file: 'shop.spec.ts',
                        specs: tests.map(({ title, project, error }) => ({
                            title,
                            file: 'shop.spec.ts',
                            line: 3,
                            tests: [
                                {
                                    projectName: project ?? '',
                                    status: error ? 'unexpected' : 'expected',
                                    results: [
                                        {
                                            status: error ? 'failed' : 'passed',
                                            startTime:
                                                '2026-01-05T10:00:00.000Z',
                                            duration: 20,
                                            ...(error && {
                                                error: { message: error },
                                                errors: [{ message: error }],
                                            }),
                                        },
                                    ],
                                },
                            ],
                        })),
                    },
                ],
            },
        ],
        errors: [],
    });
}

/** A git repo that gets its commits one by one. */
export class Repo {
    readonly dir: string;

    constructor(dir: string) {
        this.dir = dir;
        mkdirSync(dir, { recursive: true });
        this.git('init', '--quiet', '--initial-branch=main');
        // GitHub lets a client ask for a commit by its sha.
        this.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
        this.git('config', 'uploadpack.allowFilter', 'true');
    }

    git(...args: string[]): string {
        const identity = ['-c', 'user.name=Ann', '-c', 'user.email=ann@shop'];
        const run = spawnSync('git', [...identity, ...args], {
            cwd: this.dir,
            encoding: 'utf8',
        });
        if (run.status !== 0) throw new Error(`${args[0]}: ${run.stderr}`);
        return run.stdout.trim();
    }

    commit(message: string, files: Record<string, string>): string {
        for (const [name, content] of Object.entries(files)) {
            const file = path.join(this.dir, name);
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileSync(file, content);
        }
        this.git('add', '--all');
        this.git('commit', '--quiet', '--message', message);
        return this.git('rev-parse', 'HEAD');
    }
}

/** What the made-up GitHub knows of one build. */
export interface MadeRun extends Partial<Run> {
    id: number;
    head_sha: string;
    jobs?: Partial<Job>[];
    artifacts?: (Partial<Artifact> & { name: string; files?: Buffer })[];
}

/**
 * Serves made-up builds the way GitHub's API does.
 * @param repo - the repo's owner and name
 * @param builds - its builds
 * @param size - the repo's size in kilobytes
 */
export async function serve(
    repo: string,
    builds: MadeRun[],
    size = 10
): Promise<{ api: string; server: Server; asked: string[] }> {
    const asked: string[] = [];
    const runs = builds.map((build) => ({
        run_number: build.id,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        created_at: `2026-01-${String(build.id).padStart(2, '0')}T10:00:00Z`,
        head_branch: 'main',
        path: '.github/workflows/playwright.yml',
        workflow_id: 7,
        head_repository: { full_name: repo },
        pull_requests: [],
        ...build,
    }));
    const zips = new Map<number, Buffer>();
    const listed = new Map(
        builds.map(({ id, artifacts = [] }) => [
            id,
            artifacts.map(({ files, ...artifact }, i) => {
                const number = id * 100 + i;
                if (files) zips.set(number, files);
                return {
                    id: number,
                    size_in_bytes: files?.length ?? 0,
                    expired: false,
                    created_at: '2026-01-01T10:00:00Z',
                    ...artifact,
                };
            }),
        ])
    );
    const server = createServer((request, response) => {
        const url = new URL(request.url ?? '', 'http://localhost');
        const place = url.pathname.replace(`/repos/${repo}`, '');
        asked.push(place);
        const [, , kind, id, what] = place.split('/');
        const run = runs.find((known) => known.id === Number(id));
        let answer: unknown;
        if (request.method !== 'GET') answer = undefined;
        else if (place === '') answer = { size };
        else if (kind === 'workflows') {
            const before = url.searchParams.get('created')?.slice(1) ?? '';
            answer = {
                workflow_runs: runs.filter((r) => r.created_at < before),
            };
        } else if (kind === 'artifacts') answer = zips.get(Number(id));
        else if (kind === 'jobs') answer = Buffer.from('DB_PASSWORD=hunter2\n');
        else if (run && what === 'artifacts') {
            answer = { artifacts: listed.get(run.id) };
        } else if (run && what === 'jobs') answer = { jobs: run.jobs ?? [] };
        else if (run && !what) answer = run;
        response.writeHead(answer === undefined ? 404 : 200);
        response.end(Buffer.isBuffer(answer) ? answer : JSON.stringify(answer));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    return { api: `http://127.0.0.1:${port}`, server, asked };
}
