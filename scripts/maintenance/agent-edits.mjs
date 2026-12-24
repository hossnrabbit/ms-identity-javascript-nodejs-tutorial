import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { check } from './policy.mjs';

export const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
export function editable(file) {
    return typeof file === 'string' && !file.split('/').some(s => !/^[\w-]+(?:\.(?:ts|js))?$/.test(s)) &&
        /^(?:Common\/msal-node-wrapper\/src\/.+\.ts|(?:1-Authentication|2-Authorization|4-AccessControl|5-AdvancedScenarios)\/[\w-]+\/App\/(?:app\.js|(?:auth|controllers|routes|utils)\/.+\.js))$/.test(file);
}
export function projectEdits(record, baseSha, source) {
    check(record.baseSha === baseSha && Array.isArray(record.plan) && record.plan.length <= 10 &&
        Array.isArray(record.edits) && record.edits.length <= 40, 'Invalid agent response or base');
    const planned = new Set();
    for (const item of record.plan) {
        check(editable(item.path) && Object.hasOwn(source, item.path) && !planned.has(item.path) &&
            typeof item.reason === 'string' && item.reason.trim() && item.reason.length <= 2000, 'Invalid planner path or rationale');
        planned.add(item.path);
    }
    const files = new Map();
    for (const { path, before, after } of record.edits) {
        check(planned.has(path) && typeof before === 'string' && before.trim() && typeof after === 'string' &&
            before !== after && before.length + after.length <= 24000 && !after.includes('\0'), 'Invalid implementer edit');
        const current = files.get(path) ?? source[path];
        check(current.split(before).length === 2, `Edit must match one exact source span: ${path}`);
        files.set(path, current.replace(before, () => after));
    }
    check(files.size === planned.size && [...files].every(([p, text]) => text !== source[p]), 'Missing planned change');
    return files;
}
export function sources() {
    const files = git('ls-tree', '-r', '-z', 'HEAD').split('\0').filter(Boolean);
    return Object.fromEntries(files.map(f => f.split('\t')).filter(([mode, f]) =>
        mode.startsWith('100644 blob ') && editable(f)).map(([, f]) => [f, git('show', `HEAD:${f}`)]));
}
export function applyAgentEdits(record) {
    const base = sources();
    const files = projectEdits(record, git('rev-parse', 'HEAD').trim(), base);
    for (const [path, text] of files) {
        check(lstatSync(path).isFile() && realpathSync(path) === resolve(realpathSync('.'), path) &&
            readFileSync(path, 'utf8').replace(/\r\n/g, '\n') === base[path], `Source no longer matches base: ${path}`);
        writeFileSync(path, text);
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    applyAgentEdits(JSON.parse(readFileSync(process.argv[2], 'utf8')));
}
