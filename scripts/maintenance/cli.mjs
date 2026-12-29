import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { applyAgentEdits, git } from './agent-edits.mjs';
import { regresses } from './audit-selection.mjs';
import { auditDocument } from './diff-policy.mjs';
import { plan } from './evidence.mjs';
import { check, lockPath, project } from './policy.mjs';

const [command, file, edits] = process.argv.slice(2);
check(['plan', 'apply'].includes(command) && file, 'Usage: node cli.mjs plan|apply <plan.json> [agent-edits.json]');
check(!git('status', '--porcelain').trim(), 'Run from a clean checkout with artifacts outside the repository');
const sha = git('rev-parse', 'HEAD').trim();
const tracked = git('ls-tree', '-r', '-z', sha).split('\0').filter(line => line.startsWith('100644 blob '))
    .map(line => line.split('\t')[1]);
const manifests = tracked.filter(f => /^(?:[1-9]\d*-|Common\/).*\/package\.json$/.test(f));
const documents = {}, texts = {};
for (const path of manifests.flatMap(f => [f, lockPath(f)])) {
    check(tracked.includes(path) && /^[\w./-]+$/.test(path), `Expected a regular tracked file: ${path}`);
    texts[path] = git('show', `HEAD:${path}`);
    documents[path] = JSON.parse(texts[path]);
}

// Never apply a patch supplied by another job. Rebuild from this checkout and verified release evidence.
const repo = process.env.GITHUB_REPOSITORY;
if (command === 'plan') {
    const candidate = await plan(documents, sha, repo, { audit: regresses });
    console.log(`${candidate.status}: ${candidate.reason}`);
    writeFileSync(file, JSON.stringify(candidate, null, 2), { flag: 'wx' });
    check(candidate.status !== 'blocked', candidate.reason);
} else {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const candidate = await plan(documents, sha, repo, { replay: saved.evidence });
    check(candidate.status === 'update' && isDeepStrictEqual(candidate, saved),
        'Candidate no longer matches the independently verified plan');
    const { latest, releases } = candidate.evidence;
    const { next, files } = project(documents, latest, releases);
    for (const path of files) {
        auditDocument(path, next[path], documents, candidate);
        const indent = /\n([ \t]+)"/.exec(texts[path])?.[1];
        check(indent && texts[path].trimEnd() === JSON.stringify(documents[path], null, indent),
            `Cannot preserve baseline formatting: ${path}`);
        check(realpathSync(path) === resolve(realpathSync('.'), path), `Unsafe path: ${path}`);
        writeFileSync(path, JSON.stringify(next[path], null, indent) + texts[path].slice(texts[path].trimEnd().length));
    }
    if (edits) applyAgentEdits(JSON.parse(readFileSync(edits, 'utf8')));
}
