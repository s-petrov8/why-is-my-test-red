/**
 * Reads a repo's builds from GitHub's API: only GET requests, with the token
 * of the job that runs it.
 */

/** The fields of a workflow run that the analyser uses. */
export interface Run {
    id: number;
    run_number: number;
    event: string;
    status: string | null;
    conclusion: string | null;
    created_at: string;
    head_sha: string;
    head_branch: string | null;
    path: string;
    workflow_id: number;
    head_repository: { full_name: string } | null;
    pull_requests: { number: number }[] | null;
}

export interface Job {
    id: number;
    name: string;
    conclusion: string | null;
    html_url: string | null;
    steps?: { name: string; conclusion: string | null; number: number }[];
}

export interface Artifact {
    id: number;
    name: string;
    size_in_bytes: number;
    expired: boolean;
    created_at: string | null;
}

const ATTEMPTS = 3;

/** How many artifacts are downloaded at the same time. */
const DOWNLOADS = 6;

/** An answer from GitHub that isn't a success. */
export class ApiError extends Error {
    readonly status: number;

    constructor(status: number, what: string) {
        super(`GitHub answered ${status} for ${what}`);
        this.status = status;
    }
}

export class GitHub {
    private readonly root: string;
    private readonly token: string;
    /** How long to wait before the second attempt, in milliseconds. */
    private readonly pause: number;
    private downloading = 0;
    private readonly waiting: (() => void)[] = [];

    constructor(api: string, repo: string, token: string, pause = 2000) {
        this.root = `${api.replace(/\/$/, '')}/repos/${repo}`;
        this.token = token;
        this.pause = pause;
    }

    private async get(path: string, seconds: number): Promise<Buffer> {
        for (let attempt = 1; ; attempt++) {
            let problem: Error;
            try {
                // A log or an artifact is a redirect to a file store, to which
                // fetch doesn't pass the token on.
                const response = await fetch(this.root + path, {
                    headers: {
                        accept: 'application/vnd.github+json',
                        authorization: `Bearer ${this.token}`,
                        'user-agent': 'why-is-my-test-red',
                        'x-github-api-version': '2022-11-28',
                    },
                    signal: AbortSignal.timeout(seconds * 1000),
                });
                if (response.ok) {
                    return Buffer.from(await response.arrayBuffer());
                }
                problem = new ApiError(response.status, path);
                if (response.status < 500 && response.status !== 429) {
                    throw problem;
                }
            } catch (error) {
                if (error instanceof ApiError && error.status < 500) {
                    if (error.status !== 429) throw error;
                }
                problem = error as Error;
            }
            if (attempt === ATTEMPTS) throw problem;
            await new Promise((resolve) =>
                setTimeout(resolve, this.pause * attempt)
            );
        }
    }

    private async json<T>(path: string): Promise<T> {
        const body = await this.get(path, 60);
        return JSON.parse(body.toString('utf8')) as T;
    }

    /** Reads every page of a list, up to `pages` pages of 100. */
    private async all<T>(
        path: string,
        key: string,
        pages: number
    ): Promise<T[]> {
        const found: T[] = [];
        for (let page = 1; page <= pages; page++) {
            const and = path.includes('?') ? '&' : '?';
            const body = await this.json<Record<string, T[]>>(
                `${path}${and}per_page=100&page=${page}`
            );
            found.push(...body[key]);
            if (body[key].length < 100) break;
        }
        return found;
    }

    run(id: number): Promise<Run> {
        return this.json(`/actions/runs/${id}`);
    }

    /** Lists the finished runs of a workflow from before a time, newest first. */
    earlierRuns(workflow: number, before: string): Promise<Run[]> {
        const created = encodeURIComponent(`<${before}`);
        return this.all(
            `/actions/workflows/${workflow}/runs?status=completed&created=${created}`,
            'workflow_runs',
            3
        );
    }

    jobs(run: number): Promise<Job[]> {
        return this.all(`/actions/runs/${run}/jobs`, 'jobs', 5);
    }

    async jobLog(job: number): Promise<string> {
        const log = await this.get(`/actions/jobs/${job}/logs`, 120);
        return log.toString('utf8');
    }

    artifacts(run: number): Promise<Artifact[]> {
        return this.all(`/actions/runs/${run}/artifacts`, 'artifacts', 5);
    }

    /** Downloads an artifact, once fewer than `DOWNLOADS` others are under way. */
    async download(artifact: number): Promise<Buffer> {
        if (this.downloading < DOWNLOADS) this.downloading++;
        else await new Promise<void>((resolve) => this.waiting.push(resolve));
        try {
            return await this.get(`/actions/artifacts/${artifact}/zip`, 600);
        } finally {
            // The next one takes over this place.
            const next = this.waiting.shift();
            if (next) next();
            else this.downloading--;
        }
    }

    /** Reads a file on the default branch; undefined when there is none. */
    async file(path: string): Promise<string | undefined> {
        try {
            const { content } = await this.json<{ content: string }>(
                `/contents/${path}`
            );
            return Buffer.from(content, 'base64').toString('utf8');
        } catch (error) {
            if (error instanceof ApiError && error.status === 404) {
                return undefined;
            }
            throw error;
        }
    }

    /** Reads the repo's size in megabytes. */
    async size(): Promise<number> {
        return (await this.json<{ size: number }>('')).size / 1024;
    }
}
