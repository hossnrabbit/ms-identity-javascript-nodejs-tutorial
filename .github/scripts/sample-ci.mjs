import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { compareAudits } from './audit-delta.mjs';

// Keep the wrapper first: the chapter apps install it via a local file link.
const projects = [
    ['wrapper', 'Common/msal-node-wrapper', 'jest'],
    ['sign-in', '1-Authentication/1-sign-in/App', 'jest-functional'],
    ['delegated-graph', '2-Authorization/1-call-graph/App', 'jest-functional'],
    ['deployment', '3-Deployment/App', 'jest'],
    ['app-roles', '4-AccessControl/1-app-roles/App', 'jest-functional'],
    ['security-groups', '4-AccessControl/2-security-groups/App', 'jest-functional'],
    ['bff-server', '5-AdvancedScenarios/1-call-graph-bff/App', 'node-functional'],
    ['bff-client', '5-AdvancedScenarios/1-call-graph-bff/App/client', 'build-only']
];

const output = resolve('sample-results');
mkdirSync(output, { recursive: true });

for (const [scenario, cwd, kind] of projects) {
    const report = { scenario, node: process.version, commit: process.env.TEST_COMMIT || null };
    const windows = process.platform === 'win32';
    function npm(stage, args, capture = false, directory = cwd) {
        report.stage = stage;
        const run = spawnSync(windows ? 'cmd.exe' : 'npm', windows ? ['/d', '/c', 'npm.cmd', ...args] : args, {
            cwd: directory, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', maxBuffer: 32 * 1024 * 1024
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
        if (stage === 'audit') report.auditExitCode = run.status;
        else if (!capture && run.status !== 0) throw new Error('command failed');
        return run.stdout;
    }

    console.log(`::group::${scenario}`);
    try {
        npm('install', ['ci']);
        if (process.env.MAINTENANCE_AUDIT_BASE) {
            const args = ['audit', '--omit=dev', '--package-lock-only', '--audit-level=info', '--json'];
            const audit = directory => {
                const stdout = npm('audit', args, true, directory);
                return { stdout, status: report.exitCode };
            };
            report.auditDelta = compareAudits(audit(resolve(process.env.MAINTENANCE_AUDIT_BASE, cwd)), audit(cwd));
        } else {
            npm('audit', ['audit', '--omit=dev']);
        }
        npm('build', scenario === 'wrapper' || kind === 'build-only'
            ? ['run', 'build'] : ['run', 'build', '--if-present']);
        if (kind === 'build-only') {
            npm('optional tests', ['test', '--if-present']);
        } else {
            let counts;
            if (kind.startsWith('jest')) {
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
                counts = {
                    passed: cases.filter(c => c.status === 'passed').length,
                    failed: cases.filter(c => c.status === 'failed').length,
                    functional: cases.filter(c => c.status === 'passed' && c.title.startsWith('[functional]')).length
                };
            } else {
                const raw = npm('tests', ['--silent', 'test', '--', '--test-reporter=tap'], true);
                counts = {
                    passed: Number(/^# pass (\d+)\r?$/m.exec(raw)?.[1] || 0),
                    failed: Number(/^# fail (\d+)\r?$/m.exec(raw)?.[1] || 0),
                    functional: (raw.match(/^ok \d+ - \[functional\][^\r\n#]*\r?$/gm) ?? []).length
                };
            }
            report.tests = counts;
            if (report.exitCode !== 0 || counts.failed) throw new Error('test command failed');
            if (!counts.passed || (kind.endsWith('-functional') && !counts.functional)) {
                throw new Error('no passing required tests');
            }
        }
        if (report.auditDelta ? report.auditDelta.regressions.length : report.auditExitCode !== 0) {
            report.stage = 'audit';
            report.exitCode = report.auditExitCode;
            throw new Error('command failed');
        }
        report.status = 'PASS';
    } catch (error) {
        report.status = 'FAIL';
        // Never publish command output, stacks, assertion values, env, or HTTP traffic.
        const reasons = ['command could not complete', 'command failed', 'missing or malformed Jest report',
            'test command failed', 'no passing required tests', 'invalid npm audit evidence'];
        report.reason = reasons.includes(error.message) ? error.message : 'invalid result';
        process.exitCode = 1;
    }
    console.log(JSON.stringify(report));
    writeFileSync(resolve(output, `${scenario}.json`), JSON.stringify(report, null, 2) + '\n');
    console.log('::endgroup::');
}
