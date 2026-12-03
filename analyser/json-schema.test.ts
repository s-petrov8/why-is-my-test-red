import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from './json-schema.ts';
import { ANSWER_SCHEMA_FILE } from './check-answer.ts';

void describe('validate', () => {
    const schema = {
        type: 'object',
        required: ['size'],
        properties: { size: { $ref: '#/$defs/size' } },
        $defs: { size: { type: 'integer', minimum: 1 } },
    };

    void it('accepts a valid value and resolves $ref', () => {
        assert.deepEqual(validate(schema, { size: 2 }), []);
        assert.deepEqual(validate(schema, { size: 0 }), [
            'size is 0, below 1.',
        ]);
    });

    void it('refuses a schema keyword it does not check', () => {
        assert.throws(
            () => validate({ type: 'string', maxLength: 3 }, 'abc'),
            /unsupported keyword maxLength/
        );
    });

    void it('refuses a $ref that does not resolve', () => {
        assert.throws(
            () => validate({ $ref: '#/$defs/missing' }, 1),
            /\$ref #\/\$defs\/missing does not resolve/
        );
    });

    void it('adds the reason of a failed then to its messages', () => {
        const conditional = {
            if: { properties: { kind: { const: 'a' } } },
            then: {
                description: 'an a has no size',
                properties: { size: { type: 'null' } },
            },
        };
        assert.deepEqual(validate(conditional, { kind: 'a', size: 1 }), [
            'size is 1, not null (an a has no size).',
        ]);
        assert.deepEqual(validate(conditional, { kind: 'b', size: 1 }), []);
    });
});

void describe('the answer schema', () => {
    const answerSchema = JSON.parse(
        readFileSync(
            new URL(`../${ANSWER_SCHEMA_FILE}`, import.meta.url),
            'utf8'
        )
    ) as Record<string, unknown>;

    void it('is draft 2020-12 with an $id on a tag of this repo', () => {
        assert.equal(
            answerSchema.$schema,
            'https://json-schema.org/draft/2020-12/schema'
        );
        assert.match(
            String(answerSchema.$id),
            new RegExp(
                `^https://raw\\.githubusercontent\\.com/s-petrov8/why-is-my-test-red/answer-schema-v\\d+/${ANSWER_SCHEMA_FILE}$`
            )
        );
    });

    void it('uses only keywords the validator checks', () => {
        const sha = '0123456789abcdef0123456789abcdef01234567';
        const group = {
            tests: ['tests/a.spec.ts > a > b'],
            verdict: 'undetermined',
            commit: null,
            confidence: 0.5,
            leaning: { verdict: 'code change', commit: sha },
            last_passed: { run_id: 1, ohrm_sha: null, test_sha: sha },
            flake: true,
            explanation: 'e',
            evidence: ['x'],
        };
        assert.deepEqual(
            validate(answerSchema, { failing_build: 2, groups: [group] }),
            []
        );
    });
});
