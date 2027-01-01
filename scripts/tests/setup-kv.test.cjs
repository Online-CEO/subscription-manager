const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveExistingProductionNamespace } = require('../setup-kv.cjs');

const accountId = 'a'.repeat(32);
const activeId = 'b'.repeat(32);
const otherId = 'c'.repeat(32);
const workerName = 'subscription-manager-fixture';
const token = 'fixture-token-not-real';
const binding = { name: 'SUBSCRIPTIONS_KV', type: 'kv_namespace', namespace_id: activeId };
const settings = { bindings: [{ name: 'ENVIRONMENT', type: 'plain_text', text: 'production' }, binding] };
const namespace = { id: activeId, title: 'legacy-unexpected-name' };
const versionId = '11111111-1111-1111-1111-111111111111';
const deployments = { deployments: [{ versions: [{ version_id: versionId, percentage: 100 }] }] };
const activeVersion = { resources: { bindings: settings.bindings } };
const ok = result => ({ ok: true, json: async () => ({ success: true, result }) });
const withMock = (...answers) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, redirect: init.redirect });
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.ok(answers.length, 'unexpected request');
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, resolve: overrides => resolveExistingProductionNamespace({ accountId, token, workerName, fetchImpl, ...overrides }) };
};

test('uses exact existing binding regardless of namespace title', async () => {
  const mocked = withMock(ok(settings), ok(deployments), ok(activeVersion), ok(namespace));
  assert.equal(await mocked.resolve(), activeId);
  assert.equal(mocked.calls.length, 4);
  assert.match(mocked.calls[0].url, /\/workers\/scripts\/subscription-manager-fixture\/settings$/);
  assert.ok(mocked.calls[3].url.endsWith('/storage/kv/namespaces/' + activeId));
});
test('missing account or token fails before network', async () => {
  const mocked = withMock();
  await assert.rejects(mocked.resolve({ accountId: '' }), /requires/);
  await assert.rejects(mocked.resolve({ token: '' }), /requires/);
  assert.equal(mocked.calls.length, 0);
});
test('absent binding refuses instead of finding or creating a replacement', async () => {
  const mocked = withMock(ok({ bindings: [] }));
  await assert.rejects(mocked.resolve(), /Missing or ambiguous/);
  assert.equal(mocked.calls.length, 1);
});
test('duplicate binding refuses', async () => {
  const mocked = withMock(ok({ bindings: [binding, { ...binding, namespace_id: otherId }] }));
  await assert.rejects(mocked.resolve(), /Missing or ambiguous/);
  assert.equal(mocked.calls.length, 1);
});
test('wrong binding type or malformed namespace ID refuses', async () => {
  for (const bad of [{ ...binding, type: 'plain_text' }, { ...binding, namespace_id: 'invalid' }]) {
    const mocked = withMock(ok({ bindings: [bad] }));
    await assert.rejects(mocked.resolve(), /Missing or ambiguous/);
    assert.equal(mocked.calls.length, 1);
  }
});
test('missing namespace permission and missing namespace both refuse', async () => {
  for (const status of [403, 404]) {
    const mocked = withMock(ok(settings), ok(deployments), ok(activeVersion), { ok: false, status });
    await assert.rejects(mocked.resolve(), new RegExp('HTTP ' + status));
    assert.equal(mocked.calls.length, 4);
  }
});
test('namespace identity mismatch refuses', async () => {
  const mocked = withMock(ok(settings), ok(deployments), ok(activeVersion), ok({ ...namespace, id: otherId }));
  await assert.rejects(mocked.resolve(), /identity mismatch/);
  assert.equal(mocked.calls.length, 4);
});
test('settings and live version binding mismatch refuses before namespace request', async () => {
  const mocked = withMock(ok(settings), ok(deployments), ok({ resources: { bindings: [{ ...binding, namespace_id: otherId }] } }));
  await assert.rejects(mocked.resolve(), /binding differ/);
  assert.equal(mocked.calls.length, 3);
});
test('gradual deployment refuses', async () => {
  const mocked = withMock(ok(settings), ok({ deployments: [{ versions: [{ version_id: versionId, percentage: 50 }, {version_id: versionId, percentage: 50}] }] }));
  await assert.rejects(mocked.resolve(), /100% production version/);
  assert.equal(mocked.calls.length, 2);
});
test('additional unrepresented resource binding refuses', async () => {
  const mocked = withMock(ok({ bindings: [binding, {name: 'OTHER_KV', type: 'kv_namespace', namespace_id: otherId}] }));
  await assert.rejects(mocked.resolve(), /additional resource binding/);
  assert.equal(mocked.calls.length, 1);
});
test('keeps exact live cron schedule and refuses schedule changes', async () => {
  const same = withMock(ok(settings),ok(deployments),ok(activeVersion),ok(namespace),ok({schedules:[{cron:'0 8 * * *'}]}));
  assert.equal(await same.resolve({expectedCrons:['0 8 * * *']}),activeId);
  assert.equal(same.calls.length,5);
  const different = withMock(ok(settings),ok(deployments),ok(activeVersion),ok(namespace),ok({schedules:[{cron:'0 8 * * *'}]}));
  await assert.rejects(different.resolve({expectedCrons:['0 * * * *']}), /cron schedule differs/);
  assert.equal(different.calls.length,5);
});
test('network error does not leak token or raw API error', async () => {
  const mocked = withMock(new Error('raw api error ' + token));
  await assert.rejects(mocked.resolve(), error => /request failed/.test(error.message) && !error.message.includes(token));
  assert.equal(mocked.calls.length, 1);
});
test('invalid API envelope refuses', async () => {
  const mocked = withMock({ ok: true, json: async () => ({ success: false }) });
  await assert.rejects(mocked.resolve(), /metadata unavailable/);
});
test('CLI fails without credentials and leaves temporary fixture config unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subs-deploy-fixture-'));
  const config = path.join(dir, 'wrangler.toml');
  const original = 'name = "fixture"\n[triggers]\ncrons = ["0 * * * *"]\n';
  fs.writeFileSync(config, original);
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: '', CLOUDFLARE_API_TOKEN: '' };
  const run = spawnSync(process.execPath, [path.resolve(__dirname, '../setup-kv.cjs'), '--existing-only'], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /requires CLOUDFLARE_ACCOUNT_ID/);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  fs.unlinkSync(config);
  fs.rmdirSync(dir);
});
test('existing-only TOML insertion preserves other sections and omits preview binding', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subs-deploy-fixture-'));
  const config = path.join(dir, 'wrangler.toml');
  const original = 'name = "fixture"\nmain = "src/index.js"\n[assets]\ndirectory = "./public"\n[triggers]\ncrons = ["0 * * * *"]\n[vars]\nENVIRONMENT = "production"\n';
  fs.writeFileSync(config, original);
  const modulePath = path.resolve(__dirname, '../setup-kv.cjs');
  const run = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).updateWranglerToml(process.argv[2], null)', modulePath, activeId], { cwd: dir, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const result = fs.readFileSync(config, 'utf8');
  assert.ok(result.includes('id = "' + activeId + '"'));
  assert.ok(result.includes('[assets]\ndirectory = "./public"'));
  assert.ok(result.includes('[triggers]\ncrons = ["0 * * * *"]'));
  assert.ok(result.includes('[vars]\nENVIRONMENT = "production"'));
  assert.doesNotMatch(result, /preview_id/);
  assert.equal((result.match(/\[\[kv_namespaces\]\]/g) || []).length, 1);
  fs.unlinkSync(config);
  fs.rmdirSync(dir);
});
