import assert from 'node:assert/strict';
import test from 'node:test';
import { acquire, NODE, COMMON, overlap } from './evidence.mjs';
import { WRAPPER, BFF, lockPath, verifyPlan, documentsFor } from './diff-policy.mjs';
import { editable, projectEdits } from './agent-edits.mjs';

const consumer = '1-Authentication/1-sign-in/App/package.json', target = '../../../Common/msal-node-wrapper';
const proposal = {
    reason: 'Upgrade direct dependencies', linked: [consumer],
    updates: [{ manifest: WRAPPER, name: NODE, toRange: '2.0.0' }, { manifest: WRAPPER, name: COMMON, toRange: '2.0.0' },
        { manifest: BFF, name: NODE, toRange: '^2.0.0' }],
};
function fixture() {
    const docs = {};
    for (const [file, dependencies] of [[WRAPPER, { [NODE]: '1.0.0', [COMMON]: '1.0.0' }], [BFF, { [NODE]: '^1.0.0' }],
        [consumer, { 'msal-node-wrapper': 'file:' + target }]]) {
        docs[file] = { dependencies, engines: { node: '>=20' } };
        const packages = { '': { dependencies } };
        docs[lockPath(file)] = { lockfileVersion: 3, packages };
        const prefix = file === consumer ? target + '/' : '';
        for (const name of [NODE, COMMON]) packages[prefix + 'node_modules/' + name] = { version: '1.0.0' };
        if (file === consumer) {
            packages['node_modules/msal-node-wrapper'] = { link: true, resolved: target };
            packages[target] = structuredClone(docs[WRAPPER]);
        }
    }
    return docs;
}

const upstream = 'https://github.com/AzureAD/microsoft-authentication-library-for-js';
const tag = 'a'.repeat(40), child = 'b'.repeat(40);
const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64');
function feed({ latest = '2.0.0', missing, stamp, mutate } = {}) {
    return async url => {
        const { hostname, pathname, searchParams } = new URL(url);
        const slug = pathname.includes('msal-common') ? 'msal-common' : 'msal-node', name = '@azure/' + slug;
        const last = pathname.split('/').pop();
        const engines = { node: '>=20' };
        const dependencies = name === NODE ? { [COMMON]: latest } : {};
        let result;
        if (hostname === 'registry.npmjs.org' && !pathname.slice(1).includes('/')) {
            result = { name, 'dist-tags': { latest }, versions: { [latest]: {}, '1.9.0': {}, '1.10.0': {}, '1.99.0-beta.1': {} } };
        } else if (hostname === 'registry.npmjs.org') {
            const version = last === 'latest' ? latest : last;
            result = { name, version, engines, repository: { url: upstream }, dependencies: name === NODE ? { [COMMON]: version } : {},
                dist: { tarball: `https://registry.npmjs.org/${name}/-/${slug}-${version}.tgz`,
                    integrity: 'sha512-' + Buffer.alloc(64, 42).toString('base64'), shasum: 'c'.repeat(40) } };
        } else if (pathname.includes('/releases/tags/')) {
            if (missing && last.endsWith(latest)) throw Object.assign(Error('release unavailable'), { status: missing });
            result = { tag_name: last, draft: false, prerelease: false, published_at: '2025-01-01T00:00:00Z',
                target_commitish: 'dev', html_url: `${upstream}/releases/tag/${last}` };
        } else if (pathname.endsWith('/commits')) {
            result = [{ sha: child, parents: [{ sha: tag }], commit: { message: 'Post-release PR (#42)' } }];
        } else if (pathname.includes('/commits/')) {
            result = { sha: last.endsWith(latest) ? tag : 'd'.repeat(40) };
        } else if (pathname.includes('/contents/')) {
            const ref = searchParams.get('ref');
            const version = ref === 'd'.repeat(40) ? '1.10.0' : stamp && ref === tag ? '1.0.0' : latest;
            result = { type: 'file', path: `lib/${slug}/package.json`, encoding: 'base64',
                content: encode({ name, version, engines, dependencies }) };
        } else if (pathname.includes('/compare/')) {
            result = { status: 'ahead', ahead_by: 1, files: ['msal-node', 'msal-common'].flatMap(pkg => [
                { filename: `lib/${pkg}/package.json`, status: 'modified' },
                { filename: `lib/${pkg}/src/packageMetadata.ts`, status: 'modified', additions: 1, deletions: 1,
                    patch: '-export const version = "1.0.0";\n+export const version = "2.0.0";' },
            ]) };
        } else throw Error(`Unexpected request: ${url}`);
        mutate?.(result);
        return result;
    };
}

test('a no-op is based on locked versions, not the semver range', async () => {
    const evidence = await acquire(feed({ latest: '1.0.0' }));
    assert.deepEqual(verifyPlan(fixture(), { updates: [], linked: [], reason: 'current' }, evidence), []);
    assert.throws(() => verifyPlan(fixture(), proposal, evidence));
});
test('only a missing latest release retries with the previous stable version', async () => {
    const result = await acquire(feed({ missing: 404 }));
    assert.equal(result.latest[NODE], '1.10.0');
    await assert.rejects(acquire(feed({ missing: 403 })), /unavailable/);
});
test('audit fallback verifies the preceding release and never downgrades', async () => {
    const evidence = await acquire(feed(), [NODE, COMMON]);
    assert.equal(evidence.releases[`${NODE}@1.10.0`].auditFallbackFrom, '2.0.0');
    const docs = fixture();
    docs[lockPath(WRAPPER)].packages[`node_modules/${NODE}`].version = '2.0.0';
    assert.throws(() => verifyPlan(docs, proposal, evidence), /downgrade/);
    await assert.rejects(acquire(feed({ mutate: r => { if (r.tag_name?.endsWith('1.10.0')) r.draft = true; } }), [NODE]));
});
test('only a direct version stamp without source changes can explain an older tag manifest', async () => {
    const evidence = await acquire(feed({ stamp: true }));
    assert.equal(evidence.releases[`${COMMON}@2.0.0`].sourceRef, 'post-release-stamp');
    for (const mutate of [
        r => { if (Array.isArray(r)) r[0].parents[0].sha = child; },
        r => r.files?.push({ filename: 'lib/msal-node/src/client.ts', status: 'modified' }),
    ]) await assert.rejects(acquire(feed({ stamp: true, mutate })));
});
test('unavailable, prerelease, mismatched source or invalid package evidence blocks', async () => {
    for (const mutate of [
        () => { throw Error('unavailable'); },
        r => { if (r.tag_name) r.prerelease = true; },
        r => { if (r.repository) r.repository.url = 'https://example.com'; },
        r => { if (r.dist) r.dist.integrity = 'sha512-wrong'; },
        r => { if (r.dist) r.gitHead = 'main'; },
        r => { if (r.content) r.content = encode({ name: COMMON, version: '1.0.0' }); },
    ]) await assert.rejects(acquire(feed({ mutate })));
});
test('overlap follows pagination and previous filenames; unavailable results block', async () => {
    const read = async url => {
        if (url.includes('state=open')) return [{ number: 7, title: 'Other', head: { ref: 'branch' } }];
        if (url.endsWith('&page=1')) return Array.from({ length: 100 }, () => ({ filename: 'other' }));
        return [{ filename: 'renamed', previous_filename: lockPath(consumer), status: 'renamed' }];
    };
    assert.equal(await overlap('example/samples', [lockPath(consumer)], read), 7);
    await assert.rejects(overlap('example/samples', [], async () => { throw Error('rate limit'); }), /rate limit/);
});
test('rejects partial plans, unrelated packages, altered ranges and runtime drops', async () => {
    const evidence = await acquire(feed());
    for (const updates of [[], proposal.updates.slice(1), [...proposal.updates, { name: 'other' }],
        proposal.updates.map(u => ({ ...u, toRange: '2.0.0' }))]) {
        assert.throws(() => verifyPlan(fixture(), { ...proposal, updates }, evidence));
    }
    assert.throws(() => verifyPlan(fixture(), { ...proposal, linked: [] }, evidence));
    const docs = fixture();
    docs[consumer].engines.node = '>=18';
    assert.throws(() => verifyPlan(docs, proposal, evidence), /Runtime drop/);
});
test('replay synchronizes linked locks and refuses substituted npm records', async () => {
    const evidence = await acquire(feed()), docs = fixture();
    const records = Object.fromEntries([WRAPPER, BFF].map(file => [file, Object.fromEntries([NODE, COMMON].map(name =>
        [`node_modules/${name}`, structuredClone(evidence.releases[`${name}@2.0.0`].record)]))]));
    const next = documentsFor(docs, { ...proposal, records, evidence });
    assert.equal(next[BFF].dependencies[NODE], '^2.0.0');
    const linked = next[lockPath(consumer)].packages;
    assert.equal(linked[target].dependencies[NODE], '2.0.0');
    assert.equal(linked[`${target}/node_modules/${NODE}`].version, '2.0.0');
    records[BFF][`node_modules/${NODE}`].resolved = 'https://example.com/alternate.tgz';
    assert.throws(() => documentsFor(docs, { ...proposal, records, evidence }), /Unverified npm record/);
});
test('source edits require the planned base and unique matches in allowed files', () => {
    const path = 'Common/msal-node-wrapper/src/provider/Example.ts';
    const edit = { path, before: 'client.oldMethod(request)', after: 'client.newMethod({ request })' };
    const source = { [path]: edit.before };
    const record = { baseSha: 'base', plan: [{ path, reason: 'Changed call signature' }], edits: [edit] };
    assert.equal(projectEdits(record, 'base', source).get(path), edit.after);
    assert.throws(() => projectEdits(record, 'new-base', source));
    assert.throws(() => projectEdits(record, 'base', { [path]: edit.before.repeat(2) }));
    assert.throws(() => projectEdits({ ...record, plan: [] }, 'base', source));
    assert.throws(() => projectEdits({ ...record, edits: [] }, 'base', source));
    for (const forbidden of ['.github/workflows/build.yml', 'Common/msal-node-wrapper/test/check.spec.ts',
        'Common/msal-node-wrapper/src/../../script.ts', '1-Authentication/1-sign-in/App/authConfig.js']) {
        assert.equal(editable(forbidden), false);
    }
});
