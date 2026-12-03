/**
 * Checks an analyser answer against the answer.json contract,
 * schema/answer.schema.json.
 *
 * Usage: node analyser/check-answer.ts <answer.json>
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validate } from './json-schema.ts';

/** The answer.json contract, from the repo root. */
export const ANSWER_SCHEMA_FILE = 'schema/answer.schema.json';

const ANSWER_SCHEMA: unknown = JSON.parse(
    readFileSync(new URL(`../${ANSWER_SCHEMA_FILE}`, import.meta.url), 'utf8')
);

/**
 * Lists how a parsed answer breaks the answer schema.
 * @param value - the parsed answer.json
 * @returns one message per broken rule; empty when the answer matches
 */
export function answerErrors(value: unknown): string[] {
    return validate(ANSWER_SCHEMA, value);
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
            'Usage: node analyser/check-answer.ts <answer.json>\n'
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
