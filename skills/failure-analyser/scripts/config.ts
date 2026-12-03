/**
 * Reads a project's analyser config, `.github/why-is-my-test-red.yml`, and
 * prints it as JSON, so the analyser can read it with `jq` on any machine
 * with Node and no packages installed.
 *
 * It reads the subset of YAML the config uses: top-level keys with a plain or
 * quoted value, a flow list (`[a, b]`) or a block list (`- a`), and block
 * lists of one-level maps (`- path: x` then `  about: y`). Comments and blank
 * lines are skipped.
 *
 * Usage: node skills/failure-analyser/scripts/config.ts <why-is-my-test-red.yml>
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export interface LogFile {
    path: string;
    about: string;
}

export interface AnalyserConfig {
    test_workflow: string;
    artifact_prefix: string;
    test_paths: string[];
    logs: LogFile[];
}

type Value = string | (string | Record<string, string>)[];

const KEY_LINE = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/;

function stripComment(line: string): string {
    let quote: string | null = null;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote) {
            if (c === quote) quote = null;
        } else if (c === '"' || c === "'") {
            if (i === 0 || /[\s[,:-]/.test(line[i - 1])) quote = c;
        } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
            return line.slice(0, i);
        }
    }
    return line;
}

function scalar(raw: string, where: string): string {
    const text = raw.trim();
    if (text === '') throw new Error(`${where}: empty value`);
    const first = text[0];
    if (first === '"' || first === "'") {
        if (text.length < 2 || text.at(-1) !== first) {
            throw new Error(`${where}: unclosed quote`);
        }
        return text.slice(1, -1);
    }
    if (/^[[{&*!|>%@`]/.test(text)) {
        throw new Error(`${where}: unsupported YAML value ${text}`);
    }
    return text;
}

function flowList(raw: string, where: string): string[] {
    const inner = raw.trim().slice(1, -1).trim();
    if (inner === '') return [];
    return inner.split(',').map((item) => scalar(item, where));
}

/**
 * Parses the YAML subset the config uses into plain values.
 * @param text - the file's contents
 * @returns each top-level key with its value
 */
export function parseYaml(text: string): Record<string, Value> {
    const result: Record<string, Value> = {};
    let listKey: string | null = null;
    let item: Record<string, string> | null = null;
    let itemIndent = -1;

    text.split(/\r?\n/).forEach((original, index) => {
        const where = `line ${index + 1}`;
        const line = stripComment(original).trimEnd();
        if (line.trim() === '') return;
        const indent = line.length - line.trimStart().length;
        const body = line.trimStart();

        if (indent === 0) {
            const match = KEY_LINE.exec(body);
            if (!match) throw new Error(`${where}: expected "key: value"`);
            const [, key, raw] = match;
            listKey = null;
            item = null;
            if (raw === undefined || raw.trim() === '') {
                result[key] = [];
                listKey = key;
            } else if (raw.trim().startsWith('[')) {
                if (!raw.trim().endsWith(']')) {
                    throw new Error(`${where}: unclosed flow list`);
                }
                result[key] = flowList(raw, where);
            } else {
                result[key] = scalar(raw, where);
            }
            return;
        }

        if (listKey === null) throw new Error(`${where}: unexpected indent`);
        const list = result[listKey] as (string | Record<string, string>)[];

        if (body.startsWith('- ') || body === '-') {
            const entry = body.slice(1).trim();
            const pair = KEY_LINE.exec(entry);
            if (pair && pair[2] !== undefined) {
                item = { [pair[1]]: scalar(pair[2], where) };
                itemIndent = indent + 2;
                list.push(item);
            } else {
                item = null;
                list.push(scalar(entry, where));
            }
            return;
        }

        const pair = KEY_LINE.exec(body);
        if (item && indent === itemIndent && pair && pair[2] !== undefined) {
            item[pair[1]] = scalar(pair[2], where);
            return;
        }
        throw new Error(`${where}: unsupported YAML`);
    });
    return result;
}

function text(value: Value | undefined, key: string): string {
    if (typeof value !== 'string') throw new Error(`${key} is not a string`);
    return value;
}

/**
 * Reads the analyser config from the YAML text, checking each field it uses
 * and leaving any other key out.
 * @param yaml - the contents of `.github/why-is-my-test-red.yml`
 * @returns the config
 */
export function parseConfig(yaml: string): AnalyserConfig {
    const raw = parseYaml(yaml);
    const paths = raw.test_paths;
    if (
        !Array.isArray(paths) ||
        paths.length === 0 ||
        !paths.every((p) => typeof p === 'string')
    ) {
        throw new Error('test_paths is not a non-empty list of paths');
    }
    const logs = raw.logs ?? [];
    if (!Array.isArray(logs)) throw new Error('logs is not a list');
    return {
        test_workflow: text(raw.test_workflow, 'test_workflow'),
        artifact_prefix: text(raw.artifact_prefix, 'artifact_prefix'),
        test_paths: paths as string[],
        logs: logs.map((log, i) => {
            if (typeof log === 'string' || !log.path || !log.about) {
                throw new Error(`logs[${i}] needs a path and an about`);
            }
            return { path: log.path, about: log.about };
        }),
    };
}

function main(argv: string[]): number {
    const [file] = argv;
    if (!file) {
        process.stderr.write(
            'Usage: node skills/failure-analyser/scripts/config.ts <why-is-my-test-red.yml>\n'
        );
        return 2;
    }
    try {
        const config = parseConfig(readFileSync(file, 'utf8'));
        process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
        return 0;
    } catch (error) {
        process.stderr.write(
            `${file}: ${error instanceof Error ? error.message : String(error)}\n`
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
