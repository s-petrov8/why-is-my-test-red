/**
 * Prints the folder of the Playwright config within the test repo, as a
 * repo-root path with a trailing `/`, or an empty line when the config sits
 * at the repo root. A test id's spec path is relative to that folder, so the
 * spec's path in the repo is this prefix followed by the id's spec path.
 *
 * The report records the config's absolute path on the runner, and the
 * checkout folder that path starts with is not recorded. So the config is
 * found among the repo's files: a repo path that ends the recorded path. When
 * several do, the ones under which every spec file of the report exists are
 * kept. When several still remain, the runner's checkout folder decides: on
 * GitHub Actions it is `<parent>/<repo name>/<repo name>/`, and the repo name
 * comes from the second argument. When that doesn't settle it either, the
 * command exits 3 and names the candidates.
 *
 * Usage: git -C <test repo clone> ls-tree -r -z --name-only <test_sha> \
 *     | node skills/failure-analyser/scripts/test-root.ts <json-report/results.json> [<owner/repo>]
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Raised when more than one folder of the repo fits the report. */
export class AmbiguousTestRoot extends Error {
    readonly candidates: string[];

    constructor(configFile: string, candidates: string[]) {
        super(
            `More than one file in the test repo matches the report's config file ${configFile}: ${candidates
                .map((c) => `'${c}'`)
                .join(', ')}. The config's folder is ambiguous.`
        );
        this.candidates = candidates;
    }
}

export interface TestRootInput {
    /** The report's `config.configFile`, an absolute path on the runner. */
    configFile: string;
    /** Every file path in the test repo at the build's commit, from the repo root. */
    repoFiles: string[];
    /** The report's spec files, relative to the config's folder. */
    specFiles?: string[];
    /** The test repo, `owner/repo` or its URL, whose name GitHub Actions uses for the checkout folder. */
    repo?: string;
}

/**
 * Finds the Playwright config's folder in the test repo.
 * @param input - the recorded config path, the repo's files, and what can tell candidates apart
 * @returns the folder's repo path with a trailing `/`, or `''` for the repo root
 */
export function testRoot(input: TestRootInput): string {
    const recorded = `/${toPosix(input.configFile).replace(/^\/+/, '')}`;
    const files = new Set(
        input.repoFiles.map(toPosix).filter((file) => file !== '')
    );
    let candidates = [...files]
        .filter((file) => recorded.endsWith(`/${file}`))
        .map(folderOf);
    if (candidates.length === 0) {
        throw new Error(
            `No file in the test repo matches the report's config file ${input.configFile}.`
        );
    }

    const specs = (input.specFiles ?? []).map(toPosix);
    if (candidates.length > 1 && specs.length > 0) {
        const holding = candidates.filter((folder) =>
            specs.every((spec) =>
                files.has(path.posix.normalize(`${folder}${spec}`))
            )
        );
        if (holding.length > 0) candidates = holding;
    }

    if (candidates.length > 1 && input.repo) {
        const name = repoName(input.repo);
        const marker = `/${name}/${name}/`;
        const at = recorded.indexOf(marker);
        if (name && at !== -1) {
            const fromCheckout = folderOf(recorded.slice(at + marker.length));
            if (candidates.includes(fromCheckout)) candidates = [fromCheckout];
        }
    }

    if (candidates.length > 1) {
        throw new AmbiguousTestRoot(input.configFile, candidates);
    }
    return candidates[0];
}

function folderOf(repoPath: string): string {
    const folder = path.posix.dirname(repoPath);
    return folder === '.' ? '' : `${folder}/`;
}

function repoName(repo: string): string {
    return (
        repo
            .replace(/\.git$/, '')
            .replace(/\/+$/, '')
            .split('/')
            .at(-1) ?? ''
    );
}

function toPosix(p: string): string {
    return p.replaceAll('\\', '/');
}

type Json = Record<string, unknown>;

function field(value: unknown, key: string): unknown {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Json)[key]
        : undefined;
}

/**
 * Reads what the finder needs from a parsed Playwright JSON report.
 * @param raw - the parsed JSON
 * @returns the config file and the spec files relative to the config's folder
 */
export function readReport(raw: unknown): {
    configFile: string;
    specFiles: string[];
} {
    const config = field(raw, 'config');
    const configFile = field(config, 'configFile');
    if (typeof configFile !== 'string' || configFile === '') {
        throw new Error('The report has no config.configFile.');
    }
    const rootDir = field(config, 'rootDir');
    const specFiles = new Set<string>();
    if (typeof rootDir === 'string' && rootDir !== '') {
        const configDir = path.posix.dirname(toPosix(configFile));
        const walk = (suite: unknown): void => {
            const specs = field(suite, 'specs');
            for (const spec of Array.isArray(specs) ? specs : []) {
                const file = field(spec, 'file');
                if (typeof file !== 'string') continue;
                specFiles.add(
                    path.posix.relative(
                        configDir,
                        path.posix.join(toPosix(rootDir), toPosix(file))
                    )
                );
            }
            const suites = field(suite, 'suites');
            for (const child of Array.isArray(suites) ? suites : []) {
                walk(child);
            }
        };
        walk(raw);
    }
    return { configFile, specFiles: [...specFiles] };
}

function main(argv: string[]): number {
    const [reportPath, repo] = argv;
    if (!reportPath) {
        process.stderr.write(
            'Usage: git -C <clone> ls-tree -r -z --name-only <test_sha> | node skills/failure-analyser/scripts/test-root.ts <json-report/results.json> [<owner/repo>]\n'
        );
        return 2;
    }
    try {
        const report = readReport(JSON.parse(readFileSync(reportPath, 'utf8')));
        const listing = readFileSync(0, 'utf8');
        const repoFiles = listing.includes('\0')
            ? listing.split('\0')
            : listing.split(/\r?\n/);
        process.stdout.write(`${testRoot({ ...report, repoFiles, repo })}\n`);
        return 0;
    } catch (error) {
        process.stderr.write(
            `${reportPath}: ${error instanceof Error ? error.message : String(error)}\n`
        );
        return error instanceof AmbiguousTestRoot ? 3 : 2;
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
