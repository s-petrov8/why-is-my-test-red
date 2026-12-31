import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maskJson, maskLines, maskText } from './mask.ts';

const hidden: [string, string, string][] = [
    ['a header in a log', 'Authorization: Bearer abc.def-secret-123', 'secret'],
    ['a cookie header', 'set-cookie: sid=topsecret; Path=/', 'topsecret'],
    ['a header in code', `{ authorization: 'Bearer demo-secret' }`, 'secret'],
    ['a sign-in body', '{"user":"ann","password":"hunter2"}', 'hunter2'],
    [
        'a password with a quote in it',
        '{"password":"hun\\"ter2","user":"ann"}',
        'ter2',
    ],
    [
        'JSON inside JSON',
        '{"body":"{\\"password\\":\\"hunter2\\"}"}',
        'hunter2',
    ],
    ['a form', 'user=ann&password=hunter2&next=%2F', 'hunter2'],
    ['a link with a token', 'GET /reset?token=abc123&lang=en', 'abc123'],
    ['a setting in a log', 'DB_PASSWORD=hunter2 started', 'hunter2'],
    ['a setting in YAML', 'admin_password: hunter22', 'hunter22'],
    ['a database address', 'postgres://app:hunter2@db:5432/shop', 'hunter2'],
    ['a GitHub token', `git clone ghp_${'a1'.repeat(18)}`, 'a1a1'],
    ['a Claude key', 'using sk-ant-api03-abcdefghijklmnop', 'abcdef'],
    ['a web token', 'got eyJhbGciOiJIUzI1.eyJzdWIiOiIx.c2ln', 'eyJ'],
    [
        'a private key',
        '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----',
        'MIIE',
    ],
    ['a page snapshot', '- textbox "Password" [ref=e4]: hunter2', 'hunter2'],
    ['a step', `Fill "hunter2" getByLabel('Password')`, 'hunter2'],
];

for (const [what, text, secret] of hidden) {
    test(`hides ${what}`, () => {
        const masked = maskText(text);
        assert.ok(!masked.includes(secret), masked);
        assert.match(masked, /\[masked-\d+-characters\]/);
        assert.equal(maskText(masked), masked, 'masking twice changes nothing');
    });
}

const kept = [
    'Error: expect(locator).toHaveText(expected) failed',
    'Expected: "Wrong password"\nReceived: "Password is required"',
    '{"password":"","token":null,"token_type":"bearer","count":3}',
    'authorization: ',
    'Basic functionality works',
    'GET /products?page=2&sort=price 200',
    '- textbox "Name": Ann',
    `Fill "Ann" getByLabel('Name')`,
    'at /home/runner/work/shop/shop/tests/token.spec.ts:12:5',
    '2026-01-01T10:00:00Z db ready on postgres://db:5432/shop',
];
for (const text of kept) {
    test(`keeps ${JSON.stringify(text.slice(0, 50))}`, () => {
        assert.equal(maskText(text), text);
    });
}

test('says how long a hidden value was', () => {
    assert.equal(
        maskText('password=hunter2&a=1'),
        'password=[masked-7-characters]&a=1'
    );
});

test('hides headers, cookies and typed passwords in a trace', () => {
    const line = JSON.stringify({
        request: {
            url: '/login?token=abc123',
            headers: [
                { name: 'Authorization', value: 'custom secret-1' },
                { name: 'Accept', value: 'text/html' },
            ],
            cookies: [{ name: 'theme', value: 'secret-2' }],
        },
        params: { selector: 'internal:label="Password"i', value: 'secret-3' },
        dom: ['INPUT', { type: 'password', __playwright_value_: 'secret-4' }],
        size: 12,
    });
    const masked = maskLines(`${line}\nnot json password=secret-5\n`);
    assert.doesNotMatch(masked, /secret-\d|abc123/);
    assert.match(masked, /text\/html/);
    assert.match(masked, /"size":12/);
    assert.equal(masked.split('\n').length, 3);
});

test('keeps numbers and empty values under a secret name', () => {
    const value = { tokens: 12, token: '', session_id: null, secret: true };
    assert.deepEqual(maskJson(value), value);
});

test('reads a long text without a break quickly', () => {
    const started = Date.now();
    maskText(`"data":"${'aB3'.repeat(1_000_000)}"`);
    maskText('a-b.c_'.repeat(300_000));
    assert.ok(Date.now() - started < 5000);
});
