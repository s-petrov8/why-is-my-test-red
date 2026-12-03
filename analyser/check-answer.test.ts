import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const script = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'check-answer.ts'
);

function check(answer: unknown): { status: number | null; output: string } {
    const root = mkdtempSync(path.join(tmpdir(), 'check-answer-'));
    const file = path.join(root, 'answer.json');
    writeFileSync(file, JSON.stringify(answer));
    const run = spawnSync(process.execPath, [script, file], {
        encoding: 'utf8',
    });
    rmSync(root, { recursive: true, force: true });
    return { status: run.status, output: run.stdout + run.stderr };
}

void describe('check-answer command line', () => {
    const group = {
        tests: ['tests/app/api/login.spec.ts > login > works'],
        verdict: 'code change',
        commit: SHA,
        confidence: 0.9,
        leaning: null,
        last_passed: { run_id: 1000, ohrm_sha: SHA, test_sha: SHA },
        flake: false,
        explanation: 'e',
        evidence: ['x'],
    };

    void it('exits 0 for an answer that matches the schema', () => {
        const run = check({
            schema_version: 1,
            failing_build: 1001,
            groups: [group],
        });
        assert.equal(run.status, 0, run.output);
        assert.match(run.output, /matches schema\/answer\.schema\.json/);
    });

    void it('exits 1 and names each broken rule', () => {
        const run = check({
            schema_version: 1,
            failing_build: 1001,
            groups: [{ ...group, verdict: 'regression' }],
        });
        assert.equal(run.status, 1);
        assert.match(
            run.output,
            /does not match schema\/answer\.schema\.json:\n- groups\[0\]\.verdict is "regression", not one of/
        );
    });

    void it('refuses an answer without schema_version or with another', () => {
        const missing = check({ failing_build: 1001, groups: [group] });
        assert.equal(missing.status, 1);
        assert.match(missing.output, /- schema_version is missing\./);
        const other = check({
            schema_version: 2,
            failing_build: 1001,
            groups: [group],
        });
        assert.equal(other.status, 1);
        assert.match(
            other.output,
            /- schema_version is 2; this checker validates version 1\./
        );
    });

    void it('exits 2 with a usage line when the file is missing', () => {
        const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
        assert.equal(run.status, 2);
        assert.match(run.stderr, /Usage/);
    });
});
