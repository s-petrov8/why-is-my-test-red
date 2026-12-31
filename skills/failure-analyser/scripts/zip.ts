/**
 * Reads zip files with Node alone: GitHub's artifacts, and the Playwright HTML
 * and blob reports and traces inside them.
 */
import { inflateRawSync } from 'node:zlib';

const END = 0x06054b50;
const ENTRY = 0x02014b50;
const LOCAL = 0x04034b50;
const END_LENGTH = 22;
const MAX_COMMENT = 0xffff;

/** The most bytes one unpacked file may take, against a zip made to fill the disk. */
export const MAX_FILE = 2 ** 30;

/** A zip's files by their path; each is unpacked when it is asked for. */
export type ZipFiles = Map<string, () => Buffer>;

/** Tells whether a file's first bytes are those of a zip. */
export function isZip(bytes: Buffer): boolean {
    return (
        bytes.length >= END_LENGTH &&
        [LOCAL, END].includes(bytes.readUInt32LE(0))
    );
}

/**
 * Lists the files of a zip. Folders are left out, and so is a path that leads
 * out of the folder the zip is unpacked in.
 * @param bytes - the whole zip
 */
export function readZip(bytes: Buffer): ZipFiles {
    let end = bytes.length - END_LENGTH;
    const stop = Math.max(0, end - MAX_COMMENT);
    while (end >= stop && bytes.readUInt32LE(end) !== END) end--;
    if (end < stop) throw new Error('not a complete zip file');

    const files: ZipFiles = new Map();
    const count = bytes.readUInt16LE(end + 10);
    let at = bytes.readUInt32LE(end + 16);
    if (count === 0xffff || at === 0xffffffff) {
        throw new Error('the zip is too large to read (zip64)');
    }
    for (let i = 0; i < count; i++) {
        if (bytes.readUInt32LE(at) !== ENTRY) {
            throw new Error('the zip has a damaged list of files');
        }
        const method = bytes.readUInt16LE(at + 10);
        const packed = bytes.readUInt32LE(at + 20);
        const size = bytes.readUInt32LE(at + 24);
        const nameLength = bytes.readUInt16LE(at + 28);
        const local = bytes.readUInt32LE(at + 42);
        const name = bytes
            .toString('utf8', at + 46, at + 46 + nameLength)
            .replaceAll('\\', '/');
        at +=
            46 +
            nameLength +
            bytes.readUInt16LE(at + 30) +
            bytes.readUInt16LE(at + 32);
        if (name.endsWith('/') || !isInside(name)) continue;
        files.set(name, () => {
            if (size > MAX_FILE) throw new Error(`${name} is too large`);
            if (bytes.readUInt32LE(local) !== LOCAL) {
                throw new Error(`${name} is damaged`);
            }
            const start =
                local +
                30 +
                bytes.readUInt16LE(local + 26) +
                bytes.readUInt16LE(local + 28);
            const data = bytes.subarray(start, start + packed);
            if (method === 0) return Buffer.from(data);
            if (method !== 8) {
                throw new Error(`${name} is packed in an unknown way`);
            }
            return inflateRawSync(data, { maxOutputLength: MAX_FILE });
        });
    }
    return files;
}

function isInside(name: string): boolean {
    return (
        name !== '' &&
        !name.startsWith('/') &&
        !/^[A-Za-z]:/.test(name) &&
        !name.includes('\0') &&
        !name.split('/').includes('..')
    );
}
