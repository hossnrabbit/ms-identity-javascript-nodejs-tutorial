import assert from 'node:assert/strict';
import test from 'node:test';
import { compareAudits } from './audit-delta.mjs';

function audit(ids, severity = 'moderate', node = 'node_modules/example') {
    const vulnerabilities = ids.length ? { example: { name: 'example', nodes: [node], isDirect: true, severity,
        via: ids.map(source => ({ source, severity })) } } : {};
    return { status: ids.length ? 1 : 0, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities,
        metadata: { vulnerabilities: { total: Object.keys(vulnerabilities).length } } }) };
}

test('retained and resolved findings do not block a proposal', () => {
    const before = audit([1, 2]);
    assert.deepEqual(compareAudits(before, audit([1])), { baselineFindings: 2, candidateFindings: 1, regressions: [] });
    assert.equal(compareAudits(before, audit([])).regressions.length, 0);
});
test('a replacement advisory, severity increase or new dependency path blocks even at equal counts', () => {
    for (const next of [audit([2]), audit([1], 'high'), audit([1], 'moderate', 'node_modules/a/node_modules/example')]) {
        assert.equal(compareAudits(audit([1]), next).regressions.length, 1);
    }
});
test('registry failure or incomplete evidence is not a clean audit or an accepted baseline', () => {
    for (const bad of [{ status: 1, stdout: '{"error":{"code":"E403"}}' }, { status: 1, stdout: '' },
        { ...audit([]), status: 1 }, { ...audit([1]), stdout: audit([1]).stdout.replace('"total":1', '"total":0') }]) {
        assert.throws(() => compareAudits(bad, audit([])), /invalid npm audit evidence/);
        assert.throws(() => compareAudits(audit([]), bad), /invalid npm audit evidence/);
    }
});
