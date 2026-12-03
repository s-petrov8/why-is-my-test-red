import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    mkdtempSync,
    mkdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    type Answer,
    type Card,
    type Group,
    commitMatches,
    isFlake,
    parseAnswer,
    parseCard,
    renderReport,
    score,
} from './score.ts';

const FLAKE =
    'tests/app/api/employeeSearch.spec.ts > api/v2/pim/employees GET > should combine the name and employee id filters with AND semantics';
const A1 = 'tests/app/api/leaveBalance.spec.ts > balance > first';
const A2 = 'tests/app/api/leaveBalance.spec.ts > balance > second';
const OTHER = 'tests/app/api/login.spec.ts > login > other';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const BUILD = '1001';

function card(overrides: Partial<Card> = {}): Card {
    return {
        fault_id: 'f01',
        verdict: 'code change',
        commit: SHA,
        failing_build: { run_id: BUILD },
        failing_tests: [A1, A2],
        flake_tests: [],
        ...overrides,
    };
}

function group(overrides: Partial<Group> = {}): Group {
    return {
        tests: [A1, A2],
        verdict: 'code change',
        commit: SHA.slice(0, 7),
        confidence: 0.9,
        leaning: null,
        last_passed: { run_id: '1000', ohrm_sha: SHA, test_sha: SHA },
        ...overrides,
    };
}

function answer(groups: Group[], failingBuild: string = BUILD): Answer {
    return { failing_build: failingBuild, groups };
}

void describe('score: one fault', () => {
    void it('finds a fault whose group, verdict and commit prefix match', () => {
        const [result] = score([card()], [answer([group()])]).faults;
        assert.equal(result.found, true);
        assert.equal(result.reason, null);
    });

    void it('reports no answer when no answer has the failing build', () => {
        const [result] = score([card()], [answer([group()], '9999')]).faults;
        assert.equal(result.reason, 'no answer');
    });

    void it('reports tests split across groups', () => {
        const [result] = score(
            [card()],
            [answer([group({ tests: [A1] }), group({ tests: [A2] })])]
        ).faults;
        assert.equal(result.reason, 'tests split across groups');
        assert.match(result.detail, /groups 1, 2/);
    });

    void it('reports extra tests in the group', () => {
        const [result] = score(
            [card()],
            [answer([group({ tests: [A1, A2, OTHER] })])]
        ).faults;
        assert.equal(result.reason, 'extra tests in the group');
    });

    void it('counts the flake mixed into the fault group as extra tests', () => {
        const [result] = score(
            [card({ flake_tests: [FLAKE] })],
            [answer([group({ tests: [A1, A2, FLAKE] })])]
        ).faults;
        assert.equal(result.reason, 'extra tests in the group');
    });

    void it('reports tests missing when the group lacks some of them', () => {
        const [result] = score(
            [card()],
            [answer([group({ tests: [A1] })])]
        ).faults;
        assert.equal(result.reason, 'tests missing');
    });

    void it('reports tests missing when no group holds any of them', () => {
        const [result] = score(
            [card()],
            [answer([group({ tests: [OTHER] })])]
        ).faults;
        assert.equal(result.reason, 'tests missing');
    });

    void it('reports undetermined apart from a wrong verdict', () => {
        const [result] = score(
            [card()],
            [answer([group({ verdict: 'undetermined', commit: null })])]
        ).faults;
        assert.equal(result.reason, 'undetermined');
    });

    void it('reports a wrong verdict', () => {
        const [result] = score(
            [card()],
            [answer([group({ verdict: 'infra problem', commit: null })])]
        ).faults;
        assert.equal(result.reason, 'wrong verdict');
    });

    void it('reports a wrong commit', () => {
        const [result] = score(
            [card()],
            [answer([group({ commit: 'fedcba9876' })])]
        ).faults;
        assert.equal(result.reason, 'wrong commit');
    });

    void it('reports a missing commit on a code change as a wrong commit', () => {
        const [result] = score(
            [card()],
            [answer([group({ commit: null })])]
        ).faults;
        assert.equal(result.reason, 'wrong commit');
    });

    void it('ignores the commit for a verdict other than code change', () => {
        const [result] = score(
            [card({ verdict: 'test script problem', commit: null })],
            [answer([group({ verdict: 'test script problem', commit: null })])]
        ).faults;
        assert.equal(result.found, true);
    });

    void it('finds the fault beside the flake in its own group', () => {
        const [result] = score(
            [card({ flake_tests: [FLAKE] })],
            [
                answer([
                    group(),
                    group({
                        tests: [FLAKE],
                        verdict: 'test script problem',
                        commit: null,
                    }),
                ]),
            ]
        ).faults;
        assert.equal(result.found, true);
    });
});

void describe('score: the confidence rule', () => {
    void it('refuses a verdict below the threshold', () => {
        const [result] = score(
            [card()],
            [answer([group({ confidence: 0.1 })])]
        ).faults;
        assert.equal(result.reason, 'breaks confidence rule');
        assert.match(result.detail, /below 0\.7/);
    });

    void it('refuses a leaning at or above the threshold', () => {
        const [result] = score(
            [card()],
            [
                answer([
                    group({
                        verdict: 'undetermined',
                        commit: null,
                        confidence: 0.7,
                        leaning: { verdict: 'code change', commit: SHA },
                    }),
                ]),
            ]
        ).faults;
        assert.equal(result.reason, 'breaks confidence rule');
        assert.match(result.detail, /has a leaning/);
    });

    void it('refuses a leaning beside a verdict', () => {
        const [result] = score(
            [card()],
            [
                answer([
                    group({
                        confidence: 0.95,
                        leaning: { verdict: 'infra problem', commit: null },
                    }),
                ]),
            ]
        ).faults;
        assert.equal(result.reason, 'breaks confidence rule');
    });

    void it('keeps an undetermined group with a leaning below the threshold', () => {
        const [result] = score(
            [card()],
            [
                answer([
                    group({
                        verdict: 'undetermined',
                        commit: null,
                        confidence: 0.69,
                        leaning: { verdict: 'code change', commit: SHA },
                    }),
                ]),
            ]
        ).faults;
        assert.equal(result.reason, 'undetermined');
    });

    void it('accepts a verdict exactly at the threshold', () => {
        const [result] = score(
            [card()],
            [answer([group({ confidence: 0.7 })])]
        ).faults;
        assert.equal(result.found, true);
    });
});

void describe('score: invalid answers', () => {
    const invalid: Answer = {
        failing_build: BUILD,
        groups: [],
        invalid: ['groups[0].flake is missing.'],
    };

    void it('counts every fault of an invalid answer as wrong', () => {
        const result = score([card()], [invalid]);
        assert.equal(result.faults[0].found, false);
        assert.equal(result.faults[0].reason, 'invalid answer');
        assert.deepEqual(result.invalidAnswers, [
            { failingBuild: BUILD, errors: ['groups[0].flake is missing.'] },
        ]);
    });

    void it('still scores the other builds', () => {
        const other = card({
            fault_id: 'f02',
            failing_build: { run_id: '1002' },
        });
        const result = score(
            [card(), other],
            [invalid, answer([group()], '1002')]
        );
        assert.deepEqual(
            result.faults.map((f) => [f.faultId, f.found, f.reason]),
            [
                ['f01', false, 'invalid answer'],
                ['f02', true, null],
            ]
        );
    });

    void it('lists the errors of each invalid answer in the report', () => {
        const report = renderReport(score([card()], [invalid]));
        assert.match(report, /Wrong: 1\./);
        assert.match(
            report,
            /## Answers that don't match schema\/answer\.schema\.json\n\nEach counts as wrong for every fault of its build\.\n\n1001:\n\n- groups\[0\]\.flake is missing\./
        );
    });
});

void describe('score: commit prefixes', () => {
    void it('accepts a prefix of 7 or more characters', () => {
        assert.equal(commitMatches(SHA.slice(0, 7), SHA), true);
        assert.equal(commitMatches(SHA.toUpperCase(), SHA), true);
    });

    void it('refuses a prefix shorter than 7 characters', () => {
        assert.equal(commitMatches(SHA.slice(0, 6), SHA), false);
    });

    void it('refuses a different commit', () => {
        assert.equal(commitMatches('1123456', SHA), false);
    });
});

void describe('score: the known flake', () => {
    const flakeGroup = group({
        tests: [FLAKE],
        verdict: 'test script problem',
        commit: null,
    });

    void it('recognises the flake by spec and title', () => {
        assert.equal(isFlake(FLAKE), true);
        assert.equal(isFlake(A1), false);
        assert.equal(
            isFlake('tests/app/api/other.spec.ts > x > AND semantics'),
            false
        );
    });

    void it('accepts the flake as its own group with test script problem', () => {
        const result = score(
            [card({ flake_tests: [FLAKE] })],
            [answer([group(), flakeGroup])]
        );
        assert.equal(result.flakes.length, 1);
        assert.equal(result.flakes[0].found, true);
        assert.equal(result.faults.length, 1);
    });

    void it('reports the flake with a wrong verdict', () => {
        const [flake] = score(
            [card({ flake_tests: [FLAKE] })],
            [answer([group(), { ...flakeGroup, verdict: 'infra problem' }])]
        ).flakes;
        assert.equal(flake.reason, 'wrong verdict');
    });

    void it('reports the flake sharing a group with the fault', () => {
        const [flake] = score(
            [card({ flake_tests: [FLAKE] })],
            [answer([group({ tests: [A1, A2, FLAKE] })])]
        ).flakes;
        assert.equal(flake.reason, 'extra tests in the group');
    });

    void it('reports the flake missing when the card lists it and no group does', () => {
        const [flake] = score(
            [card({ flake_tests: [FLAKE] })],
            [answer([group()])]
        ).flakes;
        assert.equal(flake.reason, 'tests missing');
    });

    void it('has no flake row when the card lists no flake test', () => {
        assert.equal(score([card()], [answer([group()])]).flakes.length, 0);
    });

    void it('reads the flake from the card, not from the answer', () => {
        const result = score([card()], [answer([group(), flakeGroup])]);
        assert.equal(result.flakes.length, 0);
        assert.deepEqual(result.unexpectedTests, [
            { failingBuild: BUILD, test: FLAKE },
        ]);
    });
});

void describe('score: tests no card explains', () => {
    void it('lists an answered test that is in no card and is not a flake test of the card', () => {
        const result = score(
            [card({ flake_tests: [FLAKE] })],
            [answer([group(), group({ tests: [OTHER, FLAKE] })])]
        );
        assert.deepEqual(result.unexpectedTests, [
            { failingBuild: BUILD, test: OTHER },
        ]);
    });

    void it('lists an answer whose build has no card', () => {
        const result = score([card()], [answer([group()]), answer([], '2002')]);
        assert.deepEqual(result.answersWithoutCard, ['2002']);
    });

    void it('refuses two answers for one build', () => {
        assert.throws(
            () => score([card()], [answer([group()]), answer([group()])]),
            /Two answers/
        );
    });
});

void describe('renderReport', () => {
    void it('counts found, wrong, undetermined and no answer apart', () => {
        const cards = [
            card({ fault_id: 'f01', failing_build: { run_id: '1' } }),
            card({ fault_id: 'f02', failing_build: { run_id: '2' } }),
            card({ fault_id: 'f03', failing_build: { run_id: '3' } }),
            card({ fault_id: 'f04', failing_build: { run_id: '4' } }),
        ];
        const answers = [
            answer([group()], '1'),
            answer([group({ verdict: 'infra problem' })], '2'),
            answer([group({ verdict: 'undetermined' })], '3'),
        ];
        const report = renderReport(score(cards, answers));
        assert.match(
            report,
            /Faults: 4\. Found: 1\. Wrong: 1\. Undetermined: 1\. No answer: 1\./
        );
        assert.match(
            report,
            /\| f02 \| 2 \| not found \| wrong verdict \| 0\.9 \| {2}\|/
        );
    });

    void it('prints the confidence and the leaning beside a fault', () => {
        const report = renderReport(
            score(
                [card()],
                [
                    answer([
                        group({
                            verdict: 'undetermined',
                            commit: null,
                            confidence: 0.55,
                            leaning: { verdict: 'code change', commit: SHA },
                        }),
                    ]),
                ]
            )
        );
        assert.match(
            report,
            /\| f01 \| 1001 \| not found \| undetermined \| 0\.55 \| code change 0123456 \|/
        );
    });
});

void describe('parseCard and parseAnswer', () => {
    const rawCard = {
        fault_id: 'f01',
        kind: 'app_bug',
        verdict: 'code change',
        commit: SHA,
        passing_build: { run_id: 1000, ohrm_ref: 'x' },
        failing_build: { run_id: 1001, ohrm_ref: 'y' },
        failing_tests: [A1],
        flake_tests: [FLAKE],
        what: 'w',
        file: 'f',
    };

    void it('reads a card and turns its run id into a string', () => {
        assert.equal(parseCard(rawCard, 'c.json').failing_build.run_id, '1001');
    });

    void it('refuses a code change card without a commit', () => {
        assert.throws(
            () => parseCard({ ...rawCard, commit: null }, 'c.json'),
            /needs a commit/
        );
    });

    void it('reads the flake tests of a card', () => {
        assert.deepEqual(parseCard(rawCard, 'c.json').flake_tests, [FLAKE]);
        assert.deepEqual(
            parseCard({ ...rawCard, flake_tests: [] }, 'c.json').flake_tests,
            []
        );
    });

    void it('refuses the flake in failing_tests', () => {
        assert.throws(
            () =>
                parseCard({ ...rawCard, failing_tests: [A1, FLAKE] }, 'c.json'),
            /belongs in flake_tests/
        );
    });

    void it('refuses a test other than the flake in flake_tests', () => {
        assert.throws(
            () => parseCard({ ...rawCard, flake_tests: [A2] }, 'c.json'),
            /not the known flake/
        );
    });

    void it('refuses a card without flake_tests', () => {
        const { flake_tests: _omitted, ...withoutFlakes } = rawCard;
        assert.throws(
            () => parseCard(withoutFlakes, 'c.json'),
            /flake_tests is not a list/
        );
    });

    void it('refuses an unknown verdict', () => {
        assert.throws(
            () => parseCard({ ...rawCard, verdict: 'regression' }, 'c.json'),
            /verdict/
        );
    });

    const rawGroup = {
        tests: [A1],
        verdict: 'infra problem',
        commit: null,
        confidence: 0.8,
        leaning: null,
        last_passed: { run_id: 1000, ohrm_sha: SHA, test_sha: SHA },
        flake: false,
        explanation: 'e',
        evidence: ['x'],
    };
    // Through JSON, as from a file: a field set to undefined is left out.
    const rawAnswer = (groupFields: Record<string, unknown>): unknown =>
        JSON.parse(
            JSON.stringify({
                schema_version: 1,
                failing_build: 1001,
                groups: [{ ...rawGroup, ...groupFields }],
            })
        );
    const refuses = (
        groupFields: Record<string, unknown>,
        message: RegExp
    ): void => {
        const parsed = parseAnswer(rawAnswer(groupFields), 'a.json');
        assert.deepEqual(parsed.groups, []);
        assert.match((parsed.invalid ?? []).join('\n'), message);
    };

    void it('reads an answer group without a commit', () => {
        const parsed = parseAnswer(rawAnswer({}), 'a.json');
        assert.equal(parsed.failing_build, '1001');
        assert.equal(parsed.groups[0].commit, null);
        assert.equal(parsed.groups[0].confidence, 0.8);
        assert.equal(parsed.groups[0].last_passed?.run_id, '1000');
    });

    void it('reads an answer with no groups', () => {
        const parsed = parseAnswer(
            { failing_build: 1001, groups: [] },
            'a.json'
        );
        assert.deepEqual(parsed.groups, []);
    });

    void it('reads a group with no last passing run', () => {
        const parsed = parseAnswer(rawAnswer({ last_passed: null }), 'a.json');
        assert.equal(parsed.groups[0].last_passed, null);
    });

    void it('refuses a group without one of its fields', () => {
        for (const field of Object.keys(rawGroup)) {
            refuses(
                { [field]: undefined },
                new RegExp(`groups\\[0\\]\\.${field} is missing`)
            );
        }
    });

    void it('refuses a field the schema does not know', () => {
        refuses({ cause: 'x' }, /groups\[0\]\.cause is not a known field/);
    });

    void it('refuses a run id given as a string, keeping it as the build', () => {
        const parsed = parseAnswer(
            { failing_build: '1001', groups: [] },
            'a.json'
        );
        assert.equal(parsed.failing_build, '1001');
        assert.match(
            (parsed.invalid ?? []).join('\n'),
            /failing_build is "1001", not integer/
        );
    });

    void it('reads an answer written before schema_version as version 1', () => {
        const parsed = parseAnswer(
            { failing_build: 1001, groups: [rawGroup] },
            'a.json'
        );
        assert.equal(parsed.invalid, undefined);
        assert.equal(parsed.groups.length, 1);
    });

    void it('refuses another schema_version', () => {
        const parsed = parseAnswer(
            { schema_version: 2, failing_build: 1001, groups: [] },
            'a.json'
        );
        assert.deepEqual(parsed.invalid, [
            'schema_version is 2; this checker validates version 1.',
        ]);
    });

    void it('takes the failing build of an invalid answer from the file name', () => {
        const parsed = parseAnswer({ groups: 'none' }, 'answers/1002.json');
        assert.equal(parsed.failing_build, '1002');
        assert.match(
            (parsed.invalid ?? []).join('\n'),
            /failing_build is missing/
        );
        assert.throws(
            () => parseAnswer({ groups: 'none' }, 'answers/a.json'),
            /neither the answer nor the file name has a failing build/
        );
    });

    void it('refuses a confidence outside 0 to 1 or not a number', () => {
        refuses({ confidence: -0.1 }, /confidence is -0\.1, below 0/);
        refuses({ confidence: 1.5 }, /confidence is 1\.5, above 1/);
        refuses({ confidence: '0.8' }, /confidence is "0\.8", not number/);
    });

    void it('refuses an unknown verdict in an answer', () => {
        refuses(
            { verdict: 'regression' },
            /verdict is "regression", not one of/
        );
    });

    void it('reads a leaning on an undetermined group', () => {
        const parsed = parseAnswer(
            rawAnswer({
                verdict: 'undetermined',
                confidence: 0.4,
                leaning: { verdict: 'code change', commit: SHA },
            }),
            'a.json'
        );
        assert.deepEqual(parsed.groups[0].leaning, {
            verdict: 'code change',
            commit: SHA,
        });
    });

    void it('refuses a commit on an undetermined or infra group', () => {
        for (const verdict of ['undetermined', 'infra problem']) {
            refuses(
                { verdict, commit: SHA, confidence: 0.4 },
                /groups\[0\]\.commit is "[0-9a-f]+", not null \(an infra problem or undetermined group has no commit/
            );
        }
    });

    void it('refuses a code change without a full commit', () => {
        refuses(
            { verdict: 'code change', commit: null },
            /commit is null, not string \(a code change names its app commit\)/
        );
        refuses(
            { verdict: 'code change', commit: SHA.slice(0, 7) },
            /commit is "0123456", which does not match/
        );
    });

    void it('refuses a last passing run without a test commit', () => {
        refuses(
            { last_passed: { run_id: 1000, ohrm_sha: SHA } },
            /last_passed\.test_sha is missing/
        );
    });

    void it('reads a last passing run whose app commit is unknown', () => {
        const parsed = parseAnswer(
            rawAnswer({
                last_passed: { run_id: 1000, ohrm_sha: null, test_sha: SHA },
            }),
            'a.json'
        );
        assert.equal(parsed.groups[0].last_passed?.ohrm_sha, null);
    });

    void it('refuses an undetermined leaning', () => {
        refuses(
            {
                verdict: 'undetermined',
                confidence: 0.4,
                leaning: { verdict: 'undetermined', commit: null },
            },
            /leaning\.verdict is "undetermined", not one of/
        );
    });

    void it('refuses a group with no tests, a repeated test or no evidence', () => {
        refuses({ tests: [] }, /tests has 0 item\(s\), fewer than 1/);
        refuses({ tests: [A1, A1] }, /tests\[1\] repeats/);
        refuses({ evidence: [] }, /evidence has 0 item\(s\), fewer than 1/);
    });

    void it('lists every broken rule in one message', () => {
        refuses(
            { confidence: 2, flake: 'no' },
            /confidence is 2, above 1\.\ngroups\[0\]\.flake is "no", not boolean/
        );
    });

    void it('leaves the confidence rule to the score', () => {
        const parsed = parseAnswer(
            rawAnswer({ verdict: 'infra problem', confidence: 0.4 }),
            'a.json'
        );
        assert.equal(parsed.groups[0].verdict, 'infra problem');
    });
});

void describe('command line', () => {
    const script = path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        'score.ts'
    );

    void it('scores the cards and answers in two folders and writes the report', () => {
        const root = mkdtempSync(path.join(tmpdir(), 'score-'));
        const cardsDir = path.join(root, 'cards');
        const answersDir = path.join(root, 'answers');
        mkdirSync(cardsDir);
        mkdirSync(answersDir);
        writeFileSync(
            path.join(cardsDir, 'f01.json'),
            JSON.stringify({
                fault_id: 'f01',
                verdict: 'code change',
                commit: SHA,
                failing_build: { run_id: 1001 },
                failing_tests: [A1],
                flake_tests: [],
            })
        );
        writeFileSync(
            path.join(answersDir, '1001.json'),
            JSON.stringify({
                failing_build: 1001,
                groups: [
                    {
                        tests: [A1],
                        verdict: 'code change',
                        commit: SHA,
                        confidence: 0.9,
                        leaning: null,
                        last_passed: {
                            run_id: 1000,
                            ohrm_sha: SHA,
                            test_sha: SHA,
                        },
                        flake: false,
                        explanation: 'e',
                        evidence: ['x'],
                    },
                ],
            })
        );
        const output = path.join(root, 'score.md');
        const run = spawnSync(
            process.execPath,
            [script, cardsDir, answersDir, output],
            { encoding: 'utf8' }
        );
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /Found: 1\./);
        assert.equal(readFileSync(output, 'utf8'), run.stdout);
        rmSync(root, { recursive: true, force: true });
    });

    void it('scores an invalid or unreadable answer as wrong and goes on', () => {
        const root = mkdtempSync(path.join(tmpdir(), 'score-'));
        const cardsDir = path.join(root, 'cards');
        const answersDir = path.join(root, 'answers');
        mkdirSync(cardsDir);
        mkdirSync(answersDir);
        for (const [id, build] of [
            ['f01', 1001],
            ['f02', 1002],
        ] as const) {
            writeFileSync(
                path.join(cardsDir, `${id}.json`),
                JSON.stringify({
                    fault_id: id,
                    verdict: 'code change',
                    commit: SHA,
                    failing_build: { run_id: build },
                    failing_tests: [A1],
                    flake_tests: [],
                })
            );
        }
        writeFileSync(
            path.join(answersDir, '1001.json'),
            JSON.stringify({ failing_build: 1001, groups: [{ tests: [A1] }] })
        );
        writeFileSync(path.join(answersDir, '1002.json'), '{ not json');
        const run = spawnSync(
            process.execPath,
            [script, cardsDir, answersDir],
            {
                encoding: 'utf8',
            }
        );
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /Found: 0\. Wrong: 2\./);
        assert.match(
            run.stdout,
            /\| f01 \| 1001 \| not found \| invalid answer \|/
        );
        assert.match(run.stdout, /groups\[0\]\.verdict is missing/);
        assert.match(run.stdout, /1002:\n\n- not valid JSON/);
        rmSync(root, { recursive: true, force: true });
    });

    void it('exits 2 with a usage line when a folder is missing', () => {
        const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
        assert.equal(run.status, 2);
        assert.match(run.stderr, /Usage/);
    });
});
