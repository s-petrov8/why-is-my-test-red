/**
 * Gets everything the analyser needs before it starts, so the AI itself runs
 * without a network and without a GitHub token. It downloads the failing
 * build's reports, walks back through earlier builds until each failing test
 * has one where it passed, clones the code, masks secrets, and writes it all
 * into the working folder the way SKILL.md's steps expect it. It uses no AI
 * and only reads from GitHub.
 *
 * Usage: GH_TOKEN=... node skills/failure-analyser/scripts/prepare.ts \
 *            <empty working folder> --repo <owner/repo> --run <run id>
 *
 * prepared.json says what was found. When its `explain` is false there is
 * nothing for the AI to explain, such as a build without a Playwright report:
 * then answer.json and report.json are written here, with a note for people.
 */
import { spawnSync } from 'node:child_process';
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseConfig, type AnalyserConfig } from './config.ts';
import {
    collect,
    MAX_TESTS,
    RECORD,
    writeEvidence,
    type Evidence,
    type Unpacked,
} from './evidence.ts';
import { GitHub, type Artifact, type Job, type Run } from './github.ts';
import {
    failingProjects,
    historyOutcomes,
    reportTests,
    REPORT,
    stripAnsi,
} from './history-outcomes.ts';
import { maskText } from './mask.ts';
import { specFiles, type JsonReport } from './playwright-reports.ts';
import { AmbiguousTestRoot, readReport, testRoot } from './test-root.ts';
import { readZip } from './zip.ts';

const CONFIG = '.github/why-is-my-test-red.yml';

/** The most earlier builds on the failing build's line that are looked at. */
const MAX_BUILDS = 30;

/**
 * How many earlier builds are downloaded together after the first. The first
 * one is read alone, because that is often where the tests last passed.
 */
const BUILDS_AT_ONCE = 6;

/** Builds are downloaded together up to this size, in bytes, as they are held in memory. */
const MAX_AT_ONCE = 2 ** 30;

/** An artifact above this size, in bytes, isn't downloaded. */
const MAX_ARTIFACT = 1.5 * 2 ** 30;

/** Above this size, in bytes, only an artifact named like a report is opened. */
const MAX_UNLIKELY = 100 * 2 ** 20;

/** A repo above this size, in megabytes, is cloned without its old files. */
const LARGE_REPO = 500;

/** How much of the end of a long job log is kept, in characters. */
const LOG_LENGTH = 5_000_000;

const LIKELY = /report|playwright|e2e|blob|test|trace|evidence|result/i;

/** What this workflow itself uploads. */
const OWN = /^(?:analysis-\d+|why-is-my-test-red-.*)$/;

const here = path.dirname(fileURLToPath(import.meta.url));

export interface Options {
    folder: string;
    repo: string;
    run: number;
    token: string;
    api: string;
    server: string;
    /** The run this script runs in, and the commit it built. */
    current: { run: number; sha: string };
    /** How long to wait before asking GitHub again, in milliseconds. */
    pause?: number;
}

/** One earlier build that counts, as last-passes.json and the walk use it. */
interface Earlier {
    run: Run;
    app: string;
    outcomes: Map<string, string>;
    hasReport: boolean;
}

/** One failing test in last-passes.json. */
interface LastPass {
    test: string;
    last_passed: { run_id: number; ohrm_sha: string; test_sha: string } | null;
    commits_since_last_pass: number | null;
    /** The files with the changes since then. */
    changes: string[];
    no_pass: string | null;
}

/** Raised when there is nothing for the AI to explain. */
class Finished extends Error {}

/** Runs git in one folder, with the token only in its own environment. */
class Clone {
    readonly dir: string;
    /** Whether git left out the content of old files. */
    partial = false;
    private readonly env: NodeJS.ProcessEnv;
    private readonly lines = new Map<string, Set<string>>();

    constructor(dir: string, url: string, server: string, token: string) {
        this.dir = dir;
        const login = Buffer.from(`x-access-token:${token}`).toString('base64');
        const signIn = token !== '' && url.startsWith('https://');
        this.env = {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            ...(signIn && {
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: `http.${server}/.extraheader`,
                GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${login}`,
            }),
        };
        mkdirSync(dir, { recursive: true });
        this.git('init', '--quiet');
        this.git('remote', 'add', 'origin', url);
    }

    private run(args: string[], input?: string) {
        return spawnSync('git', ['-C', this.dir, ...args], {
            encoding: 'utf8',
            env: this.env,
            input,
            maxBuffer: 2 ** 30,
            timeout: 900_000,
        });
    }

    git(...args: string[]): string {
        const { status, stdout, stderr, error } = this.run(args);
        if (status === 0) return stdout;
        const reason = (error?.message ?? stderr).trim();
        throw new Error(`git ${args[0]} failed: ${maskText(reason)}`);
    }

    try(...args: string[]): string | undefined {
        const { status, stdout } = this.run(args);
        return status === 0 ? stdout : undefined;
    }

    /**
     * Tells whether a commit is in the history of another, which the clone
     * holds in full. It looks the commit up in a list: asked about a commit it
     * doesn't have, `git merge-base` in a partial clone downloads that commit
     * with all its history.
     */
    isAncestor(older: string, newer: string): boolean {
        let line = this.lines.get(newer);
        if (!line) {
            line = new Set(this.git('rev-list', newer).split('\n'));
            this.lines.set(newer, line);
        }
        return line.has(older);
    }

    /**
     * Downloads what the changes of a range need in one go. Without it, git
     * asks for the files of each commit separately.
     */
    fetchChanges(range: string): void {
        if (!this.partial) return;
        const wanted = new Set<string>();
        const raw = ['--raw', '--no-abbrev', '--no-renames', '--format='];
        for (const line of this.git('log', ...raw, range).split('\n')) {
            const [, mode, before, after] =
                /^:\d+ (\d+) ([0-9a-f]+) ([0-9a-f]+) /.exec(line) ?? [];
            // A submodule's commit is in another repo.
            if (!mode || mode === '160000') continue;
            for (const sha of [before, after]) {
                if (!/^0+$/.test(sha)) wanted.add(sha);
            }
        }
        const here = this.git(
            'cat-file',
            '--batch-all-objects',
            '--unordered',
            '--batch-check=%(objectname)'
        );
        for (const sha of here.split('\n')) wanted.delete(sha);
        if (wanted.size === 0) return;
        // When this fails, git log still gets the files one commit at a time.
        this.run(
            [
                '-c',
                'fetch.negotiationAlgorithm=noop',
                'fetch',
                '--quiet',
                '--no-tags',
                '--no-write-fetch-head',
                '--filter=blob:none',
                '--stdin',
                'origin',
            ],
            `${[...wanted].join('\n')}\n`
        );
    }

    /**
     * Makes git say at once that an old file's content is missing. The AI has
     * no network, so a download that git starts for it only costs time.
     */
    stopDownloads(): void {
        if (!this.partial) return;
        for (const key of ['promisor', 'partialclonefilter']) {
            this.try('config', '--unset-all', `remote.origin.${key}`);
        }
        this.try('config', '--unset-all', 'extensions.partialClone');
    }
}

function isSha(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

function plural(count: number, word: string): string {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** An artifact's name without the number of the attempt that uploaded it. */
function nameOf({ name }: Artifact): string {
    return name.replace(/[-_]*attempt[-_]*\d+/i, '');
}

/** An artifact's name without any number, which can differ between builds. */
function family(name: string): string {
    return name.replace(/\d+/g, '#');
}

/** Keeps the newest artifact of each name, without this workflow's own. */
export function newest(artifacts: Artifact[]): Artifact[] {
    const kept = new Map<string, Artifact>();
    for (const artifact of artifacts) {
        const { name, created_at } = artifact;
        if (OWN.test(name)) continue;
        const known = kept.get(nameOf(artifact));
        if (known && (known.created_at ?? '') > (created_at ?? '')) continue;
        kept.set(nameOf(artifact), artifact);
    }
    return [...kept.values()].sort((a, b) =>
        a.name.localeCompare(b.name, 'en', { numeric: true })
    );
}

/** Names the test code of a project without a config, as git pathspecs. */
export function defaultTestPaths(specs: string[]): string[] {
    const folders = specs.map((file) => file.split('/').slice(0, -1).join('/'));
    if (folders.length === 0 || folders.includes('')) {
        return [':(glob)**/*.spec.*', ':(glob)**/*.test.*'];
    }
    const sorted = [...new Set(folders)].sort();
    const top = sorted.filter(
        (folder) => !sorted.some((other) => folder.startsWith(`${other}/`))
    );
    // One folder per page of the app says less than the folder they are all in.
    let shared = top[0].split('/');
    for (const folder of top) {
        const parts = folder.split('/');
        shared = shared.filter((part, i) =>
            shared.slice(0, i + 1).every((p, j) => p === parts[j])
        );
    }
    const paths = shared.length > 0 ? [shared.join('/')] : top;
    return [...paths, ':(glob)**/playwright*.config.*'];
}

class Preparation {
    private readonly options: Options;
    private readonly github: GitHub;
    /** What a reader of the answer should know, such as a report that can't be read. */
    private readonly notes: string[] = [];
    private readonly checkout: string;
    private tests!: Clone;
    private run!: Run;
    private jobs: Job[] = [];
    private sha = '';
    private isMerge = false;

    constructor(options: Options) {
        this.options = options;
        const { api, repo, token, pause } = options;
        this.github = new GitHub(api, repo, token, pause);
        const name = repo.split('/')[1];
        this.checkout = `/home/runner/work/${name}/${name}`;
    }

    private file(...parts: string[]): string {
        return path.join(this.options.folder, ...parts);
    }

    private write(name: string, content: unknown): void {
        const file = this.file(name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(
            file,
            typeof content === 'string'
                ? content
                : `${JSON.stringify(content, null, 4)}\n`
        );
    }

    /** Runs one of the skill's scripts and keeps what it prints in a file. */
    private script(name: string, args: string[], output: string): void {
        const { stdout, stderr, status } = spawnSync(
            process.execPath,
            [path.join(here, name), ...args],
            { encoding: 'utf8', cwd: this.options.folder, maxBuffer: 2 ** 30 }
        );
        this.write(output, stdout + (stderr && `\n${stderr}`));
        if (status !== 0) {
            this.notes.push(`${name} failed: ${stderr.trim()}`);
        }
    }

    async prepare(): Promise<boolean> {
        const { folder, run } = this.options;
        mkdirSync(folder, { recursive: true });
        if (readdirSync(folder).length > 0) {
            throw new Error(`${folder} is not empty`);
        }
        this.run = await this.github.run(run);
        this.jobs = await this.github.jobs(run);
        let explain = true;
        try {
            await this.fill();
        } catch (error) {
            if (!(error instanceof Finished)) throw error;
            explain = false;
            this.finish(error.message);
        }
        this.tests.stopDownloads();
        this.write('prepared.json', {
            explain,
            test_repo: this.options.repo,
            event: this.run.event,
            built_commit: this.sha,
            github_merge_commit: this.isMerge,
            notes: this.notes,
        });
        return explain;
    }

    /** Writes the answer and the report for a build with nothing to explain. */
    private finish(note: string): void {
        const { id, run_number: number, created_at } = this.run;
        const printed = existsSync(this.file('tests-run.txt'))
            ? readFileSync(this.file('tests-run.txt'), 'utf8')
            : '';
        const stopped = /^"stopped_early": (.*)$/m.exec(printed)?.[1] ?? '[]';
        this.write('answer.json', {
            schema_version: 2,
            failing_build: id,
            stopped_early: JSON.parse(stopped),
            groups: [],
        });
        this.write('report.json', {
            repo: this.options.repo,
            failing_build: { run_id: id, number, created_at, state: 'failed' },
            stopped_early: null,
            note,
            groups: [],
        });
    }

    private failedJobs(): Job[] {
        return this.jobs.filter(({ conclusion }) =>
            ['failure', 'timed_out', 'cancelled'].includes(conclusion ?? '')
        );
    }

    /** Names the step that failed, for a build whose tests don't explain it. */
    private failedStep(): string {
        const [job] = this.failedJobs();
        if (!job) return 'No job of this build failed.';
        const step = job.steps?.find(
            ({ conclusion }) =>
                conclusion === 'failure' || conclusion === 'cancelled'
        );
        const word = job.conclusion === 'failure' ? 'failed' : 'was stopped';
        return step
            ? `The job "${job.name}" ${word} in the step "${step.name}".`
            : `The job "${job.name}" ${word}.`;
    }

    private async fill(): Promise<void> {
        const { repo, run, server, folder } = this.options;
        const { github } = this;

        await this.clone();
        this.write('run-failing.json', {
            databaseId: run,
            number: this.run.run_number,
            headSha: this.sha,
            headBranch: this.run.head_branch,
            conclusion: this.run.conclusion ?? 'failure',
            createdAt: this.run.created_at,
            jobs: this.jobs,
        });
        await this.jobLogs();

        const given = await this.config();
        const prefix = given?.artifact_prefix ?? 'report-';
        const artifacts = newest(await github.artifacts(run));
        const { unpacked, notes } = await this.download(artifacts, given);
        this.notes.push(...notes);
        const repoFiles = this.files(this.sha);
        const { evidence, problems } = collect(
            unpacked,
            prefix,
            this.checkout,
            () => repoFiles
        );
        this.notes.push(...problems);
        if (evidence.length === 0) this.noReport(artifacts, problems);

        const root = this.root(evidence, repoFiles);
        this.write('test-root.txt', `${root}\n`);
        const specs = evidence.flatMap(({ report }) =>
            readReport(report).specFiles.map((file) =>
                path.posix.normalize(root + file)
            )
        );
        const config: AnalyserConfig = {
            test_paths: defaultTestPaths(specs),
            logs: [],
            ...given,
            test_workflow: path.posix.basename(this.run.path.split('@')[0]),
            artifact_prefix: prefix,
        };
        this.write('config.json', config);

        const failing = this.file('evidence', 'failing');
        const leftOut = evidence
            .map((item) =>
                writeEvidence(
                    item,
                    failing,
                    this.file('traces'),
                    this.record(this.sha)
                )
            )
            .reduce((sum, count) => sum + count, 0);
        if (leftOut > 0) {
            this.notes.push(
                `${plural(leftOut, 'failing test')} beyond the first ${MAX_TESTS} of a report have no screenshots, snapshots or traces here`
            );
        }

        const reports = evidence.map(({ report }) => report);
        const files = evidence.map((item) =>
            path.join('evidence', 'failing', item.folder, REPORT)
        );
        this.script('tests-run.ts', files, 'tests-run.txt');
        const projects = failingProjects(reports);
        const several =
            new Set(
                reports.flatMap((report) =>
                    reportTests(report).entries.map((e) => e.test.projectName)
                )
            ).size > 1;
        this.write(
            'failing-tests.txt',
            [...projects]
                .map(([id, { fails, passes }]) => {
                    if (!several) return `${id}\n`;
                    const rest =
                        passes.length > 0
                            ? `, passes in ${passes.join(', ')}`
                            : '';
                    return `${id}\n    fails in ${fails.join(', ')}${rest}\n`;
                })
                .join('')
        );
        if (projects.size === 0) this.noFailingTest(reports);

        evidence.forEach((item, i) => {
            const name = item.folder;
            this.script(
                'source-lines.ts',
                [files[i], 'repos/tests', root],
                `source-lines-${name}.txt`
            );
            if (config.logs.length > 0) {
                this.script(
                    'log-windows.ts',
                    [path.join('evidence', 'failing', name), 'config.json'],
                    `log-windows-${name}.txt`
                );
            }
        });

        const appRepo = this.appRepo(folder, evidence);
        let app = this.tests;
        let appSha = this.sha;
        if (appRepo && appRepo.repo !== `${server}/${repo}`) {
            app = new Clone(
                this.file('repos', 'app'),
                `${appRepo.repo}.git`,
                server,
                this.options.token
            );
            app.git('fetch', '--quiet', '--no-tags', 'origin', appRepo.sha);
            app.git('checkout', '--quiet', '--detach', appRepo.sha);
            appSha = appRepo.sha;
        } else if (appRepo) {
            appSha = appRepo.sha;
            // The app can be built from another branch than its tests.
            if (!app.isAncestor(appSha, this.sha)) {
                app.git('fetch', '--quiet', '--no-tags', 'origin', appSha);
            }
        }

        const names = new Set(evidence.map((e) => family(e.artifact.name)));
        const ids = [...projects.keys()];
        const earlier = await this.walk(reports, ids, given, names, {
            clone: app,
            sha: appSha,
        });
        this.lastPasses(ids, earlier, { clone: app, sha: appSha });
    }

    /** Clones the repo at the commit the build ran, with only its own history. */
    private async clone(): Promise<void> {
        const { repo, server, token, current, run } = this.options;
        const { head_sha, event, pull_requests } = this.run;
        this.tests = new Clone(
            this.file('repos', 'tests'),
            `${server}/${repo}.git`,
            server,
            token
        );
        const { tests } = this;
        const filter =
            (await this.github.size()) > LARGE_REPO
                ? ['--filter=blob:none']
                : [];
        tests.partial = filter.length > 0;
        const fetch = (what: string) =>
            tests.try(
                'fetch',
                '--quiet',
                '--no-tags',
                ...filter,
                'origin',
                what
            );
        const isPull = event === 'pull_request';
        this.sha = head_sha;
        if (run === current.run && isSha(current.sha)) {
            if (fetch(current.sha) !== undefined) this.sha = current.sha;
        } else if (isPull && pull_requests?.[0]) {
            // GitHub builds a pull request merged into its target branch.
            const merged = fetch(`refs/pull/${pull_requests[0].number}/merge`);
            const parents =
                merged === undefined
                    ? ''
                    : tests.git('log', '-1', '--format=%P', 'FETCH_HEAD');
            if (parents.trim().split(' ')[1] === head_sha) {
                this.sha = tests.git('rev-parse', 'FETCH_HEAD').trim();
            }
        }
        if (this.sha === head_sha) {
            tests.git(
                'fetch',
                '--quiet',
                '--no-tags',
                ...filter,
                'origin',
                head_sha
            );
        }
        this.isMerge = isPull && this.sha !== head_sha;
        if (isPull && !this.isMerge) {
            this.notes.push(
                "the build ran the pull request merged into its target branch, but that commit is gone, so the code here is the pull request's own"
            );
        }
        tests.git('checkout', '--quiet', '--detach', this.sha);
    }

    private files(sha: string): string[] {
        return this.tests
            .git('ls-tree', '-r', '-z', '--name-only', sha)
            .split('\0')
            .filter(Boolean);
    }

    private async config(): Promise<AnalyserConfig | undefined> {
        const yaml =
            this.tests.try('show', `${this.sha}:${CONFIG}`) ??
            (await this.github.file(CONFIG));
        return yaml === undefined ? undefined : parseConfig(yaml);
    }

    private async jobLogs(): Promise<void> {
        for (const job of this.failedJobs()) {
            const name = `${job.id}-${job.name.replace(/[^\w.-]+/g, '-').slice(0, 60)}`;
            try {
                const log = await this.github.jobLog(job.id);
                this.write(
                    `job-logs/${name}.txt`,
                    maskText(stripAnsi(log.slice(-LOG_LENGTH)))
                );
            } catch (error) {
                this.notes.push(
                    `the log of the job "${job.name}" can't be read: ${(error as Error).message}`
                );
            }
        }
    }

    /** Downloads the artifacts that can hold a report, likely names first. */
    private async download(
        artifacts: Artifact[],
        config: AnalyserConfig | undefined,
        names?: Set<string>
    ): Promise<{ unpacked: Unpacked[]; notes: string[] }> {
        const there = artifacts.filter(({ expired }) => !expired);
        const named = config
            ? there.filter(({ name }) =>
                  name.startsWith(config.artifact_prefix)
              )
            : there.filter(({ name }) => names?.has(family(name)));
        const likely = there.filter(({ name }) => LIKELY.test(name));
        const rest = there.filter(
            (artifact) =>
                !likely.includes(artifact) &&
                artifact.size_in_bytes <= MAX_UNLIKELY
        );
        const unpacked: Unpacked[] = [];
        const notes: string[] = [];
        const tried = new Set<string>();
        for (const group of [named, likely, rest]) {
            const open = group.filter(({ name }) => !tried.has(name));
            const read = await Promise.all(
                open.map(async ({ id, name, size_in_bytes }) => {
                    if (size_in_bytes > MAX_ARTIFACT) {
                        return `the artifact ${name} is too large to read`;
                    }
                    try {
                        const zip = await this.github.download(id);
                        return { name, files: readZip(zip) };
                    } catch (error) {
                        return `the artifact ${name} can't be read: ${(error as Error).message}`;
                    }
                })
            );
            for (const result of read) {
                if (typeof result === 'string') notes.push(result);
                else unpacked.push(result);
            }
            for (const { name } of open) tried.add(name);
            const { evidence } = collect(unpacked, '', this.checkout, () =>
                this.files(this.sha)
            );
            if (evidence.length > 0) break;
        }
        return { unpacked, notes };
    }

    private noReport(artifacts: Artifact[], problems: string[]): never {
        const step = this.failedStep();
        if (problems.length > 0) {
            throw new Finished(
                `This build's test report can't be read, so there is nothing to explain yet. ${step} What went wrong with the report: ${problems[0]}.`
            );
        }
        const found =
            artifacts.length === 0
                ? 'It uploaded no files'
                : `None of the files it uploaded holds one (${artifacts.map(({ name }) => name).join(', ')})`;
        throw new Finished(
            `This build left no Playwright report. ${step} ${found}. If the tests did run, let the job upload the folder playwright-report with actions/upload-artifact, also when they fail: if: \${{ !cancelled() }}. Playwright's own GitHub workflow does this.`
        );
    }

    private noFailingTest(reports: JsonReport[]): never {
        const errors = reports.flatMap((report) => report.errors ?? []);
        const [first] = errors
            .map(({ message = '' }) => maskText(stripAnsi(message)).trim())
            .filter(Boolean);
        const step = this.failedStep();
        if (first) {
            throw new Finished(
                `No test failed, but Playwright reported an error outside the tests: ${first.split('\n')[0].slice(0, 300)} ${step}`
            );
        }
        throw new Finished(
            `No test failed in this build's Playwright report, so something outside the tests did. ${step} Its log says why.`
        );
    }

    /** Finds the Playwright config's folder, in which test ids start. */
    private root(evidence: Evidence[], repoFiles: string[]): string {
        const roots = evidence.map(({ report, kind }) => {
            if (specFiles(report).length === 0) return undefined;
            // An HTML report's folder was found from its spec files.
            const { configFile, specFiles: specs } = readReport(report);
            try {
                return testRoot({
                    configFile,
                    repoFiles,
                    specFiles: specs,
                    repo: this.options.repo,
                });
            } catch (error) {
                if (error instanceof AmbiguousTestRoot) {
                    this.notes.push(
                        `the folder of the Playwright config is one of ${error.candidates.map((c) => `'${c}'`).join(', ')}; the first is used here`
                    );
                    return error.candidates[0];
                }
                if (kind === 'html') return '';
                throw new Finished(
                    `This build's tests aren't in ${this.options.repo}: it has no file that fits the report's Playwright config, ${configFile}. The app and its tests have to be in the repo whose build this is.`
                );
            }
        });
        const known = [...new Set(roots.filter((root) => root !== undefined))];
        if (known.length > 1) {
            this.notes.push(
                `the build has reports of several suites, in the folders ${known.map((root) => `'${root}'`).join(', ')}; test-root.txt holds the first`
            );
        }
        return known[0] ?? '';
    }

    /** The record of a build that wrote none: the app and its tests share a repo. */
    private record(sha: string): object {
        const url = `${this.options.server}/${this.options.repo}`;
        return {
            app_repo: url,
            app_ref: sha,
            app_sha: sha,
            test_repo: url,
            test_sha: sha,
        };
    }

    private readRecord(
        folder: string
    ): { repo: string; sha: string } | undefined {
        const { app_repo, app_sha } = JSON.parse(
            readFileSync(path.join(folder, RECORD), 'utf8')
        ) as Record<string, unknown>;
        if (typeof app_repo !== 'string' || !isSha(app_sha)) return undefined;
        const repo = app_repo.replace(/\.git$/, '');
        return repo.startsWith(`${this.options.server}/`)
            ? { repo, sha: app_sha }
            : undefined;
    }

    private appRepo(folder: string, evidence: Evidence[]) {
        for (const item of evidence) {
            const record = this.readRecord(
                path.join(folder, 'evidence', 'failing', item.folder)
            );
            if (record) return record;
        }
        return undefined;
    }

    /**
     * Walks back through the earlier builds on the failing build's line of
     * history until every failing test has one where it passed.
     */
    private async walk(
        failing: JsonReport[],
        ids: string[],
        config: AnalyserConfig | undefined,
        names: Set<string>,
        app: { clone: Clone; sha: string }
    ): Promise<Earlier[]> {
        const { repo } = this.options;
        const { tests } = this;
        const runs = await this.github.earlierRuns(
            this.run.workflow_id,
            this.run.created_at
        );
        const counted = runs
            .filter(
                (run) =>
                    run.id !== this.run.id &&
                    // A run from a fork can hold a report made by a stranger.
                    run.head_repository?.full_name === repo &&
                    tests.isAncestor(run.head_sha, this.sha)
            )
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
            .slice(0, MAX_BUILDS);

        const open = new Set(ids);
        const earlier: Earlier[] = [];
        const lines: string[] = [];
        for await (const { run, unpacked, notes } of this.builds(
            counted,
            config,
            names
        )) {
            this.notes.push(...notes);
            const build = await this.earlier(run, unpacked, failing, ids, app);
            const place = `run ${run.id} (build ${run.run_number}, ${run.created_at}, ${run.conclusion}, commit ${run.head_sha})`;
            if (!build) {
                lines.push(`== ${place}: its app commit isn't on this line`);
                continue;
            }
            earlier.push(build);
            lines.push(`== ${place}${build.hasReport ? '' : ': no report'}`);
            for (const [id, outcome] of build.outcomes) {
                if (!open.has(id)) continue;
                lines.push(`${id}\t${outcome}`);
                if (outcome.startsWith('passed')) open.delete(id);
            }
            if (open.size === 0) break;
        }
        this.write(
            'history-outcomes.txt',
            lines.length > 0 ? `${lines.join('\n')}\n` : 'no earlier builds\n'
        );
        this.write(
            'history.tsv',
            earlier
                .map(({ run }) =>
                    [
                        run.id,
                        run.created_at,
                        run.conclusion,
                        run.head_sha,
                        run.run_number,
                    ].join('\t')
                )
                .map((line) => `${line}\n`)
                .join('')
        );
        return earlier;
    }

    /**
     * Downloads earlier builds, newest first: one, then several together. It
     * stops at a build whose files are all deleted.
     */
    private async *builds(
        runs: Run[],
        config: AnalyserConfig | undefined,
        names: Set<string>
    ): AsyncGenerator<{ run: Run; unpacked: Unpacked[]; notes: string[] }> {
        for (let at = 0, count = 1; at < runs.length; count = BUILDS_AT_ONCE) {
            const listed = await Promise.all(
                runs.slice(at, at + count).map(async (run) => ({
                    run,
                    artifacts: newest(await this.github.artifacts(run.id)),
                }))
            );
            const batch: typeof listed = [];
            let deleted: Run | undefined;
            let size = 0;
            for (const build of listed) {
                const { run, artifacts } = build;
                if (
                    artifacts.length > 0 &&
                    artifacts.every(({ expired }) => expired)
                ) {
                    deleted = run;
                    break;
                }
                for (const artifact of artifacts)
                    size += artifact.size_in_bytes;
                if (batch.length > 0 && size > MAX_AT_ONCE) break;
                batch.push(build);
            }
            const downloaded = await Promise.all(
                batch.map(async ({ run, artifacts }) => ({
                    run,
                    ...(await this.download(artifacts, config, names)),
                }))
            );
            yield* downloaded;
            if (deleted) {
                this.notes.push(
                    `the walk through earlier builds stopped at run ${deleted.id}, because the files of that build and older ones are deleted`
                );
                return;
            }
            at += batch.length;
        }
    }

    /** Reads one earlier build; undefined when its app isn't on this line. */
    private async earlier(
        run: Run,
        unpacked: Unpacked[],
        failing: JsonReport[],
        ids: string[],
        app: { clone: Clone; sha: string }
    ): Promise<Earlier | undefined> {
        const { evidence, problems } = collect(
            unpacked,
            'report-',
            this.checkout,
            () => this.files(run.head_sha)
        );
        this.notes.push(...problems.map((text) => `run ${run.id}: ${text}`));
        const folder = this.file('evidence', 'history', String(run.id));
        for (const item of evidence) {
            writeEvidence(item, folder, undefined, this.record(run.head_sha));
        }
        const record = evidence
            .map((item) => this.readRecord(path.join(folder, item.folder)))
            .find((found) => found !== undefined);
        const sha = record?.sha ?? run.head_sha;
        if (evidence.length > 0) {
            if (!record) return undefined;
            if (!app.clone.isAncestor(sha, app.sha)) return undefined;
        }
        const outcomes =
            evidence.length > 0
                ? new Map(
                      historyOutcomes(
                          failing,
                          evidence.map(({ report }) => report)
                      )
                  )
                : this.guess(run, ids);
        return { run, app: sha, outcomes, hasReport: evidence.length > 0 };
    }

    /**
     * Says how the tests did in a build without a report. Many projects upload
     * one only when tests fail, so a green build that had the test passed it.
     */
    private guess(run: Run, ids: string[]): Map<string, string> {
        const root = readFileSync(this.file('test-root.txt'), 'utf8').trim();
        return new Map(
            ids.map((id) => {
                const parts = id.split(' > ');
                const file = path.posix.normalize(root + parts[0]);
                const source =
                    run.conclusion === 'success'
                        ? this.tests.try('show', `${run.head_sha}:${file}`)
                        : undefined;
                return [
                    id,
                    source?.includes(parts.at(-1) as string)
                        ? 'passed, going by the green build, which has no report'
                        : 'no report',
                ];
            })
        );
    }

    /** Writes each failing test's last pass, and the changes since then. */
    private lastPasses(
        ids: string[],
        earlier: Earlier[],
        app: { clone: Clone; sha: string }
    ): void {
        const shared = app.clone === this.tests;
        const written = new Map<number, { changes: string[]; count: number }>();
        const since = ({ run, app: appSha }: Earlier) => {
            const known = written.get(run.id);
            if (known) return known;
            const ranges: [string, Clone, string, string][] =
                shared && appSha === run.head_sha && app.sha === this.sha
                    ? [['changes', this.tests, run.head_sha, this.sha]]
                    : [
                          ['app-changes', app.clone, appSha, app.sha],
                          ['test-changes', this.tests, run.head_sha, this.sha],
                      ];
            const commits = new Set<string>();
            const changes: string[] = [];
            for (const [name, clone, from, to] of ranges) {
                const range = `${from}..${to}`;
                const file = `${name}-since-${run.id}`;
                clone.fetchChanges(range);
                this.write(
                    `${file}.txt`,
                    clone.git('log', '--oneline', '--stat', range)
                );
                this.write(
                    `${file}.diff`,
                    clone.git(
                        'log',
                        '-p',
                        '--no-color',
                        '--format=commit %H %s',
                        range
                    )
                );
                changes.push(`${file}.txt`, `${file}.diff`);
                for (const sha of clone.git('rev-list', range).split('\n')) {
                    if (sha) commits.add(sha);
                }
            }
            // GitHub made this commit to build the pull request; nobody wrote it.
            if (this.isMerge) commits.delete(this.sha);
            const found = { changes, count: commits.size };
            written.set(run.id, found);
            return found;
        };
        const passes = ids.map((test): LastPass => {
            const passed = earlier.find(({ outcomes }) =>
                outcomes.get(test)?.startsWith('passed')
            );
            if (passed) {
                const { changes, count } = since(passed);
                return {
                    test,
                    last_passed: {
                        run_id: passed.run.id,
                        ohrm_sha: passed.app,
                        test_sha: passed.run.head_sha,
                    },
                    commits_since_last_pass: count,
                    changes,
                    no_pass: null,
                };
            }
            return {
                test,
                last_passed: null,
                commits_since_last_pass: null,
                changes: [],
                no_pass: this.noPass(test, earlier),
            };
        });
        this.write('last-passes.json', passes);
    }

    private noPass(test: string, earlier: Earlier[]): string {
        if (earlier.length === 0) return 'there are no earlier builds';
        const all = earlier.map(({ outcomes }) => outcomes.get(test));
        if (all.every((outcome) => outcome === 'absent')) {
            return 'the test is new';
        }
        const isCut = this.notes.some((note) => note.startsWith('the walk'));
        return isCut
            ? "older builds' files are deleted"
            : `no pass in the last ${plural(earlier.length, 'build')}`;
    }
}

/**
 * Fills the working folder.
 * @returns whether there is something for the AI to explain
 */
export function prepare(options: Options): Promise<boolean> {
    return new Preparation(options).prepare();
}

async function main(argv: string[]): Promise<number> {
    const [folder, repoFlag, repo = '', runFlag, run = ''] = argv;
    const { env } = process;
    if (
        !folder ||
        repoFlag !== '--repo' ||
        !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        runFlag !== '--run' ||
        !/^\d+$/.test(run) ||
        argv.length > 5
    ) {
        process.stderr.write(
            'Usage: GH_TOKEN=... node skills/failure-analyser/scripts/prepare.ts <empty working folder> --repo <owner/repo> --run <run id>\n'
        );
        return 2;
    }
    try {
        const explain = await prepare({
            folder,
            repo,
            run: Number(run),
            token: env.GH_TOKEN ?? '',
            api: env.GITHUB_API_URL ?? 'https://api.github.com',
            server: env.GITHUB_SERVER_URL ?? 'https://github.com',
            current: {
                run: Number(env.GITHUB_RUN_ID),
                sha: env.GITHUB_SHA ?? '',
            },
        });
        process.stdout.write(
            readFileSync(path.join(folder, 'prepared.json'), 'utf8')
        );
        if (env.GITHUB_OUTPUT) {
            appendFileSync(env.GITHUB_OUTPUT, `explain=${explain}\n`);
        }
        return 0;
    } catch (error) {
        process.stderr.write(`${(error as Error).message}\n`);
        return 1;
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = await main(process.argv.slice(2));
}
