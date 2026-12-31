import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { zip } from './test-build.ts';
import { isZip, readZip } from './zip.ts';

test('reads the files of a zip', () => {
    const bytes = zip({ 'a.txt': 'one', 'data/b.txt': 'two' });
    const files = readZip(bytes);
    assert.ok(isZip(bytes));
    assert.deepEqual([...files.keys()], ['a.txt', 'data/b.txt']);
    assert.equal(files.get('data/b.txt')?.().toString(), 'two');
});

test('unpacks a compressed file', () => {
    const packed = deflateRawSync('one two one two');
    const bytes = zip({ 'a.txt': packed });
    bytes.writeUInt16LE(8, 8);
    bytes.writeUInt16LE(8, bytes.length - 22 - 51 + 10);
    assert.equal(readZip(bytes).get('a.txt')?.().toString(), 'one two one two');
});

test('leaves out folders and paths that lead out of the folder', () => {
    const files = readZip(
        zip({ 'data/': '', '../up': '', '/etc/x': '', 'a/../../b': '', ok: '' })
    );
    assert.deepEqual([...files.keys()], ['ok']);
});

test('refuses a file that is not a whole zip', () => {
    assert.equal(isZip(Buffer.from('<html>')), false);
    assert.throws(
        () => readZip(zip({ 'a.txt': 'one' }).subarray(0, 40)),
        /not a complete zip/
    );
});
