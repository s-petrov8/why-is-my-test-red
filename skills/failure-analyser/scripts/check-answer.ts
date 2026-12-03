/**
 * Checks an analyser answer against the answer.json contract,
 * schema/answer.schema.json.
 *
 * Usage: node skills/failure-analyser/scripts/check-answer.ts <answer.json>
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compileSchema } from './json-schema.ts';

/** The answer.json contract, from the plugin root, which is the repo root. */
export const ANSWER_SCHEMA_FILE = 'schema/answer.schema.json';

/** Where the contract is on disk, three levels above this script. */
export const ANSWER_SCHEMA_URL = new URL(
    `../../../${ANSWER_SCHEMA_FILE}`,
    import.meta.url
);

/** The contract version this checker validates, the schema's `schema_version`. */
export const ANSWER_SCHEMA_VERSION = 1;

// Compiled at load, so a schema with a keyword the validator doesn't check
// fails every run, whatever the answer.
const validateAnswer = compileSchema(
    JSON.parse(readFileSync(ANSWER_SCHEMA_URL, 'utf8'))
);

/**
 * Lists how a parsed answer breaks the answer schema.
 * @param value - the parsed answer.json
 * @returns one message per broken rule; empty when the answer matches
 */
export function answerErrors(value: unknown): string[] {
    if (
        isRecord(value) &&
        Object.hasOwn(value, 'schema_version') &&
        value.schema_version !== ANSWER_SCHEMA_VERSION
    ) {
        return [
            `schema_version is ${JSON.stringify(value.schema_version)}; this checker validates version ${ANSWER_SCHEMA_VERSION}.`,
        ];
    }
    return validateAnswer(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Throws when a parsed answer breaks the answer schema.
 * @param value - the parsed answer.json
 * @param source - the file name, for the message
 */
export function assertAnswer(value: unknown, source: string): void {
    const errors = answerErrors(value);
    if (errors.length > 0) {
        throw new Error(
            `${source} does not match ${ANSWER_SCHEMA_FILE}:\n- ${errors.join('\n- ')}`
        );
    }
}

function main(argv: string[]): number {
    const [file] = argv;
    if (!file) {
        process.stderr.write(
            'Usage: node skills/failure-analyser/scripts/check-answer.ts <answer.json>\n'
        );
        return 2;
    }
    try {
        assertAnswer(JSON.parse(readFileSync(file, 'utf8')), file);
        process.stdout.write(`${file} matches ${ANSWER_SCHEMA_FILE}.\n`);
        return 0;
    } catch (error) {
        process.stderr.write(
            `${error instanceof Error ? error.message : String(error)}\n`
        );
        return 1;
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    process.exitCode = main(process.argv.slice(2));
}
