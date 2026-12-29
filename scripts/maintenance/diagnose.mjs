import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { check } from './evidence.mjs';

// This job runs without AI or publisher credentials. Never relay npm output, env or raw test stacks.
const dest = process.argv[2];
mkdirSync(dest, { recursive: true });
const suite = spawnSync(process.execPath, ['.github/scripts/sample-ci.mjs'], { stdio: 'inherit' });
const reports = readdirSync('sample-results').filter(f => f.endsWith('.json')).map(f =>
    JSON.parse(readFileSync(join('sample-results', f), 'utf8')));
check(!suite.error && suite.status !== null && reports.length === 8, 'Incomplete diagnostic suite');
const failures = reports.filter(r => r.status !== 'PASS').map(({ scenario, stage, reason, failedSuites, failedTests, diagnosticCodes, syntax, modules }) =>
    ({ scenario, stage, reason, failedSuites, failedTests, diagnosticCodes, syntax, modules }));
check((suite.status === 0) === !failures.length && failures.every(f => ['build', 'tests'].includes(f.stage)),
    'Infrastructure, install or audit failure; not a source repair');
const wrapper = 'Common/msal-node-wrapper';
const compilation = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '--pretty', 'false'],
    { cwd: wrapper, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
check(!compilation.error && compilation.status !== null, 'Could not obtain compiler diagnostics');
const errors = compilation.stdout.split(/\r?\n/).filter(l => /^(?:src|test)\/[\w/.-]+\(\d+,\d+\): error TS\d+:/.test(l))
    .slice(0, 100).map(l => l.slice(0, 600));
writeFileSync(join(dest, 'diagnostics.json'), JSON.stringify({ failures, compiler: errors }, null, 2));
const types = [];
const runtime = [];
function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name), label = `${prefix}/${entry.name}`;
        if (entry.isDirectory() && entry.name !== 'node_modules') walk(path, label);
        else if (entry.isFile() && entry.name.endsWith('.d.ts')) types.push(`\n// ${label}\n${readFileSync(path, 'utf8')}`);
        else if (entry.isFile() && /\.m?js$/.test(entry.name) && !entry.name.includes('.min.') && !label.includes('/lib/')) {
            const text = readFileSync(path, 'utf8');
            if (text.length <= 150000) runtime.push(`\n// ${label}\n${text}`);
        } else if (entry.isFile() && entry.name === 'package.json') {
            const { name, type, main, module, exports } = JSON.parse(readFileSync(path, 'utf8'));
            runtime.push(JSON.stringify({ name, type, main, module, exports }));
        }
    }
}
for (const name of ['msal-node', 'msal-common']) {
    const root = resolve(wrapper, 'node_modules', '@azure', name);
    check(existsSync(root), 'Missing installed SDK');
    walk(root, `@azure/${name}`);
}
check(types.length && types.join('').length < 8_000_000, 'Missing or oversized public SDK declarations');
writeFileSync(join(dest, 'sdk-types.txt'), types.join(''));
check(runtime.length && runtime.join('').length < 12_000_000, 'Missing or oversized public SDK implementation evidence');
writeFileSync(join(dest, 'sdk-runtime.txt'), runtime.join(''));
