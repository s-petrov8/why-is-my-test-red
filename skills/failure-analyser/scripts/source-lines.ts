/**
 * Prints what a failing build's report says about each failing test, with the
 * test code around every stack frame that points into it. Per failing test:
 * its spec file's repo path and line with the title, its id, status,
 * project, start time, duration and `test-results/` folder, the error
 * message without colour codes (first 600 characters) and the first line of
 * any further error, the titles of the failing step and the failing steps
 * inside it, then about 8 lines either side of each frame's line,
 * with the frame's line marked `>`. A file whose frame lines were all
 * printed for an earlier test is named, not printed again.
 *
 * Frames under `node_modules/`, outside the Playwright config's folder, or
 * whose path leads out of the test repo folder are left out. A frame's runner path is made relative to that folder, as test
 * ids are, and the test root (test-root.ts) goes in front, which gives its
 * path in the test repo. The file is read from the test repo folder, which
 * should be checked out at the build's test commit. A file missing there is
 * reported in place of its lines.
 *
 * Usage: node skills/failure-analyser/scripts/source-lines.ts \
 *     <json-report/results.json> <test repo folder> [<test root>]
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
    type ReportEntry,
    type ReportResult,
    type ReportStep,
    isFailing,
    reportTests,
    stripAnsi,
} from './history-outcomes.ts';

export const CONTEXT_LINES = 8;
export const MESSAGE_LIMIT = 600;
export const FRAME_LIMIT = 5;

/** A stack frame in the test code. */
export interface Frame {
    /** The file's path in the test repo, test root included. */
    repoPath: string;
    line: number;
}

/**
 * Finds the stack frames of a result's error that point into the test code.
 * @param result - the test's last attempt
 * @param configDir - the Playwright config's folder on the runner
 * @param testRoot - the config's folder in the test repo, `''` or ending in `/`
 * @returns the frames, innermost first, each file and line once
 */
export function testCodeFrames(
    result: ReportResult | undefined,
    configDir: string,
    testRoot: string
): Frame[] {
    const prefix = `${configDir}/`;
    const toFrame = (file: string, line: number): Frame | undefined => {
        const posix = path.posix.normalize(file.replaceAll('\\', '/'));
        if (!posix.startsWith(prefix) || posix.includes('/node_modules/')) {
            return undefined;
        }
        const repoPath = path.posix.normalize(
            testRoot + posix.slice(prefix.length)
        );
        // A path that climbs out of the repo folder is not test code.
        if (
            repoPath === '..' ||
            repoPath.startsWith('../') ||
            path.posix.isAbsolute(repoPath)
        ) {
            return undefined;
        }
        return { repoPath, line };
    };
    const frames: Frame[] = [];
    const add = (frame: Frame | undefined): void => {
        if (!frame || frames.length >= FRAME_LIMIT) return;
        const seen = frames.some(
            (f) => f.repoPath === frame.repoPath && f.line === frame.line
        );
        if (!seen) frames.push(frame);
    };
    const stack = stripAnsi(result?.error?.stack ?? '');
    for (const text of stack.split('\n')) {
        const match = /^\s*at (?:.*? \()?(.+?):(\d+):\d+\)?\s*$/.exec(text);
        if (match) add(toFrame(match[1], Number(match[2])));
    }
    if (frames.length === 0) {
        const location =
            result?.error?.location ?? result?.errors?.[0]?.location;
        if (location?.file && location.line) {
            add(toFrame(location.file, location.line));
        }
    }
    return frames;
}

/**
 * Prints the lines around the given lines of one file, as excerpts that merge
 * when their ranges overlap.
 * @param source - the file's text
 * @param lines - the 1-based lines to mark
 * @returns the excerpts, each line as `> 123 | text` or `  123 | text`
 */
export function excerpt(source: string, lines: number[]): string[] {
    const text = source.split('\n');
    if (text.at(-1) === '') text.pop();
    const marked = new Set(lines);
    const ranges = [...marked]
        .sort((a, b) => a - b)
        .map((line): [number, number] => [
            Math.max(1, line - CONTEXT_LINES),
            Math.min(text.length, line + CONTEXT_LINES),
        ])
        .filter(([from, to]) => from <= to);
    const merged: [number, number][] = [];
    for (const [from, to] of ranges) {
        const last = merged.at(-1);
        if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
        else merged.push([from, to]);
    }
    const width = String(merged.at(-1)?.[1] ?? 0).length;
    const out: string[] = [];
    merged.forEach(([from, to], i) => {
        if (i > 0) out.push('  ...');
        for (let n = from; n <= to; n++) {
            const mark = marked.has(n) ? '>' : ' ';
            out.push(`${mark} ${String(n).padStart(width)} | ${text[n - 1]}`);
        }
    });
    const past = [...marked].filter((line) => line > text.length);
    for (const line of past) {
        out.push(
            `  line ${line} is past the end of the file (${text.length} lines): is the repo at the build's test commit?`
        );
    }
    return out;
}

/**
 * Gives the folder under `test-results/` that holds a result's attachments.
 */
export function resultsFolder(result: ReportResult | undefined): string {
    for (const attachment of result?.attachments ?? []) {
        const tail = attachment.path
            ?.replaceAll('\\', '/')
            .split('/test-results/')[1];
        if (tail) return tail.split('/')[0];
    }
    return '';
}

/**
 * Builds the text for every failing test of a report.
 * @param raw - the parsed failing report
 * @param repoDir - the test repo folder, checked out at the build's test commit
 * @param testRoot - the Playwright config's folder in the test repo
 * @returns the printed text
 */
export function sourceLines(
    raw: unknown,
    repoDir: string,
    testRoot: string
): string {
    const root =
        testRoot === '' || testRoot.endsWith('/') ? testRoot : `${testRoot}/`;
    const { configDir, entries } = reportTests(raw);
    const files = new Map<string, string | undefined>();
    const read = (repoPath: string): string | undefined => {
        if (!files.has(repoPath)) {
            const file = path.join(repoDir, repoPath);
            files.set(
                repoPath,
                existsSync(file) ? readFileSync(file, 'utf8') : undefined
            );
        }
        return files.get(repoPath);
    };
    const shown = new Set<string>();
    const blocks = entries
        .filter((entry) => isFailing(entry.test))
        .map((entry) => block(entry, configDir, root, repoDir, read, shown));
    return blocks.join('\n\n');
}

/**
 * The titles of the first failing step and of the failing steps inside it,
 * from the outermost to the innermost.
 */
export function failingSteps(steps: ReportStep[] | undefined): string[] {
    const failed = steps?.find((step) => step.error);
    if (!failed) return [];
    return [failed.title ?? '(untitled step)', ...failingSteps(failed.steps)];
}

function block(
    { id, specPath, spec, test }: ReportEntry,
    configDir: string,
    testRoot: string,
    repoDir: string,
    read: (repoPath: string) => string | undefined,
    shown: Set<string>
): string {
    const result = test.results?.at(-1);
    const folder = resultsFolder(result);
    // `error` is the first of `errors`, whose entries also carry the snippet.
    const message = stripAnsi(
        result?.error?.message ?? result?.errors?.[0]?.message ?? ''
    ).trim();
    const more = (result?.errors ?? []).slice(1).map((error) => {
        const text = stripAnsi(error.message ?? '').trim();
        return `also: ${text.split('\n')[0]}`;
    });
    const out = [
        `### ${testRoot}${specPath}:${spec.line ?? '?'} ${spec.title}`,
        `id: ${id}`,
        [
            result?.status ?? test.status,
            test.projectName,
            result?.startTime,
            result?.duration === undefined ? undefined : `${result.duration}ms`,
            folder ? `test-results/${folder}` : 'no test-results folder',
        ]
            .filter((part) => part)
            .join('  '),
        message.length > MESSAGE_LIMIT
            ? `${message.slice(0, MESSAGE_LIMIT)}…`
            : message || '(no error message)',
        ...more,
    ];
    const steps = failingSteps(result?.steps);
    if (steps.length > 0) out.push(`failing step: ${steps.join(' > ')}`);
    const frames = testCodeFrames(result, configDir, testRoot);
    if (frames.length === 0) {
        out.push('', 'no stack frame in the test code');
    }
    const byFile = new Map<string, number[]>();
    for (const { repoPath, line } of frames) {
        byFile.set(repoPath, [...(byFile.get(repoPath) ?? []), line]);
    }
    for (const [repoPath, lines] of byFile) {
        const heading = `--- ${repoPath}:${lines.join(',')}`;
        const keys = lines.map((line) => `${repoPath}:${line}`);
        if (keys.every((key) => shown.has(key))) {
            out.push('', `${heading} (shown above)`);
            continue;
        }
        for (const key of keys) shown.add(key);
        out.push('', heading);
        const source = read(repoPath);
        if (source === undefined) {
            out.push(
                `  not found under ${repoDir}: check the test root and that the repo is at the build's test commit`
            );
        } else {
            out.push(...excerpt(source, lines));
        }
    }
    return out.join('\n');
}

function main(argv: string[]): number {
    const [reportPath, repoDir, testRoot = ''] = argv;
    if (!reportPath || !repoDir) {
        process.stderr.write(
            'Usage: node skills/failure-analyser/scripts/source-lines.ts <json-report/results.json> <test repo folder> [<test root>]\n'
        );
        return 2;
    }
    let text: string;
    try {
        const raw: unknown = JSON.parse(readFileSync(reportPath, 'utf8'));
        text = sourceLines(raw, repoDir, testRoot);
    } catch (error) {
        process.stderr.write(
            `${reportPath}: ${error instanceof Error ? error.message : String(error)}\n`
        );
        return 2;
    }
    if (text) process.stdout.write(`${text}\n`);
    return 0;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
