/**
 * Hides secrets in a build's evidence before the analyser reads it: sign-in
 * headers, cookies, tokens of known kinds, and values under a name such as
 * `password` or `api_key`. Each one becomes `[masked-24-characters]`, so it
 * still shows that a value was there. An empty value stays empty, because a
 * missing token is often why a test failed.
 *
 * It goes by names and shapes, so it can't know every secret, and it doesn't
 * read pictures.
 */

const SECRET_NAME =
    /pass(?:word|wd|phrase|code)|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization|cookie|session[-_]?id|^sid$|^pwd$/i;

/** A name with `token` or `cookie` in it whose value says nothing secret. */
const HARMLESS_NAME =
    /token[-_]?(?:type|count|limit|name|expir|url|endpoint)|cookie[-_]?(?:name|consent|banner|policy)|max[-_]?tokens/i;

/** Tells whether a value under this name is likely to be a secret. */
export function isSecretName(name: string): boolean {
    return SECRET_NAME.test(name) && !HARMLESS_NAME.test(name);
}

function hide(value: string): string {
    if (value.trim() === '' || value.startsWith('[masked-')) return value;
    return `[masked-${value.length}-characters]`;
}

const SHAPES = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    /\beyJ[\w-]{8,}\.[\w-]{4,}\.[\w-]*/g,
    /\bsk-[\w-]{16,}/g,
    /\b(?:sk|rk|pk)_(?:live|test)_\w{10,}/g,
    /\bgh[pousr]_\w{20,}/g,
    /\bgithub_pat_\w{20,}/g,
    /\bglpat-[\w-]{16,}/g,
    /\bnpm_\w{30,}/g,
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    /\bAIza[\w-]{30,}/g,
    /\bxox[abeoprs]-[\w-]{10,}/g,
];

/** A name of up to 60 characters; the limit keeps long texts quick to read. */
const NAME = '[\\w.\\-\\[\\]]{1,60}';

const QUOTED = [
    new RegExp(`(")(${NAME})"(\\s*:\\s*")((?:[^"\\\\]|\\\\.)*)(?=")`, 'g'),
    // JSON inside a JSON string has a backslash before each quote.
    new RegExp(
        `(\\\\")(${NAME})\\\\"(\\s*:\\s*\\\\")((?:(?!\\\\").)*)(?=\\\\")`,
        'g'
    ),
];

/** `name=value`, as in a URL, a form or a setting printed in a log. */
const PAIR = new RegExp(`(?<![\\w.\\-])(${NAME})(=)([^\\s&"'<>;,]+)`, 'g');

/** `Authorization: Bearer …`, as in a log or a command, to the line's end. */
const HEADER =
    /\b((?:proxy-)?authorization|(?:set-)?cookie|x-api-key|x-auth-token)(["']?\s*:\s*["'`]?)([^\r\n"'`\\]+)/gi;

const SETTING =
    /(?<![\w.-])((?:[\w.-]{0,40}[_.-])?(?:password|passwd|passphrase|secret|api[-_]?key|token))(["']?\s*:\s+["'`]?|["']\s*:\s*["'`])([^\s"'`,;{}]{6,})/gi;

/** A text box's value in Playwright's page snapshot. */
const TEXT_BOX = /(\btextbox "([^"\n]*)"(?: \[[^\]\n]*\])*: )("?)([^"\n]+)/g;

/** The value in a step's title, such as `Fill "hunter2" getByLabel('Password')`. */
const FILL = /\b((?:Fill|Type|Press sequentially) ")([^"\n]*)("[^\n]{0,200})/g;

/**
 * Masks the secrets in a text.
 * @param text - a log, a page snapshot, a request or response body, …
 */
export function maskText(text: string): string {
    let out = text;
    for (const shape of SHAPES) out = out.replace(shape, hide);
    for (const quoted of QUOTED) {
        out = out.replace(quoted, (all, quote, name, middle, value) =>
            isSecretName(name)
                ? `${quote}${name}${quote}${middle}${hide(value)}`
                : all
        );
    }
    return out
        .replace(
            /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@"']{0,100}:)([^\s/@"']{1,200})(?=@)/gi,
            (_, start, value) => start + hide(value)
        )
        .replace(
            /\b(Bearer\s+)([\w.~+/=-]{8,})/gi,
            (_, start, value) => start + hide(value)
        )
        .replace(
            /\b(Basic\s+)((?=[A-Za-z+/]*[0-9=])[A-Za-z0-9+/=]{8,})/g,
            (_, start, value) => start + hide(value)
        )
        .replace(HEADER, (all, name, middle, value) =>
            value.trim() === '' || value.includes('[masked-')
                ? all
                : name + middle + hide(value.trimEnd())
        )
        .replace(PAIR, (all, name, middle, value) =>
            isSecretName(name) ? name + middle + hide(value) : all
        )
        .replace(SETTING, (all, name, middle, value) =>
            value.startsWith('[masked-') || HARMLESS_NAME.test(name)
                ? all
                : name + middle + hide(value)
        )
        .replace(TEXT_BOX, (all, start, name, quote, value) =>
            isSecretName(name) ? start + quote + hide(value) : all
        )
        .replace(FILL, (all, start, value, rest) =>
            isSecretName(rest) ? start + hide(value) + rest : all
        );
}

type Json = Record<string, unknown>;

/**
 * Masks the secrets in parsed JSON, such as a report or a line of a trace. It
 * knows what the text alone doesn't show: a header's name beside its value,
 * the cookies of a request, and what a test typed into a password field.
 */
export function maskJson(value: unknown, secret = false): unknown {
    if (typeof value === 'string')
        return secret ? hide(value) : maskText(value);
    if (Array.isArray(value))
        return value.map((item) => maskJson(item, secret));
    if (typeof value !== 'object' || value === null) return value;

    const fields = value as Json;
    const { name, selector, type } = fields;
    const named =
        (typeof name === 'string' && isSecretName(name)) ||
        (typeof selector === 'string' && isSecretName(selector)) ||
        type === 'password';
    const out: Json = {};
    for (const [key, item] of Object.entries(fields)) {
        if (key === 'cookies' && Array.isArray(item)) {
            out[key] = item.map((cookie) =>
                typeof cookie === 'object' && cookie !== null
                    ? {
                          ...cookie,
                          value: maskJson((cookie as Json).value, true),
                      }
                    : cookie
            );
            continue;
        }
        const holdsValue =
            named && /^(?:value|text|content|__playwright_value_)$/.test(key);
        const isValue = typeof item === 'string';
        out[key] = maskJson(item, isValue && (holdsValue || isSecretName(key)));
    }
    return out;
}

/** Masks a file with one JSON object per line, as a trace has. */
export function maskLines(text: string): string {
    return text
        .split('\n')
        .map((line) => {
            if (!line.startsWith('{')) return maskText(line);
            try {
                return JSON.stringify(maskJson(JSON.parse(line)));
            } catch {
                return maskText(line);
            }
        })
        .join('\n');
}
