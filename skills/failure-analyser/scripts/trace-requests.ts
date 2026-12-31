/**
 * Prints every request of an unzipped Playwright trace in time order. A trace
 * holds one `*.network` file per browser or API request context, each line a
 * `resource-snapshot`, in the order the responses ended. This merges them
 * and sorts by start time. One line per request: start time, context (the
 * file's number), method, status (`NO RESPONSE` and the network error when
 * none came), duration and URL, then the response body's file under
 * `resources/` when the trace kept it. A POST, PUT, PATCH or DELETE body
 * follows on its own line, shortened to about 200 characters; its full text
 * is in the named file. A resource name that is not a plain file name is
 * ignored, so the script reads nothing outside the trace's `resources/`.
 *
 * Usage: node skills/failure-analyser/scripts/trace-requests.ts <unzipped trace.zip folder>
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const BODY_LIMIT = 200;
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** One request of a trace, as printed. */
export interface TraceRequest {
    started: string;
    context: string;
    method: string;
    url: string;
    status: number;
    failure?: string;
    duration: number;
    responseFile?: string;
    requestText?: string;
    requestFile?: string;
    monotonic: number;
}

/** Where a trace keeps a body: a name, or in newer versions a path. */
interface Stored {
    _sha1?: string;
    _file?: string;
}

interface Snapshot {
    startedDateTime?: string;
    time?: number;
    _monotonicTime?: number;
    request?: {
        method?: string;
        url?: string;
        postData?: { text?: string } & Stored;
    };
    response?: {
        status?: number;
        _failureText?: string;
        content?: Stored;
    };
}

/**
 * Reads the requests of one `*.network` file. Lines that are not JSON, such
 * as a last line cut off when the run stopped, are skipped.
 * @param text - the file's text
 * @param context - the label of the file's context
 * @returns the requests, in file order
 */
export function parseNetwork(text: string, context: string): TraceRequest[] {
    const requests: TraceRequest[] = [];
    for (const line of text.split('\n')) {
        if (line.trim() === '') continue;
        let event: { type?: string; snapshot?: Snapshot };
        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }
        if (event.type !== 'resource-snapshot' || !event.snapshot) continue;
        const { snapshot } = event;
        const postData = snapshot.request?.postData;
        requests.push({
            started: snapshot.startedDateTime ?? '',
            context,
            method: snapshot.request?.method ?? '?',
            url: snapshot.request?.url ?? '?',
            status: snapshot.response?.status ?? -1,
            failure: snapshot.response?._failureText,
            duration: snapshot.time ?? -1,
            responseFile: storedName(snapshot.response?.content),
            requestText: postData?.text || undefined,
            requestFile: storedName(postData),
            monotonic: snapshot._monotonicTime ?? 0,
        });
    }
    return requests;
}

function storedName(stored: Stored | undefined): string | undefined {
    return resourceName(
        stored?._sha1 ?? stored?._file?.replace(/^resources\//, '')
    );
}

/**
 * Accepts a trace's resource name only when it is a plain file name in
 * `resources/`, such as `<sha1>.json`.
 * @returns the name, or `undefined` for anything else
 */
export function resourceName(name: unknown): string | undefined {
    if (typeof name !== 'string') return undefined;
    return /^[\w.-]+$/.test(name) && !/^\.+$/.test(name) ? name : undefined;
}

/**
 * Gives a request body as one short line.
 * @param request - the request
 * @param folder - the trace folder, whose `resources/` holds the body file
 * @returns the line, or `undefined` when the method carries no body
 */
export function requestBody(
    request: TraceRequest,
    folder: string
): string | undefined {
    if (!BODY_METHODS.has(request.method)) return undefined;
    const file = request.requestFile && `resources/${request.requestFile}`;
    let text = request.requestText;
    if (text === undefined && file && existsSync(path.join(folder, file))) {
        const bytes = readFileSync(path.join(folder, file));
        if (bytes.includes(0))
            return `(binary, ${bytes.length} bytes: ${file})`;
        text = bytes.toString('utf8');
    }
    if (text === undefined)
        return file ? `(not in the trace: ${file})` : '(empty)';
    const line = text.replace(/\s+/g, ' ').trim();
    if (line.length <= BODY_LIMIT) return line;
    const where = file ? `: ${file}` : '';
    return `${line.slice(0, BODY_LIMIT)}… (${line.length} characters${where})`;
}

/**
 * Formats one request as its line.
 */
export function requestLine(request: TraceRequest): string {
    const status =
        request.status === -1
            ? `NO RESPONSE${request.failure ? ` (${request.failure})` : ''}`
            : String(request.status);
    const duration =
        request.duration < 0 ? '-' : `${Math.round(request.duration)}ms`;
    const body = request.responseFile
        ? `  resources/${request.responseFile}`
        : '';
    return `${request.started}  ${request.context}  ${request.method} ${status}  ${duration}  ${request.url}${body}`;
}

/** A request's start in milliseconds; one without a start time sorts last. */
function startTime(request: TraceRequest): number {
    const time = Date.parse(request.started);
    return Number.isNaN(time) ? Infinity : time;
}

/**
 * Lists every request of an unzipped trace in time order.
 * @param folder - the folder trace.zip was unzipped into
 * @returns the printed text
 */
export function traceRequests(folder: string): string {
    const files = readdirSync(folder)
        .filter((name) => name.endsWith('.network'))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    if (files.length === 0) {
        throw new Error(
            `${folder} has no *.network file; unzip a test's trace.zip into it first.`
        );
    }
    const requests = files.flatMap((name) =>
        parseNetwork(
            readFileSync(path.join(folder, name), 'utf8'),
            name.replace(/(-trace)?\.network$/, '')
        )
    );
    const sorted = requests
        .map((request, index) => ({ request, index }))
        .sort((a, b) => {
            const at = startTime(a.request);
            const bt = startTime(b.request);
            if (at !== bt) return at < bt ? -1 : 1;
            return (
                a.request.monotonic - b.request.monotonic || a.index - b.index
            );
        })
        .map(({ request }) => request);
    const lines = [
        `${sorted.length} requests from ${files.length} network files (${files.join(', ')}), by start time`,
    ];
    for (const request of sorted) {
        lines.push(requestLine(request));
        const body = requestBody(request, folder);
        if (body !== undefined) lines.push(`    body: ${body}`);
    }
    return lines.join('\n');
}

function main(argv: string[]): number {
    const [folder] = argv;
    if (!folder) {
        process.stderr.write(
            'Usage: node skills/failure-analyser/scripts/trace-requests.ts <unzipped trace.zip folder>\n'
        );
        return 2;
    }
    let text: string;
    try {
        text = traceRequests(folder);
    } catch (error) {
        process.stderr.write(
            `${error instanceof Error ? error.message : String(error)}\n`
        );
        return 2;
    }
    process.stdout.write(`${text}\n`);
    return 0;
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
