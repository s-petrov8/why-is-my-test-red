/**
 * A small JSON Schema (draft 2020-12) validator for the keywords this plugin's
 * schemas use. Before it validates anything, it walks the whole schema and
 * refuses any other keyword, wherever it is, so a schema can't use a rule
 * this validator would silently skip.
 */

type Json = Record<string, unknown>;

const ANNOTATIONS = new Set([
    '$schema',
    '$id',
    '$defs',
    'title',
    'description',
    '$comment',
]);

const KEYWORDS = new Set([
    '$ref',
    'type',
    'enum',
    'const',
    'required',
    'properties',
    'additionalProperties',
    'items',
    'minItems',
    'maxItems',
    'uniqueItems',
    'minimum',
    'maximum',
    'minLength',
    'maxLength',
    'pattern',
    'anyOf',
    'allOf',
    'if',
    'then',
]);

const TYPES = new Set([
    'null',
    'boolean',
    'object',
    'array',
    'number',
    'integer',
    'string',
]);

function isObject(value: unknown): value is Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeOf(value: unknown): string {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'number' && Number.isInteger(value)) return 'integer';
    return typeof value;
}

function hasType(value: unknown, type: string): boolean {
    const actual = typeOf(value);
    return actual === type || (type === 'number' && actual === 'integer');
}

function show(value: unknown): string {
    const text = JSON.stringify(value) ?? String(value);
    return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function at(base: string, key: string | number): string {
    if (typeof key === 'number') return `${base}[${key}]`;
    return base ? `${base}.${key}` : key;
}

function label(where: string): string {
    return where || 'the answer';
}

function resolveIn(root: Json, ref: string): Json {
    const match = /^#\/\$defs\/([^/]+)$/.exec(ref);
    const defs = root.$defs;
    const target =
        match && isObject(defs) && Object.hasOwn(defs, match[1])
            ? (defs[match[1]] as unknown)
            : undefined;
    if (!isObject(target)) {
        throw new Error(`The schema's $ref ${ref} does not resolve.`);
    }
    return target;
}

/**
 * Walks every subschema, reached by any value or not, and throws on the first
 * thing the validator doesn't check.
 */
function checkSchema(root: Json): void {
    function walk(node: unknown, where: string): void {
        if (!isObject(node)) {
            throw new Error(`The schema at ${where} is not an object.`);
        }
        for (const key of Object.keys(node)) {
            if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) {
                throw new Error(
                    `The schema uses unsupported keyword ${key} at ${where}.`
                );
            }
        }
        if (Object.hasOwn(node, 'then') !== Object.hasOwn(node, 'if')) {
            throw new Error(
                `The schema at ${where} has if or then without the other.`
            );
        }
        if (typeof node.$ref === 'string') resolveIn(root, node.$ref);
        if (Object.hasOwn(node, 'type')) {
            const types = [node.type].flat();
            if (!types.every((t) => typeof t === 'string' && TYPES.has(t))) {
                throw new Error(`The schema at ${where} has an unknown type.`);
            }
        }
        for (const key of ['properties', '$defs'] as const) {
            if (!Object.hasOwn(node, key)) continue;
            const children = node[key];
            if (!isObject(children)) {
                throw new Error(
                    `The schema's ${key} at ${where} is not an object.`
                );
            }
            for (const [name, child] of Object.entries(children)) {
                walk(child, `${where}/${key}/${name}`);
            }
        }
        for (const key of ['anyOf', 'allOf'] as const) {
            if (!Object.hasOwn(node, key)) continue;
            const children = node[key];
            if (!Array.isArray(children)) {
                throw new Error(
                    `The schema's ${key} at ${where} is not a list.`
                );
            }
            children.forEach((child, i) => walk(child, `${where}/${key}/${i}`));
        }
        for (const key of ['items', 'if', 'then'] as const) {
            if (Object.hasOwn(node, key)) walk(node[key], `${where}/${key}`);
        }
    }
    walk(root, '#');
}

/**
 * Checks a JSON Schema once and returns its validator.
 * @param schema - the root schema, whose `$defs` resolve `$ref`s
 * @returns a function that lists, for a value, one message per broken rule, each naming where in the value it broke; empty when valid
 * @throws when the schema uses a keyword the validator doesn't check, anywhere in it
 */
export function compileSchema(schema: unknown): (value: unknown) => string[] {
    if (!isObject(schema)) throw new Error('The schema is not an object.');
    const root = schema;
    checkSchema(root);
    const resolve = (ref: string): Json => resolveIn(root, ref);

    function typeFits(child: unknown, data: unknown): boolean {
        if (!isObject(child)) return false;
        const node =
            typeof child.$ref === 'string' ? resolve(child.$ref) : child;
        if (node.type === undefined) return true;
        return ([node.type].flat() as string[]).some((t) => hasType(data, t));
    }

    function check(node: Json, data: unknown, where: string): string[] {
        const errors: string[] = [];
        const sub = (child: unknown, d: unknown, w: string): string[] => {
            if (!isObject(child)) {
                throw new Error(`The schema has a non-object subschema.`);
            }
            return check(child, d, w);
        };

        if (typeof node.$ref === 'string') {
            errors.push(...check(resolve(node.$ref), data, where));
        }
        if (node.type !== undefined) {
            const types = [node.type].flat() as string[];
            if (!types.some((t) => hasType(data, t))) {
                // A wrong type makes the other checks of this node meaningless.
                return [
                    `${label(where)} is ${show(data)}, not ${types.join(' or ')}.`,
                ];
            }
        }
        if (Array.isArray(node.enum) && !node.enum.includes(data)) {
            errors.push(
                `${label(where)} is ${show(data)}, not one of: ${node.enum.map(show).join(', ')}.`
            );
        }
        if (Object.hasOwn(node, 'const') && node.const !== data) {
            errors.push(
                `${label(where)} is ${show(data)}, not ${show(node.const)}.`
            );
        }
        if (typeof data === 'number') {
            if (typeof node.minimum === 'number' && data < node.minimum) {
                errors.push(
                    `${label(where)} is ${data}, below ${node.minimum}.`
                );
            }
            if (typeof node.maximum === 'number' && data > node.maximum) {
                errors.push(
                    `${label(where)} is ${data}, above ${node.maximum}.`
                );
            }
        }
        if (typeof data === 'string') {
            if (
                typeof node.minLength === 'number' &&
                [...data].length < node.minLength
            ) {
                errors.push(
                    `${label(where)} is shorter than ${node.minLength} character(s).`
                );
            }
            if (
                typeof node.maxLength === 'number' &&
                [...data].length > node.maxLength
            ) {
                errors.push(
                    `${label(where)} has ${[...data].length} characters, more than ${node.maxLength}.`
                );
            }
            if (
                typeof node.pattern === 'string' &&
                !new RegExp(node.pattern, 'u').test(data)
            ) {
                errors.push(
                    `${label(where)} is ${show(data)}, which does not match ${node.pattern}.`
                );
            }
        }
        if (Array.isArray(data)) {
            if (
                typeof node.minItems === 'number' &&
                data.length < node.minItems
            ) {
                errors.push(
                    `${label(where)} has ${data.length} item(s), fewer than ${node.minItems}.`
                );
            }
            if (
                typeof node.maxItems === 'number' &&
                data.length > node.maxItems
            ) {
                errors.push(
                    `${label(where)} has ${data.length} items, more than ${node.maxItems}.`
                );
            }
            if (node.uniqueItems === true) {
                const seen = new Set<string>();
                data.forEach((item, index) => {
                    const key = JSON.stringify(item);
                    if (seen.has(key)) {
                        errors.push(
                            `${at(where, index)} repeats ${show(item)}.`
                        );
                    }
                    seen.add(key);
                });
            }
            if (node.items !== undefined) {
                data.forEach((item, index) => {
                    errors.push(...sub(node.items, item, at(where, index)));
                });
            }
        }
        if (isObject(data)) {
            const properties = isObject(node.properties) ? node.properties : {};
            if (Array.isArray(node.required)) {
                for (const key of node.required as string[]) {
                    if (!Object.hasOwn(data, key)) {
                        errors.push(`${at(where, key)} is missing.`);
                    }
                }
            }
            for (const [key, child] of Object.entries(properties)) {
                if (Object.hasOwn(data, key)) {
                    errors.push(...sub(child, data[key], at(where, key)));
                }
            }
            if (node.additionalProperties === false) {
                for (const key of Object.keys(data)) {
                    if (!Object.hasOwn(properties, key)) {
                        errors.push(`${at(where, key)} is not a known field.`);
                    }
                }
            }
        }
        if (Array.isArray(node.anyOf)) {
            const alternatives = node.anyOf as unknown[];
            const tries = alternatives.map((child) => sub(child, data, where));
            if (!tries.some((t) => t.length === 0)) {
                // Report the alternatives meant for this type of value, such
                // as the sha rather than the null of "a sha or null".
                const fitting = tries.filter((_, i) =>
                    typeFits(alternatives[i], data)
                );
                const reported = fitting.length > 0 ? fitting : tries;
                errors.push(...new Set(reported.flat()));
            }
        }
        if (Array.isArray(node.allOf)) {
            for (const child of node.allOf) {
                errors.push(...sub(child, data, where));
            }
        }
        if (Object.hasOwn(node, 'if')) {
            if (sub(node.if, data, where).length === 0) {
                const then = node.then;
                const why =
                    isObject(then) && typeof then.description === 'string'
                        ? ` (${then.description})`
                        : '';
                errors.push(
                    ...sub(then, data, where).map(
                        (e) => `${e.replace(/\.$/, '')}${why}.`
                    )
                );
            }
        }
        return errors;
    }

    return (value) => check(root, value, '');
}

/**
 * Validates a value against a JSON Schema that uses only the supported keywords.
 * @param schema - the root schema
 * @param value - the value to check
 * @returns one message per broken rule; empty when valid
 */
export function validate(schema: unknown, value: unknown): string[] {
    return compileSchema(schema)(value);
}
