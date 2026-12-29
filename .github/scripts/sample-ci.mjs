import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { audit, compareAudits } from './audit-delta.mjs';

// Keep the wrapper first: the chapter apps install it via a local file link.
const projects = [
    ['wrapper', 'Common/msal-node-wrapper', 'jest'],
    ['sign-in', '1-Authentication/1-sign-in/App', 'jest'],
    ['delegated-graph', '2-Authorization/1-call-graph/App', 'jest'],
    ['deployment', '3-Deployment/App', 'jest'],
    ['app-roles', '4-AccessControl/1-app-roles/App', 'jest'],
    ['security-groups', '4-AccessControl/2-security-groups/App', 'jest'],
    ['bff-server', '5-AdvancedScenarios/1-call-graph-bff/App', 'node'],
    ['bff-client', '5-AdvancedScenarios/1-call-graph-bff/App/client', 'build-only']
];

const output = resolve('sample-results');
mkdirSync(output, { recursive: true });

for (const [scenario, cwd, kind] of projects) {
    const report = { scenario, node: process.version, commit: process.env.TEST_COMMIT || null };
    const windows = process.platform === 'win32';
    function npm(stage, args, capture = false) {
        report.stage = stage;
        const run = spawnSync(windows ? 'cmd.exe' : 'npm', windows ? ['/d', '/c', 'npm.cmd', ...args] : args, {
            cwd, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', maxBuffer: 32 * 1024 * 1024
        });
        report.exitCode = run.status;
        if (process.env.MAINTENANCE_DIAGNOSIS && capture && stage === 'tests' && run.status !== 0) {
            const log = `${run.stderr}\n${run.stdout}`;
            report.diagnosticCodes = [...new Set(log.match(/\b(?:ERR_[A-Z_]+|MODULE_NOT_FOUND|TS\d{4}|SyntaxError|TypeError|ReferenceError)\b/g) || [])];
            report.syntax = [...new Set(log.match(/Cannot use import statement outside a module|Unexpected token 'export'|Jest encountered an unexpected token/g) || [])];
            report.modules = [...new Set([...log.matchAll(/node_modules\/(@azure\/[\w-]+\/[\w./-]+\.(?:m?js|cjs))\b/g)]
                .map(m => m[1]))].slice(0, 12);
        }
        if (run.error) throw new Error('command could not complete');
        if (!capture && run.status !== 0) throw new Error('command failed');
        return run.stdout;
    }

    console.log(`::group::${scenario}`);
    try {
        // The linked wrapper's prepare script builds it during every install. Diagnose
        // source errors at the explicit build step, not as five failed npm installs.
        npm('install', process.env.MAINTENANCE_DIAGNOSIS ? ['ci', '--ignore-scripts'] : ['ci']);
        report.stage = 'audit';
        if (process.env.MAINTENANCE_AUDIT_BASE) {
            report.auditDelta = compareAudits(audit(resolve(process.env.MAINTENANCE_AUDIT_BASE, cwd)), audit(cwd));
            if (report.auditDelta.regressions.length) throw new Error('production audit regression');
        } else npm('audit', ['audit', '--omit=dev']);
        npm('build', scenario === 'wrapper' || kind === 'build-only'
            ? ['run', 'build'] : ['run', 'build', '--if-present']);
        if (kind === 'build-only') {
            npm('optional tests', ['test', '--if-present']);
        } else {
            let counts;
            if (kind === 'jest') {
                const temp = mkdtempSync(resolve(tmpdir(), 'sample-jest-'));
                const file = resolve(temp, 'report.json');
                let result;
                try {
                    npm('tests', ['--silent', 'test', '--', '--runInBand', '--json', '--outputFile',
                        windows ? `"${file}"` : file], true);
                    try { result = JSON.parse(readFileSync(file, 'utf8')); }
                    catch { throw new Error('missing or malformed Jest report'); }
                } finally {
                    rmSync(temp, { recursive: true, force: true });
                }
                const cases = (result?.testResults ?? []).flatMap(s => s.assertionResults ?? []);
                if (process.env.MAINTENANCE_DIAGNOSIS) {
                    report.failedSuites = (result?.testResults ?? []).filter(s => s.status === 'failed')
                        .map(s => s.name.slice(resolve(cwd).length + 1)).filter(p => /^[\w./-]+\.(js|ts)$/.test(p));
                    report.failedTests = cases.filter(c => c.status === 'failed' && /^[\w .,:'-]{1,160}$/.test(c.title))
                        .map(c => c.title).slice(0, 20);
                }
                counts = { passed: result.numPassedTests, failed: result.numFailedTests };
            } else {
                const raw = npm('tests', ['--silent', 'test', '--', '--test-reporter=tap'], true);
                counts = {
                    passed: Number(/^# pass (\d+)\r?$/m.exec(raw)?.[1] || 0),
                    failed: Number(/^# fail (\d+)\r?$/m.exec(raw)?.[1])
                };
            }
            report.tests = counts;
            if (report.exitCode !== 0 || counts.failed !== 0) throw new Error('test command failed');
            if (!Number.isInteger(counts.passed) || counts.passed < 1) throw new Error('no passing required tests');
        }
        report.status = 'PASS';
    } catch (error) {
        report.status = 'FAIL';
        // Never publish command output, stacks, assertion values, env, or HTTP traffic.
        const reasons = ['command could not complete', 'command failed', 'missing or malformed Jest report',
            'test command failed', 'no passing required tests', 'invalid npm audit evidence', 'production audit regression'];
        report.reason = reasons.includes(error.message) ? error.message : 'invalid result';
        process.exitCode = 1;
    }
    console.log(JSON.stringify(report));
    writeFileSync(resolve(output, `${scenario}.json`), JSON.stringify(report, null, 2) + '\n');
    console.log('::endgroup::');
}
