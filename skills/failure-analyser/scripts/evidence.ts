/**
 * Writes a build's artifacts into the working folder the way the skill reads
 * them, whatever the project uploads: each report becomes
 * `<prefix>N/json-report/results.json`, beside the files of its failing tests,
 * the app logs and the build record. Secrets are masked on the way.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
    isFailing,
    REPORT,
    reportTests,
    type ReportAttachment,
} from './history-outcomes.ts';
import { maskJson, maskLines, maskText } from './mask.ts';
import {
    findPlace,
    findReports,
    framePaths,
    specFiles,
    testKeys,
    withPlace,
    type FoundReport,
    type JsonReport,
    type Kind,
} from './playwright-reports.ts';
import { traceRequests } from './trace-requests.ts';
import { isZip, readZip, type ZipFiles } from './zip.ts';

/** The file that records which code a build ran. */
export const RECORD = 'why-is-my-test-red-build.json';

/** The most failing tests whose files are written; the rest keep only their report. */
export const MAX_TESTS = 60;

/** An unpacked artifact. */
export interface Unpacked {
    name: string;
    files: ZipFiles;
}

/** A report with the artifact it comes from. */
export interface Evidence {
    /** Its folder's name, such as `report-1`. */
    folder: string;
    kind: Kind;
    report: JsonReport;
    attachment: FoundReport['attachment'];
    artifact: Unpacked;
}

const RANK: Kind[] = ['json', 'html', 'blob'];

/**
 * Finds a build's reports in its artifacts. A build often has the same results
 * twice, such as the parts of a split suite and the report merged from them,
 * so a kind of report that is harder to read counts only for tests that the
 * others don't have.
 * @param artifacts - the build's artifacts
 * @param prefix - what the folder names start with
 * @param checkout - the runner's checkout folder
 * @param repoFiles - lists the repo's files at the build's commit
 */
export function collect(
    artifacts: Unpacked[],
    prefix: string,
    checkout: string,
    repoFiles: () => string[]
): { evidence: Evidence[]; problems: string[] } {
    const problems: string[] = [];
    const found = artifacts.flatMap((artifact) => {
        const { reports, problems: unread } = findReports(artifact.files);
        problems.push(...unread.map((text) => `${artifact.name}: ${text}`));
        return reports.map((report) => ({ ...report, artifact }));
    });

    const known = new Set<string>();
    const evidence: Evidence[] = [];
    for (const kind of RANK) {
        const added: string[] = [];
        for (const { report: raw, attachment, artifact } of found.filter(
            (entry) => entry.kind === kind
        )) {
            try {
                const specs = specFiles(raw);
                const report =
                    raw.config.configFile !== '' || specs.length === 0
                        ? raw
                        : withPlace(
                              raw,
                              findPlace(specs, repoFiles(), framePaths(raw)),
                              checkout
                          );
                if (report.config.configFile === '') {
                    // Without a test, no file name says where the suite is.
                    report.config = {
                        rootDir: checkout,
                        configFile: `${checkout}/playwright.config.ts`,
                    };
                }
                const keys = testKeys(report);
                const isNew = keys.some((key) => !known.has(key));
                if (known.size > 0 && !isNew) continue;
                added.push(...keys);
                evidence.push({
                    folder: '',
                    kind,
                    report,
                    attachment,
                    artifact,
                });
            } catch (error) {
                problems.push(`${artifact.name}: ${(error as Error).message}`);
            }
        }
        for (const key of added) known.add(key);
    }

    const taken = new Set<string>();
    evidence.forEach((item) => {
        const { name, files } = item.artifact;
        // The upload-evidence action already names an artifact this way.
        const own =
            name.startsWith(prefix) &&
            /^[\w.-]+$/.test(name) &&
            files.has('json-report/results.json') &&
            !taken.has(name);
        let number = 1;
        while (!own && taken.has(`${prefix}${number}`)) number++;
        item.folder = own ? name : `${prefix}${number}`;
        taken.add(item.folder);
    });
    return { evidence, problems };
}

function write(file: string, content: string | Buffer): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
}

function isText(bytes: Buffer): boolean {
    return !bytes.subarray(0, 8000).includes(0);
}

function slug(text: string, length = 50): string {
    const words = text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, length)
        .replace(/^-|-$/g, '');
    return words || 'x';
}

/** Unpacks a trace without its pictures, and lists its requests beside it. */
function writeTrace(bytes: Buffer, folder: string): void {
    for (const [name, read] of readZip(bytes)) {
        if (/\.(?:jpe?g|png|webp|gif|woff2?|ttf)$/i.test(name)) continue;
        const content = read();
        if (!isText(content)) continue;
        const text = content.toString('utf8');
        const isEvents = /\.(?:trace|network)$/.test(name);
        write(
            path.join(folder, name),
            isEvents ? maskLines(text) : maskText(text)
        );
    }
    let requests: string;
    try {
        requests = traceRequests(folder);
    } catch {
        requests = 'the trace has no requests';
    }
    write(path.join(folder, 'requests.txt'), `${requests}\n`);
}

/** Tells a file's ending by its name in the report or its kind. */
function extension({
    name = '',
    path: file = '',
    contentType,
}: ReportAttachment) {
    const known =
        /\.[a-z0-9]{1,8}$/i.exec(file)?.[0] ??
        /\.[a-z0-9]{1,8}$/i.exec(name)?.[0];
    if (known) return known.toLowerCase();
    return contentType?.includes('json') ? '.json' : '.txt';
}

/**
 * Writes one report of a build.
 * @param item - the report
 * @param root - the folder that gets a folder per report
 * @param traces - the folder for unpacked traces; without it, only the report,
 *     the app logs and the build record are written
 * @param record - the build record for a build that uploaded none
 * @returns the number of failing tests whose files were left out
 */
export function writeEvidence(
    item: Evidence,
    root: string,
    traces: string | undefined,
    record: object
): number {
    const folder = path.join(root, item.folder);
    const { files } = item.artifact;
    let count = 0;
    let leftOut = 0;
    for (const { spec, test } of reportTests(item.report).entries) {
        const wanted = traces !== undefined && isFailing(test);
        if (wanted) count++;
        if (wanted && count > MAX_TESTS) leftOut++;
        const name = `${count}-${slug(spec.title)}${test.projectName ? `-${slug(test.projectName, 20)}` : ''}`;
        let written = false;
        test.results?.forEach((result, i) => {
            const all = result.attachments ?? [];
            result.attachments = [];
            if (!wanted || count > MAX_TESTS) return;
            const used = new Set<string>();
            for (const attachment of all) {
                const bytes =
                    attachment.body !== undefined
                        ? Buffer.from(attachment.body, 'base64')
                        : item.attachment(attachment.path ?? '');
                if (!bytes) continue;
                const attempt = `attempt-${i + 1}`;
                written = true;
                if (attachment.name === 'trace' && isZip(bytes)) {
                    writeTrace(
                        bytes,
                        path.join(traces, item.folder, name, attempt)
                    );
                    continue;
                }
                const ending = extension(attachment);
                if (/\.(?:webm|mp4|zip)$/.test(ending)) continue;
                const base = `${attempt}-${slug((attachment.name ?? '').replace(/\.[a-z0-9]{1,8}$/i, ''))}`;
                let file = `${base}${ending}`;
                for (let n = 2; used.has(file); n++) {
                    file = `${base}-${n}${ending}`;
                }
                used.add(file);
                write(
                    path.join(folder, 'test-results', name, file),
                    isText(bytes) ? maskText(bytes.toString('utf8')) : bytes
                );
                result.attachments.push({
                    name: attachment.name,
                    path: `/test-results/${name}/${file}`,
                });
            }
        });
        // source-lines.ts names the folder from the last attempt's files.
        const last = test.results?.at(-1)?.attachments;
        if (written && last?.length === 0) {
            last.push({ name: 'folder', path: `/test-results/${name}/` });
        }
    }
    write(
        path.join(folder, REPORT),
        `${JSON.stringify(maskJson(item.report), null, 1)}\n`
    );
    for (const [name, read] of files) {
        if (!name.startsWith('app-logs/')) continue;
        const content = read();
        if (isText(content)) {
            write(path.join(folder, name), maskText(content.toString('utf8')));
        }
    }
    write(
        path.join(folder, RECORD),
        files.get(RECORD)?.() ?? `${JSON.stringify(record, null, 4)}\n`
    );
    return leftOut;
}
