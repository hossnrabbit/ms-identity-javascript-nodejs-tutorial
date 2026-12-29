import { spawnSync } from 'node:child_process';

const levels = ['info', 'low', 'moderate', 'high', 'critical'];

export function audit(cwd) {
    const args = ['audit', '--omit=dev', '--package-lock-only', '--ignore-scripts', '--audit-level=info', '--json'];
    const win = process.platform === 'win32';
    const run = spawnSync(win ? 'cmd.exe' : 'npm', win ? ['/d', '/c', 'npm.cmd', ...args] : args,
        { cwd, encoding: 'utf8', timeout: 90000, maxBuffer: 8 * 1024 * 1024 });
    if (run.error) throw run.error;
    return run;
}

function requireEvidence(ok) {
    if (!ok) throw new Error('invalid npm audit evidence');
}

function findings(raw, exitCode) {
    let report;
    try { report = JSON.parse(raw); } catch { throw new Error('invalid npm audit evidence'); }
    const vulns = report?.vulnerabilities;
    requireEvidence(!report?.error && report?.auditReportVersion === 2 && vulns &&
        typeof vulns === 'object' && !Array.isArray(vulns));
    const entries = Object.entries(vulns);
    requireEvidence(report.metadata?.vulnerabilities?.total === entries.length &&
        exitCode === (entries.length ? 1 : 0));
    const result = new Map();
    for (const [name, v] of entries) {
        requireEvidence(v?.name === name && typeof v.isDirect === 'boolean' && levels.includes(v.severity) &&
            Array.isArray(v.nodes) && v.nodes.length && Array.isArray(v.via) && v.via.length);
        for (const node of v.nodes) {
            requireEvidence(typeof node === 'string' && node.length > 0);
            for (const via of v.via) {
                const indirect = typeof via === 'string';
                requireEvidence(indirect ? Object.hasOwn(vulns, via) :
                    Number.isSafeInteger(via?.source) && via.source > 0 && levels.includes(via.severity));
                const key = JSON.stringify([name, node, v.isDirect, indirect ? via : via.source]);
                result.set(key, { packageSeverity: levels.indexOf(v.severity),
                    advisorySeverity: indirect ? -1 : levels.indexOf(via.severity) });
            }
        }
    }
    return result;
}

export function compareAudits(base, candidate) {
    const before = findings(base.stdout, base.status);
    const after = findings(candidate.stdout, candidate.status);
    const regressions = [];
    for (const [key, severity] of after) {
        const prior = before.get(key);
        if (!prior || severity.packageSeverity > prior.packageSeverity || severity.advisorySeverity > prior.advisorySeverity) {
            regressions.push(JSON.parse(key));
        }
    }
    return { baselineFindings: before.size, candidateFindings: after.size, regressions };
}
