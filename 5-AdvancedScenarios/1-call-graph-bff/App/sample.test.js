const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getProfile } = require('./controllers/authController');

test('the profile endpoint rejects requests without an authenticated session', async () => {
    const res = { status: code => ({ json: body => ({ code, body }) }) };
    assert.deepEqual(await getProfile({ session: {} }, res), {
        code: 401, body: { error: 'unauthorized' }
    });
});
