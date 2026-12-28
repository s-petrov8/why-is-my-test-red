import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileSchema, validate } from './json-schema.ts';
import { ANSWER_SCHEMA_FILE, ANSWER_SCHEMA_URL } from './check-answer.ts';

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
            () => validate({ type: 'string', format: 'email' }, 'abc'),
            /unsupported keyword format/
        );
    });

    void it('refuses an unsupported keyword wherever it is, before any value', () => {
        const schemas: [string, Record<string, unknown>][] = [
            [
                'a property the value lacks',
                { properties: { a: { format: 'email' } } },
            ],
            ['a then whose if fails', { if: { const: 1 }, then: { not: {} } }],
            ['the items of an empty list', { items: { oneOf: [] } }],
            ['an unused $defs entry', { $defs: { unused: { else: {} } } }],
        ];
        for (const [where, schema] of schemas) {
            assert.throws(
                () => compileSchema(schema),
                /unsupported keyword/,
                where
            );
        }
    });

    void it('refuses a then without an if, and an if without a then', () => {
        for (const schema of [{ then: {} }, { if: {} }]) {
            assert.throws(
                () => compileSchema(schema),
                /has if or then without the other/
            );
        }
    });

    void it('applies then only when if holds', () => {
        const conditional = {
            if: { const: 1 },
            then: { description: 'never', type: 'string' },
        };
        assert.deepEqual(validate(conditional, 2), []);
        assert.deepEqual(validate(conditional, 1), [
            'the answer is 1, not string (never).',
        ]);
    });

    void it('checks every item of a list and accepts an empty one', () => {
        const list = { type: 'array', items: { type: 'string' } };
        assert.deepEqual(validate(list, []), []);
        assert.deepEqual(validate(list, ['a', 2]), ['[1] is 2, not string.']);
    });

    void it('refuses a text or a list over its limit', () => {
        const short = { type: 'string', maxLength: 3 };
        assert.deepEqual(validate(short, 'abc'), []);
        // An emoji is one character, though it takes two code units.
        assert.deepEqual(validate(short, 'ab🔶'), []);
        assert.deepEqual(validate(short, 'abcd'), [
            'the answer has 4 characters, more than 3.',
        ]);
        const few = { type: 'array', maxItems: 1 };
        assert.deepEqual(validate(few, [1]), []);
        assert.deepEqual(validate(few, [1, 2]), [
            'the answer has 2 items, more than 1.',
        ]);
    });

    void it('names a missing required property', () => {
        const object = {
            type: 'object',
            required: ['a', 'b'],
            properties: { a: {}, b: {} },
        };
        assert.deepEqual(validate(object, { a: 1 }), ['b is missing.']);
    });

    void it('reads only own keys, never Object.prototype', () => {
        const closed = {
            type: 'object',
            additionalProperties: false,
            properties: { a: {} },
        };
        const withPrototypeNames = JSON.parse(
            '{"a": 1, "constructor": 1, "toString": 1}'
        ) as unknown;
        assert.deepEqual(validate(closed, withPrototypeNames), [
            'constructor is not a known field.',
            'toString is not a known field.',
        ]);
        assert.deepEqual(validate({ required: ['toString'] }, {}), [
            'toString is missing.',
        ]);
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
        readFileSync(ANSWER_SCHEMA_URL, 'utf8')
    ) as Record<string, unknown>;

    void it('is draft 2020-12 with an $id on a release tag of this repo', () => {
        assert.equal(
            answerSchema.$schema,
            'https://json-schema.org/draft/2020-12/schema'
        );
        assert.match(
            String(answerSchema.$id),
            new RegExp(
                `^https://raw\\.githubusercontent\\.com/s-petrov8/why-is-my-test-red/v\\d+\\.\\d+\\.\\d+/${ANSWER_SCHEMA_FILE}$`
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
            first_failing: { run_id: 2, ohrm_sha: null, test_sha: sha },
            commits_since_last_pass: 0,
            flake: true,
            explanation: 'e',
            evidence: ['x'],
        };
        assert.deepEqual(
            validate(answerSchema, {
                schema_version: 2,
                failing_build: 2,
                stopped_early: [{ run: 1, tests_ran: 0, tests_total: 5 }],
                groups: [group],
            }),
            []
        );
    });
});
