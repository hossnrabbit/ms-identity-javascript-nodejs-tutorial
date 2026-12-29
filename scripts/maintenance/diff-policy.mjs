import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { audit, compareAudits } from '../../.github/scripts/audit-delta.mjs';
import { applyAgentEdits, git } from './agent-edits.mjs';
import { acquire, check, COMMON, compare, names, NODE } from './evidence.mjs';

export const WRAPPER = 'Common/msal-node-wrapper/package.json';
export const BFF = '5-AdvancedScenarios/1-call-graph-bff/App/package.json';
export const lockPath = manifest => manifest.replace(/package\.json$/, 'package-lock.json');
const node = `node_modules/${NODE}`, common = `node_modules/${COMMON}`, nested = `${node}/${common}`;

function runtime(range) {
    const match = /^>=(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range);
    check(match, `Unsupported Node engine: ${range}`);
    return `${match[1]}.${match[2] || 0}.${match[3] || 0}`;
}

export function inventory() {
    check(!git('status', '--porcelain').trim(), 'Expected a clean checkout');
    const paths = git('ls-files', '-z', '--', 'Common/*/package*.json', '[1-9]*-*/package*.json').split('\0');
    return Object.fromEntries(paths.filter(f => /\/package(-lock)?\.json$/.test(f))
        .map(f => [f, JSON.parse(git('show', `HEAD:${f}`))]));
}

// Check the agent's proposed npm targets before running npm or accepting a saved plan.
export function verifyPlan(docs, { updates, linked, reason }, { latest, releases }) {
    check(Array.isArray(updates) && Array.isArray(linked) && typeof reason === 'string' && reason.trim(), 'Incomplete dependency plan');
    const files = new Set(), consumers = [];
    let count = 0;
    for (const [file, { dependencies: deps = {} }] of Object.entries(docs)) {
        if (!file.endsWith('/package.json')) continue;
        const packages = docs[lockPath(file)].packages;
        for (const name of names.filter(n => Object.hasOwn(deps, n))) {
            check([WRAPPER, BFF].includes(file) && packages[''].dependencies[name] === deps[name], `Unexpected dependency in ${file}`);
            const current = packages[`node_modules/${name}`].version, target = latest[name];
            check(compare(target, current) >= 0, `Refusing downgrade of ${name} in ${file}`);
            if (current === target) continue;
            const change = updates.find(u => u.manifest === file && u.name === name);
            const prefix = /^([~^]?)\d+\.\d+\.\d+$/.exec(deps[name])?.[1];
            check(prefix !== undefined && change?.toRange === prefix + target, `Expected ${name} ${prefix}${target} in ${file}`);
            files.add(file);
            files.add(lockPath(file));
            count++;
        }
        const spec = deps['msal-node-wrapper'];
        if (!spec || spec.endsWith('.tgz')) continue;
        const target = spec.slice(5);
        check(spec.startsWith('file:') && posix.join(posix.dirname(file), target, 'package.json') === WRAPPER &&
            packages['node_modules/msal-node-wrapper']?.link && packages['node_modules/msal-node-wrapper'].resolved === target &&
            isDeepStrictEqual(packages[target]?.dependencies, docs[WRAPPER].dependencies), `Linked wrapper metadata differs: ${file}`);
        consumers.push(file);
    }
    check(count === updates.length && isDeepStrictEqual([...linked].sort(), files.has(WRAPPER) ? consumers.sort() : []),
        'Unexpected updates or missing linked consumers');
    for (const file of linked) files.add(lockPath(file));
    for (const file of [...files].filter(f => f.endsWith('/package.json')).concat(linked)) {
        for (const { record } of Object.values(releases)) {
            check(compare(runtime(record.engines.node), runtime(docs[file].engines.node)) <= 0, `Runtime drop in ${file}`);
        }
    }
    return [...files];
}

// Only allow the verified MSAL records to differ from the original lock, even if npm
// resolves additional packages. Replay never runs npm in the publisher.
export function documentsFor(docs, plan) {
    const files = verifyPlan(docs, plan, plan.evidence);
    const result = Object.fromEntries(files.map(f => [f, structuredClone(docs[f])]));
    const { latest, releases } = plan.evidence;
    const record = (name, v) => releases[`${name}@${v}`].record;
    const sdk = record(NODE, latest[NODE]), required = sdk.dependencies[COMMON];
    for (const { manifest, name, toRange } of plan.updates) result[manifest].dependencies[name] = toRange;
    for (const file of files.filter(f => f.endsWith('/package.json')).concat(plan.linked)) {
        const linked = plan.linked.includes(file);
        const owner = linked ? WRAPPER : file;
        const lock = result[lockPath(file)];
        const target = linked ? docs[file].dependencies['msal-node-wrapper'].slice(5) : '';
        lock.packages[target].dependencies = result[owner].dependencies;
        const prefix = linked ? `${target}/` : '';
        // npm refreshes the link but leaves older snapshots of the wrapper's dependencies stale.
        if (linked && !lock.packages[prefix + node] && !lock.packages[prefix + common]) continue;
        const direct = owner === WRAPPER ? latest[COMMON] : required;
        const allowed = { [node]: sdk, [common]: record(COMMON, direct),
            [nested]: direct === required ? undefined : record(COMMON, required) };
        for (const [key, expected] of Object.entries(allowed)) {
            const actual = plan.records[owner][key];
            check(isDeepStrictEqual(actual, expected), `Unverified npm record: ${owner} ${key}`);
            if (actual) lock.packages[prefix + key] = actual;
            else delete lock.packages[prefix + key];
        }
    }
    return result;
}

export function resolveAndAudit(docs, plan) {
    const root = mkdtempSync(join(tmpdir(), 'msal-update-'));
    try {
        const put = (file, doc) => {
            mkdirSync(dirname(join(root, file)), { recursive: true });
            writeFileSync(join(root, file), JSON.stringify(doc));
        };
        for (const [file, doc] of Object.entries(docs)) put(file, doc);
        const locks = {};
        plan.records = {};
        for (const file of new Set(plan.updates.map(u => u.manifest))) {
            const updates = plan.updates.filter(u => u.manifest === file);
            const specs = updates.map(u => `${u.name}@${u.toRange.replace(/^[~^]/, '')}`);
            const prefix = updates[0].toRange.match(/^[~^]?/)[0];
            execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund',
                '--strict-peer-deps', '--registry=https://registry.npmjs.org', prefix ? `--save-prefix=${prefix}` : '--save-exact', ...specs],
            { cwd: dirname(join(root, file)), stdio: 'inherit' });
            const lock = JSON.parse(readFileSync(join(root, lockPath(file)), 'utf8'));
            locks[lockPath(file)] = lock;
            plan.records[file] = Object.fromEntries([node, common, nested].filter(k => lock.packages[k]).map(k => [k, lock.packages[k]]));
        }

        const next = documentsFor(docs, plan);
        for (const [file, lock] of Object.entries(locks)) {
            if (isDeepStrictEqual(lock, next[file])) continue;
            const keys = new Set([...Object.keys(lock.packages), ...Object.keys(next[file].packages)]);
            const changed = [...keys].filter(key => !isDeepStrictEqual(lock.packages[key], next[file].packages[key]));
            throw new Error(`Unrelated npm changes in ${file}: ${JSON.stringify(changed.slice(0, 10))}`);
        }
        for (const [file, doc] of Object.entries(next)) put(file, doc);
        return Object.keys(next).filter(f => f.endsWith('/package-lock.json')).flatMap(file => {
            const dir = dirname(file);
            return compareAudits(audit(dir), audit(join(root, dir))).regressions.map(finding => ({ file, finding }));
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [file, edits] = process.argv.slice(2);
    const plan = JSON.parse(readFileSync(file, 'utf8'));
    check(plan.baseSha === git('rev-parse', 'HEAD').trim() && plan.status === 'update' &&
        plan.repository === process.env.GITHUB_REPOSITORY, 'Wrong maintenance base');
    check(isDeepStrictEqual(await acquire(undefined, plan.fallback), plan.evidence), 'Release evidence changed');
    for (const [path, doc] of Object.entries(documentsFor(inventory(), plan))) {
        const text = git('show', `HEAD:${path}`);
        const indent = /\n([ \t]+)"/.exec(text)?.[1];
        check(indent && text.trimEnd() === JSON.stringify(JSON.parse(text), null, indent), `Unsupported formatting: ${path}`);
        check(realpathSync(path) === resolve(realpathSync('.'), path), `Unsafe path: ${path}`);
        writeFileSync(path, JSON.stringify(doc, null, indent) + text.slice(text.trimEnd().length));
    }
    if (edits) applyAgentEdits(JSON.parse(readFileSync(edits, 'utf8')));
}
