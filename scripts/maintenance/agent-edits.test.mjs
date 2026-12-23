import assert from 'node:assert/strict';
import test from 'node:test';
import { editable, projectEdits } from './agent-edits.mjs';

test('independently replays novel AI edits only on the planned base and files', () => {
    const path = 'Common/msal-node-wrapper/src/provider/Example.ts';
    const source = { [path]: 'return client.oldMethod(request);\n' };
    const edit = { path, before: 'client.oldMethod(request)', after: 'client.newMethod({ request })' };
    const record = { baseSha: 'base', plan: [{ path, reason: 'Changed call signature' }], edits: [edit] };
    assert.equal(projectEdits(record, 'base', source).get(path), 'return client.newMethod({ request });\n');
    assert.throws(() => projectEdits(record, 'new-base', source));
    assert.throws(() => projectEdits(record, 'base', { [path]: source[path].repeat(2) }));
    assert.throws(() => projectEdits({ ...record, plan: [] }, 'base', source));
    assert.throws(() => projectEdits({ ...record, edits: [] }, 'base', source));
    for (const forbidden of ['.github/workflows/build.yml', 'Common/msal-node-wrapper/test/check.spec.ts',
        'Common/msal-node-wrapper/src/../../script.ts', '1-Authentication/1-sign-in/App/authConfig.js']) {
        assert.equal(editable(forbidden), false);
    }
});
