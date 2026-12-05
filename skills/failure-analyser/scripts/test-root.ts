/**
 * Prints the folder of the Playwright config within the test repo, as a
 * repo-root path with a trailing `/`, or an empty line when the config sits
 * at the repo root. A test id's spec path is relative to that folder, so the
 * spec's path in the repo is this prefix followed by the id's spec path.
 *
 * The report records the config's absolute path on the runner, whose checkout
 * folder is unknown, so the config is found among the repo's files: the
 * longest repo path that ends the recorded path.
 *
 * Usage: git -C <test repo clone> ls-tree -r --name-only <test_sha> \
 *     | node skills/failure-analyser/scripts/test-root.ts <json-report/results.json>
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Finds the Playwright config's folder in the test repo.
 * @param configFile - the report's `config.configFile`, an absolute path on the runner
 * @param repoFiles - every file path in the test repo at the build's commit, from the repo root
 * @returns the folder's repo path with a trailing `/`, or `''` for the repo root
 */
export function testRoot(configFile: string, repoFiles: string[]): string {
    const recorded = `/${toPosix(configFile).replace(/^\/+/, '')}`;
    let match: string | undefined;
    for (const file of repoFiles) {
        const repoPath = toPosix(file.trim());
        if (repoPath === '' || !recorded.endsWith(`/${repoPath}`)) continue;
        if (match === undefined || repoPath.length > match.length) {
            match = repoPath;
        }
    }
    if (match === undefined) {
        throw new Error(
            `No file in the test repo matches the report's config file ${configFile}.`
        );
    }
    const folder = path.posix.dirname(match);
    return folder === '.' ? '' : `${folder}/`;
}

function toPosix(p: string): string {
    return p.replaceAll('\\', '/');
}

function configFileOf(raw: unknown): string {
    const config =
        typeof raw === 'object' && raw !== null && 'config' in raw
            ? (raw as { config: unknown }).config
            : undefined;
    const configFile =
        typeof config === 'object' && config !== null && 'configFile' in config
            ? (config as { configFile: unknown }).configFile
            : undefined;
    if (typeof configFile !== 'string' || configFile === '') {
        throw new Error('The report has no config.configFile.');
    }
    return configFile;
}

function main(argv: string[]): number {
    const [reportPath] = argv;
    if (!reportPath) {
        process.stderr.write(
            'Usage: git -C <clone> ls-tree -r --name-only <test_sha> | node skills/failure-analyser/scripts/test-root.ts <json-report/results.json>\n'
        );
        return 2;
    }
    try {
        const configFile = configFileOf(
            JSON.parse(readFileSync(reportPath, 'utf8'))
        );
        const repoFiles = readFileSync(0, 'utf8').split('\n');
        process.stdout.write(`${testRoot(configFile, repoFiles)}\n`);
        return 0;
    } catch (error) {
        process.stderr.write(
            `${reportPath}: ${error instanceof Error ? error.message : String(error)}\n`
        );
        return 2;
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
