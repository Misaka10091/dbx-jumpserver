import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
const script = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await turn();
  }
  throw new Error('UI condition did not settle');
}
const profileStore = (store, connectionId = 'service-1') => store.get(`profiles:v2:${connectionId}`);
async function settled(dom) {
  for (let i = 0; i < 100; i++) {
    await turn();
    if (dom.window.document.getElementById('form').getAttribute('aria-busy') === 'false') return;
  }
  throw new Error('UI did not finish loading');
}
const remembered = { orgId: 'org-1', kind: 'application', resourceId: 'db-1', accountId: 'account-1', targetId: 'target-1', targetType: 'mysql', database: 'orders', updateEndpoint: false };
async function mount({ store = new Map(), connectionId = 'service-1', resourceMissing = false, accountMissing = false,
  manualAccount = false,
  fail, holdFill, holdEdit, holdEditFields, connectionEditApi = true, editKeys = ['name', 'host', 'port', 'database', 'username', 'password'],
  profileExtra = {},
  organizations = [{ id: 'org-1', name: '研发组织' }, { id: 'org-2', name: '其他组织' }] } = {}) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  const calls = [];
  const bridge = {
    ready: Promise.resolve(), context: { connectionId },
    capabilities: { storage: true, connectionsApi: true, clipboardWrite: true, connectionEditApi },
    storage: { get: async (key) => store.get(key) ?? null, set: async (key, value) => { store.set(key, structuredClone(value)); } },
    getConnections: async () => [{ id: 'target-1', name: 'Saved MySQL', dbType: 'mysql' }, { id: 'pg', name: 'Postgres', dbType: 'postgres' }],
    connections: {
      async getEditFields(connectionId) {
        calls.push({ method: 'host.getConnectionEditFields', params: { connectionId } });
        if (holdEditFields) await holdEditFields;
        return editKeys.map((key) => ({ key }));
      },
      async openEdit(params) {
        calls.push({ method: 'host.openConnectionEdit', params: structuredClone(params) });
        if (holdEdit) await holdEdit;
        if (fail === 'host.openConnectionEdit') throw new Error('请先关闭当前连接编辑窗口');
        return { opened: true };
      },
    },
    clipboard: { writeText: async () => {} },
    onContext(fn) { this.contextHandler = fn; },
    async invoke(method, params) {
      calls.push({ method, params });
      if (fail === method) throw new Error('服务暂时不可用');
      if (method === 'jumpserver/profile') return { username: 'alice', organizations, expireMinutes: 60, ...profileExtra };
      if (method === 'jumpserver/resources') return { items: resourceMissing ? [] : [{ id: 'db-1', name: '<img src=x onerror=alert(1)>', protocol: 'mysql' }] };
      if (method === 'jumpserver/accounts') {
        if (accountMissing) return { items: [] };
        if (manualAccount) return { items: [{ id: 'account-input', alias: '@INPUT', name: '@INPUT', username: '@INPUT', protocol: 'mysql' }] };
        return { items: [{ id: 'account-1', name: 'Read only', username: 'readonly', protocol: 'mysql' }] };
      }
      if (method === 'jumpserver/fill' && holdFill) await holdFill;
      if (method === 'jumpserver/fill') return { opened: true, expiresAt: '2030-01-01T00:00:00Z', message: '已请求打开 DBX 连接表单' };
      if (method === 'jumpserver/credentials') return { host: 'proxy.test', port: 33061, username: 'token-id-for-test', password: 'temporary-password', database: params.database, expiresAt: '2030-01-01T00:00:00Z' };
      throw new Error(`Unexpected method: ${method}`);
    },
  };
  dom.window.dbxPlugin = bridge;
  dom.window.eval(script);
  await settled(dom);
  return { dom, store, calls, bridge, $: (id) => dom.window.document.getElementById(id), change(id, value) { const el = dom.window.document.getElementById(id); el.value = value; el.dispatchEvent(new dom.window.Event('change', { bubbles: true })); } };
}
async function saveAs(ui, name) {
  ui.$('profile-new').click();
  assert.equal(ui.$('profile-dialog').hidden, false);
  ui.$('profile-name').value = name;
  ui.$('profile-dialog-confirm').click();
  await waitFor(() => ui.$('profile-dialog').hidden);
}
function selectProfile(ui, name) {
  const option = [...ui.$('profile-select').options].find((item) => item.textContent === name);
  assert.ok(option, `missing profile ${name}`);
  ui.change('profile-select', option.value);
  return settled(ui.dom);
}
async function chooseDatabase(ui) {
  ui.change('org', 'org-1'); await settled(ui.dom);
  ui.change('resource', 'db-1'); await settled(ui.dom);
}

test('restores the last full selection and enables one-click fill', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]) }); t.after(() => ui.dom.window.close());
  for (const [field, expected] of [['org', 'org-1'], ['resource', 'db-1'], ['account', 'account-1'], ['target', 'target-1'], ['database', 'orders']]) assert.equal(ui.$(field).value, expected);
  assert.equal(ui.$('fill').disabled, false);
  assert.equal(ui.$('target').options.length, 2, 'other database protocols should not be offered');
  assert.match(ui.$('status').textContent, /迁移为配置「默认配置」/);
  assert.equal(ui.$('profile-select').selectedOptions[0].textContent, '默认配置');
  assert.equal(ui.dom.window.document.querySelector('option img'), null, 'server names must render as text');
});

test('persists selections before minting and restores them after reopening', async (t) => {
  const store = new Map(); const ui = await mount({ store }); t.after(() => ui.dom.window.close());
  ui.change('org', 'org-1'); await settled(ui.dom);
  ui.change('resource', 'db-1'); await settled(ui.dom);
  ui.change('target', 'target-1'); ui.change('database', 'billing'); await turn();
  assert.equal(profileStore(store).profiles[0].selection.accountId, 'account-1');
  assert.equal(ui.calls.some((call) => call.method === 'jumpserver/fill'), false);
  const reopened = await mount({ store }); t.after(() => reopened.dom.window.close());
  assert.equal(reopened.$('target').value, 'target-1'); assert.equal(reopened.$('database').value, 'billing');
  assert.equal(reopened.$('fill').disabled, false);
});

test('isolates remembered choices by JumpServer service connection', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]), connectionId: 'service-2' }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('org').value, ''); assert.equal(ui.$('resource').value, ''); assert.equal(ui.$('fill').disabled, true);
});

for (const missing of ['resourceMissing', 'accountMissing']) test(`does not reuse stale authorization: ${missing}`, async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]), [missing]: true }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('fill').disabled, true);
  assert.equal(ui.$('account').value, '');
});

test('manual input accounts require a username and keep the password ephemeral', async (t) => {
  const store = new Map();
  const ui = await mount({ store, manualAccount: true }); t.after(() => ui.dom.window.close());
  await chooseDatabase(ui);
  assert.equal(ui.$('account').value, 'account-input');
  assert.equal(ui.$('manual-account-row').hidden, false);
  assert.equal(ui.$('fill').disabled, true, 'the manual username is required before minting');
  const type = (id, value) => {
    const el = ui.$(id); el.value = value;
    el.dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
  };
  type('manual-username', 'dba'); type('manual-password', 's3cret');
  assert.equal(ui.$('fill').disabled, false);
  ui.$('preview').click();
  await waitFor(() => ui.calls.some((call) => call.method === 'jumpserver/credentials'));
  await settled(ui.dom);
  const call = ui.calls.find((item) => item.method === 'jumpserver/credentials');
  assert.equal(call.params.inputUsername, 'dba');
  assert.equal(call.params.inputSecret, 's3cret');
  assert.equal(JSON.stringify(profileStore(store)).includes('s3cret'), false, 'the manual password must not be persisted');
});

test('switching away from a manual account clears the transient credentials', async (t) => {
  const store = new Map();
  const ui = await mount({ store, manualAccount: true }); t.after(() => ui.dom.window.close());
  await chooseDatabase(ui);
  ui.$('manual-username').value = 'dba';
  ui.$('manual-username').dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
  ui.change('resource', ''); await settled(ui.dom);
  assert.equal(ui.$('manual-account-row').hidden, true);
  assert.equal(ui.$('manual-username').value, '');
});

test('a v4 server without application routes falls back to plain assets', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]), profileExtra: { apiVersion: 4, applicationSupported: false } }); t.after(() => ui.dom.window.close());
  const kind = ui.$('kind');
  assert.equal(kind.value, 'asset');
  assert.equal(kind.disabled, true);
  assert.equal([...kind.options].find((option) => option.value === 'application').hidden, true);
  assert.match(ui.$('status').textContent, /未开放应用发布接口/);
  const resources = ui.calls.filter((call) => call.method === 'jumpserver/resources');
  assert.ok(resources.length, 'resources must still load');
  assert.equal(resources.at(-1).params.kind, 'asset');
});

test('organization changes clear stale resource/account/target choices', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]) }); t.after(() => ui.dom.window.close());
  ui.change('org', 'org-2'); await settled(ui.dom);
  assert.equal(ui.$('resource').value, ''); assert.equal(ui.$('account').value, ''); assert.equal(ui.$('target').value, ''); assert.equal(ui.$('fill').disabled, true);
  assert.equal(profileStore(ui.store).profiles.find((profile) => profile.id === profileStore(ui.store).activeId).selection.resourceId, '');
});

test('saved connection fill opens a single host draft and keeps credentials out of storage', async (t) => {
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]), holdEdit: gate }); t.after(() => ui.dom.window.close());
  const initialCalls = ui.calls.length;
  ui.$('fill').click(); ui.$('fill').click();
  await waitFor(() => ui.calls.some((call) => call.method === 'host.openConnectionEdit'));
  assert.deepEqual(ui.calls.slice(initialCalls).map((call) => call.method), [
    'host.getConnectionEditFields', 'jumpserver/credentials', 'host.openConnectionEdit',
  ]);
  assert.deepEqual(ui.calls.at(-1).params, {
    connectionId: 'target-1', fields: { username: 'token-id-for-test', password: 'temporary-password', database: 'orders' },
  });
  assert.equal(ui.$('fill').disabled, true);
  assert.equal(ui.$('fill').textContent, '正在填入…');
  assert.equal(ui.$('action-status').hidden, false);
  assert.match(ui.$('action-status').textContent, /正在准备临时凭证/);
  release(); await settled(ui.dom); assert.equal(ui.$('fill').disabled, false);
  assert.match(ui.$('status').textContent, /请在 DBX 连接表单中检查并保存/);
  assert.equal(JSON.stringify([...ui.store.values()]).includes('temporary-password'), false);
});

test('host editor rejection is visible and allows retry without a deep link', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]), fail: 'host.openConnectionEdit' }); t.after(() => ui.dom.window.close());
  ui.$('fill').click(); await settled(ui.dom);
  assert.equal(ui.$('status').dataset.tone, 'error'); assert.equal(ui.$('fill').disabled, false);
  assert.equal(ui.$('action-status').hidden, false); assert.equal(ui.$('action-status').dataset.tone, 'error');
  assert.match(ui.$('action-status').textContent, /请先关闭当前连接编辑窗口/);
  assert.equal(ui.$('fill').textContent, '刷新并填入 DBX');
  assert.equal(ui.calls.some((call) => call.method === 'jumpserver/fill'), false);
});

test('fill uses click without relying on a native submit event', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]) }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('fill').type, 'button');
  let submitEvents = 0;
  ui.$('form').addEventListener('submit', () => { submitEvents++; });
  ui.$('fill').click(); await settled(ui.dom);
  assert.equal(submitEvents, 0);
  assert.equal(ui.calls.filter((call) => call.method === 'host.openConnectionEdit').length, 1);
  assert.equal(ui.$('action-status').dataset.tone, 'success');
});

test('manual credentials stay ephemeral and can be cleared', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]) }); t.after(() => ui.dom.window.close());
  ui.$('preview').click(); await settled(ui.dom);
  assert.equal(ui.$('value-username').value, 'token-id-for-test');
  assert.equal(ui.$('value-password').type, 'password'); assert.equal(ui.$('value-password').value, 'temporary-password');
  assert.equal(JSON.stringify([...ui.store.values()]).includes('temporary-password'), false);
  ui.$('clear-preview').click(); assert.equal(ui.$('preview-panel').hidden, true); assert.equal(ui.$('preview-values').children.length, 0);
});

test('new connections fill without manual gateway configuration', async (t) => {
  const fields = manifest.contributions.find((item) => item.type === 'connection-provider').fields;
  assert.equal(fields.some((field) => ['gateway_host', 'gateway_port', 'username_template'].includes(field.key)), false);
  const ui = await mount({ store: new Map([['binding:service-1', { ...remembered, targetId: '', targetType: '' }]]) }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('fill').disabled, false);
  assert.equal(ui.$('update-endpoint-row').hidden, true);
  assert.match(ui.$('target-hint').textContent, /自动获取主机和端口/);
  ui.$('fill').click(); await settled(ui.dom);
  assert.equal(ui.calls.find((call) => call.method === 'jumpserver/fill').params.targetId, '');
});

test('restores the endpoint update choice and omits a blank database from the draft', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', { ...remembered, database: '', updateEndpoint: true }]]) }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('update-endpoint').checked, true);
  assert.equal(ui.$('update-endpoint-row').hidden, false);
  assert.match(ui.$('target-hint').textContent, /smart/);
  ui.$('fill').click(); await settled(ui.dom);
  assert.deepEqual(ui.calls.find((call) => call.method === 'host.openConnectionEdit').params.fields, {
    username: 'token-id-for-test', password: 'temporary-password', host: 'proxy.test', port: 33061,
  });
});

test('unavailable draft fields stop the fill before a token is minted', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', { ...remembered, updateEndpoint: true }]]),
    editKeys: ['username', 'password', 'database', 'host'] }); t.after(() => ui.dom.window.close());
  ui.$('fill').click(); await settled(ui.dom);
  assert.equal(ui.calls.at(-1).method, 'host.getConnectionEditFields');
  assert.equal(ui.$('action-status').dataset.tone, 'error');
  assert.match(ui.$('action-status').textContent, /不支持预填所选字段/);
});

test('a host without edit capability preserves a saved target for manual fill', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]), connectionEditApi: false }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('target').value, 'target-1');
  assert.equal(ui.$('fill').disabled, true);
  assert.equal(ui.$('preview').disabled, false);
  assert.match(ui.$('target-hint').textContent, /使用“获取参数”/);
  const initialCalls = ui.calls.length;
  ui.$('fill').click();
  assert.equal(ui.calls.length, initialCalls);
  ui.$('preview').click(); await settled(ui.dom);
  assert.equal(ui.calls.at(-1).method, 'jumpserver/credentials');
  assert.equal(ui.$('preview-panel').hidden, false);
});

test('one JumpServer keeps multiple independent named profiles', async (t) => {
  const store = new Map();
  const ui = await mount({ store }); t.after(() => ui.dom.window.close());
  await chooseDatabase(ui);
  ui.change('target', 'target-1'); ui.change('database', 'orders'); await turn();
  await saveAs(ui, '生产订单');
  assert.equal(ui.$('profile-select').selectedOptions[0].textContent, '生产订单');

  await saveAs(ui, '测试库');
  assert.equal(ui.$('profile-select').selectedOptions[0].textContent, '测试库');
  ui.change('target', ''); ui.change('database', 'billing'); await turn();

  const saved = profileStore(store);
  assert.equal(saved.profiles.length, 2);
  const production = saved.profiles.find((profile) => profile.name === '生产订单');
  const testing = saved.profiles.find((profile) => profile.name === '测试库');
  assert.equal(production.selection.targetId, 'target-1');
  assert.equal(production.selection.database, 'orders');
  assert.equal(testing.selection.targetId, '');
  assert.equal(testing.selection.database, 'billing');

  await selectProfile(ui, '生产订单');
  assert.equal(ui.$('target').value, 'target-1');
  assert.equal(ui.$('database').value, 'orders');
  assert.equal(ui.calls.some(({ method }) => ['jumpserver/credentials', 'jumpserver/fill'].includes(method)), false, 'switching profiles must not mint tokens');

  await selectProfile(ui, '测试库');
  assert.equal(ui.$('target').value, '');
  assert.equal(ui.$('database').value, 'billing');
});

test('last used profile survives reopening and profiles remain isolated per service', async (t) => {
  const store = new Map();
  const first = await mount({ store }); t.after(() => first.dom.window.close());
  await chooseDatabase(first);
  first.change('target', 'target-1'); first.change('database', 'orders'); await turn();
  await saveAs(first, '生产订单');
  await saveAs(first, '测试库');
  first.change('database', 'billing'); await turn();
  first.dom.window.close();

  const reopened = await mount({ store }); t.after(() => reopened.dom.window.close());
  assert.equal(reopened.$('profile-select').selectedOptions[0].textContent, '测试库');
  assert.equal(reopened.$('database').value, 'billing');
  assert.equal(profileStore(store).profiles.length, 2);

  const otherService = await mount({ store, connectionId: 'service-2' }); t.after(() => otherService.dom.window.close());
  assert.equal(otherService.$('profile-count').textContent, '1 个配置 · 修改自动保存');
  assert.notEqual(profileStore(store, 'service-2').profiles[0].name, '测试库');
});

test('rename and delete update the profile list without touching DBX connections', async (t) => {
  const store = new Map();
  const ui = await mount({ store }); t.after(() => ui.dom.window.close());
  await chooseDatabase(ui);
  ui.change('target', 'target-1'); ui.change('database', 'orders'); await turn();
  await saveAs(ui, '生产订单');
  await saveAs(ui, '测试库');

  ui.$('profile-rename').click();
  ui.$('profile-name').value = '测试库（只读）';
  ui.$('profile-dialog-confirm').click();
  await waitFor(() => ui.$('profile-dialog').hidden);
  assert.equal(profileStore(store).profiles.some((profile) => profile.name === '测试库（只读）'), true);

  ui.$('profile-delete').click();
  assert.match(ui.$('profile-dialog-copy').textContent, /不会删除或修改 DBX 中的数据库连接/);
  ui.$('profile-dialog-confirm').click();
  await waitFor(() => ui.$('profile-dialog').hidden);
  await settled(ui.dom);
  assert.equal(profileStore(store).profiles.length, 1);
  assert.equal(profileStore(store).profiles[0].name, '生产订单');
  assert.equal(ui.$('target').value, 'target-1');
  assert.equal(ui.$('profile-delete').disabled, true, 'the last profile must be protected');
});

test('duplicate profile names are rejected inline', async (t) => {
  const ui = await mount({ store: new Map() }); t.after(() => ui.dom.window.close());
  await chooseDatabase(ui);
  ui.change('target', 'target-1'); await turn();
  await saveAs(ui, '生产订单');
  ui.$('profile-new').click();
  ui.$('profile-name').value = '生产订单';
  ui.$('profile-dialog-confirm').click();
  await turn();
  assert.equal(ui.$('profile-dialog').hidden, false);
  assert.equal(ui.$('profile-dialog-error').hidden, false);
  assert.match(ui.$('profile-dialog-error').textContent, /同名配置/);
  assert.equal(profileStore(ui.store).profiles.length, 1);
});

test('missing authorization in a saved profile is reported without being reused', async (t) => {
  const store = new Map([['profiles:v2:service-1', {
    version: 2, activeId: 'stale-profile',
    profiles: [{ id: 'stale-profile', name: '旧生产库', selection: remembered }],
  }]]);
  const ui = await mount({ store, accountMissing: true }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('account').value, '');
  assert.equal(ui.$('fill').disabled, true);
  assert.match(ui.$('status').textContent, /原系统账号已不可用/);
});

test('empty organization list offers manual organization ID entry', async (t) => {
  const store = new Map();
  const ui = await mount({ store, organizations: [] }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('manual-org-row').hidden, false);
  assert.match(ui.$('status').textContent, /手动输入组织 ID/);
  ui.$('manual-org').value = 'not a valid id!';
  ui.$('manual-org-apply').click();
  await settled(ui.dom);
  assert.match(ui.$('status').textContent, /组织 ID 格式无效/);
  ui.$('manual-org').value = '00000000-0000-0000-0000-000000000002';
  ui.$('manual-org-apply').click();
  await settled(ui.dom);
  assert.equal(ui.$('org').value, '00000000-0000-0000-0000-000000000002');
  ui.change('resource', 'db-1'); await settled(ui.dom);
  assert.equal(ui.$('account').value, 'account-1');
  const saved = profileStore(store);
  assert.equal(saved.profiles[0].selection.orgId, '00000000-0000-0000-0000-000000000002');
  assert.equal(saved.profiles[0].selection.resourceId, 'db-1');
});

test('a saved manual organization survives reopening while the list stays empty', async (t) => {
  const store = new Map([['profiles:v2:service-1', {
    version: 2, activeId: 'manual-profile',
    profiles: [{ id: 'manual-profile', name: '手动组织', selection: { ...remembered, orgId: '00000000-0000-0000-0000-000000000002' } }],
  }]]);
  const ui = await mount({ store, organizations: [] }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('org').value, '00000000-0000-0000-0000-000000000002');
  assert.equal(ui.$('manual-org-row').hidden, false);
  assert.equal(ui.$('resource').value, 'db-1');
  assert.equal(ui.$('account').value, 'account-1');
  assert.equal(ui.calls.some((call) => call.method === 'jumpserver/resources'), true);
  assert.doesNotMatch(ui.$('status').textContent, /原组织已不可用/);
});

test('context changes during field discovery stop the saved connection fill', async (t) => {
  let releaseFields;
  const holdEditFields = new Promise((resolve) => { releaseFields = resolve; });
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]), holdEditFields }); t.after(() => ui.dom.window.close());
  ui.$('fill').click();
  await waitFor(() => ui.calls.at(-1).method === 'host.getConnectionEditFields');
  ui.bridge.context = { connectionId: 'service-2' }; ui.bridge.contextHandler();
  releaseFields(); await settled(ui.dom);
  assert.equal(ui.calls.at(-1).method, 'host.getConnectionEditFields');
  assert.equal(ui.$('fill').disabled, true); assert.match(ui.$('status').textContent, /上下文已更改/);
});

test('fill rejects duplicate clicks and persists no temporary password', async (t) => {
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const ui = await mount({ store: new Map([['binding:service-1', { ...remembered, targetId: '', targetType: '' }]]), holdFill: gate }); t.after(() => ui.dom.window.close());
  ui.$('fill').click(); ui.$('fill').click(); await turn();
  assert.equal(ui.calls.filter((c) => c.method === 'jumpserver/fill').length, 1); assert.equal(ui.$('fill').disabled, true);
  assert.equal(ui.$('fill').textContent, '正在填入…');
  assert.equal(ui.$('action-status').hidden, false);
  assert.match(ui.$('action-status').textContent, /正在准备临时凭证/);
  release(); await settled(ui.dom); assert.equal(ui.$('fill').disabled, false);
  assert.match(ui.$('status').textContent, /已请求打开 DBX/);
  assert.equal(JSON.stringify([...ui.store.values()]).includes('password'), false);
});

test('API errors are visible and allow retry', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', { ...remembered, targetId: '', targetType: '' }]]), fail: 'jumpserver/fill' }); t.after(() => ui.dom.window.close());
  ui.$('fill').click(); await settled(ui.dom);
  assert.equal(ui.$('status').dataset.tone, 'error'); assert.match(ui.$('status').textContent, /服务暂时不可用/); assert.equal(ui.$('fill').disabled, false);
  assert.equal(ui.$('action-status').hidden, false); assert.equal(ui.$('action-status').dataset.tone, 'error');
  assert.match(ui.$('action-status').textContent, /服务暂时不可用/);
  assert.equal(ui.$('fill').textContent, '刷新并填入 DBX');
});


test('existing connections prefill explicit fields through the DBX host editor', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', { ...remembered, updateEndpoint: true }]]) }); t.after(() => ui.dom.window.close());
  const edits = [];
  ui.bridge.connections.openEdit = async (request) => { edits.push(request); return { opened: true }; };
  ui.$('fill').click(); await settled(ui.dom);
  assert.equal(ui.calls.filter((call) => call.method === 'jumpserver/fill').length, 0);
  assert.equal(ui.calls.filter((call) => call.method === 'jumpserver/credentials').length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(edits)), [{ connectionId: 'target-1', fields: { username: 'token-id-for-test', password: 'temporary-password', host: 'proxy.test', port: 33061, database: 'orders' } }]);
  assert.match(ui.$('status').textContent, /请在 DBX 连接表单中检查并保存/);
});

test('restores the automatic endpoint update choice along with the target', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', { ...remembered, updateEndpoint: true }]]) }); t.after(() => ui.dom.window.close());
  assert.equal(ui.$('update-endpoint').checked, true);
  assert.equal(ui.$('update-endpoint-row').hidden, false);
  assert.match(ui.$('target-hint').textContent, /smart/);
  ui.$('fill').click(); await settled(ui.dom);
  assert.equal(ui.calls.find((call) => call.method === 'jumpserver/credentials').params.updateEndpoint, true);
});


test('context changes invalidate the loaded service and disable fill', async (t) => {
  const ui = await mount({ store: new Map([['binding:service-1', remembered]]) }); t.after(() => ui.dom.window.close());
  ui.bridge.context = { connectionId: 'service-2' }; ui.bridge.contextHandler();
  assert.equal(ui.$('fill').disabled, true); assert.match(ui.$('status').textContent, /上下文已更改/);
});

test('switches terminal and file tabs and uses DBX file dialogs for both transfers', async (t) => {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const calls = [];
  const saves = [];
  const $ = (id) => id.startsWith('ssh-file-')
    ? dom.window.document.querySelector('.file-pane:not([hidden]) [data-file="' + id.slice(9) + '"]')
    : dom.window.document.getElementById(id);
  installDialogs(dom.window);
  dom.window.Terminal = function () {};
  dom.window.dbxPlugin = {
    ready: Promise.resolve(), context: { connectionId: 'connection' },
    capabilities: { fileTransfer: { pick: true, read: true, beginSave: true } },
    fileTransfer: {
      async pick({ multiple }) {
        assert.equal(multiple, true);
        return { files: [{ handleId: 'local-in', name: 'upload.bin', size: 2 }, { handleId: 'local-in-2', name: 'upload2.bin', size: 2 }] };
      },
      async read(handle, offset, maximum) {
        assert.ok(['local-in', 'local-in-2'].includes(handle));
        assert.deepEqual([offset, maximum], [0, 512 * 1024]);
        return { dataBase64: 'YWI=' };
      },
      async beginSave({ name, size }) {
        assert.equal(size, 4);
        saves.push(name);
        return { handleId: 'local-out' };
      },
      async write(handle, offset, data) {
        assert.deepEqual([handle, offset, data], ['local-out', 0, 'dGVzdA==']);
        return { nextOffset: 4 };
      },
      async finish(handle) { assert.equal(handle, 'local-out'); },
      async cancel(handle) { assert.ok(['local-in', 'local-in-2'].includes(handle)); },
    },
    async invoke(method, params) {
      calls.push({ method, params });
      switch (method) {
        case 'jumpserver/profile': return { organizations: [{ id: 'org' }], sshAssetSearch: '大数据' };
        case 'jumpserver/ssh/search':
          assert.equal(params.search, '大数据');
          return { items: [{ id: 'asset', name: '大数据', kind: 'ssh' }] };
        case 'jumpserver/ssh/accounts': return { items: [{ id: 'account' }] };
        case 'jumpserver/ssh/files/list':
          return { sftpRoot: '/tmp', resolvedPath: '/tmp', items: [{ name: 'fixture.jar', size: '4', is_dir: false }, { name: 'other.jar', size: '4', is_dir: false }, { name: 'tmp-folder', is_dir: true }] };
        case 'jumpserver/ssh/files/prepare-download':
          assert.ok(['/tmp/fixture.jar', '/tmp/other.jar'].includes(params.remotePath));
          return { transferId: 'download', size: 4 };
        case 'jumpserver/ssh/files/read-download':
          return { data: 'dGVzdA==', nextOffset: 4 };
        case 'jumpserver/ssh/files/prepare-upload':
          assert.ok(['/tmp/upload.bin', '/tmp/upload2.bin'].includes(params.remotePath));
          return { transferId: 'upload', size: 2 };
        case 'jumpserver/ssh/files/write-upload':
          assert.equal(params.data, 'YWI=');
          return { nextOffset: 2 };
        case 'jumpserver/ssh/files/delete':
          assert.equal(params.remotePath, '/tmp');
          assert.equal(params.entries.length, 3);
          assert.ok(params.entries.some((entry) => entry.name === 'tmp-folder' && entry.isDir));
          return { items: [{ name: 'fixture.jar' }, { name: 'other.jar', error: '权限不足' }, { name: 'tmp-folder' }] };
        case 'jumpserver/ssh/files/close-transfer':
        case 'jumpserver/ssh/files/commit-upload':
          return {};
        default: throw new Error(method);
      }
    },
  };
  for (const path of ['files.js', 'assets.js', 'ssh.js']) {
    dom.window.eval(await readFile(new URL('../ui/' + path, import.meta.url), 'utf8'));
  }
  await waitFor(() => $('asset-tree').querySelector('[data-asset]'));
  assert.equal($('ssh-search').value, '大数据');
  assert.equal(calls.filter((call) => call.method === 'jumpserver/ssh/search').length, 1);
  $('show-database').click();
  $('show-ssh').click();
  assert.equal($('ssh-search').value, '大数据');
  assert.equal(calls.filter((call) => call.method === 'jumpserver/ssh/search').length, 1);
  $('asset-refresh').click();
  await waitFor(() => $('asset-tree').querySelector('[data-asset]'));
  assert.equal(calls.filter((call) => call.method === 'jumpserver/ssh/search').length, 2);
  $('asset-tree').querySelector('[data-asset]').dispatchEvent(new dom.window.MouseEvent('contextmenu'));
  $('asset-menu').children[1].click();
  await waitFor(() => $('ssh-account').selectedIndex === 1);
  assert.equal($('ssh-open').disabled, false);
  $('ssh-open').click();
  await waitFor(() => $('ssh-file-list').rows.length === 3 && !$('ssh-file-upload').disabled);
  assert.equal($('ssh-terminal-panel').hidden, true);
  assert.equal($('ssh-file-path').value, '/tmp');
  assert.equal($('ssh-file-up').disabled, true);
  $('ssh-file-filter').value = '.jar';
  $('ssh-file-filter').dispatchEvent(new dom.window.Event('input'));
  $('ssh-file-select-all').click();
  assert.equal($('ssh-file-selection').textContent, '已选 2 项');
  $('ssh-file-download').click();
  await waitFor(() => $('ssh-file-status').textContent.includes('下载完成 2 项') && !$('ssh-file-upload').disabled);
  $('ssh-file-upload').click();
  await waitFor(() => $('ssh-file-status').textContent.includes('上传完成 2 项') && !$('ssh-file-upload').disabled);
  assert.deepEqual(saves, ['fixture.jar', 'other.jar']);
  $('ssh-file-select-all').click();
  assert.equal($('ssh-file-download').disabled, true);
  $('ssh-file-delete').click();
  assert.match($('ssh-file-delete-copy').textContent, /文件夹及其内容/);
  $('ssh-file-delete-cancel').click();
  assert.ok(calls.every((call) => !call.method.endsWith('/delete')));
  $('ssh-file-delete').click();
  $('ssh-file-delete-confirm').click();
  await waitFor(() => $('ssh-file-status').textContent.includes('删除完成 2 项，失败 1 项'));
  $('ssh-file-path').value = '/data';
  $('ssh-file-go').click();
  await waitFor(() => $('ssh-file-status').textContent.includes('超出'));
  assert.ok(calls.every((call) => call.params?.remotePath !== '/data'));
  $('ssh-tab-terminal').click();
  assert.equal($('ssh-files-panel').hidden, true);
  assert.equal($('ssh-terminal-panel').hidden, false);
  assert.ok(calls.every((call) => !call.method.endsWith('/close')));
});
function installDialogs(win) {
  win.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  win.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new win.Event('close')); };
}

async function workspace(t, overrides = {}) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  const win = dom.window;
  const doc = win.document;
  const $ = (id) => doc.getElementById(id);
  const find = (selector) => doc.querySelector(selector);
  const asset = (id) => find('[data-asset="' + id + '"]');
  const calls = [], instances = [], storage = new Map(), listeners = [];
  const host = { id: 'a', kind: 'ssh', name: 'A', address: 'host-a', parent: '1' };
  const other = { id: 'b', kind: 'ssh', name: 'B', parent: '1' };
  const db = { id: 'db-1', kind: 'database', name: 'MySQL', parent: '1' };
  const web = { id: 'web', kind: 'web', name: 'Nacos', parent: '1:2' };
  const rows = [
    { id: 'fav', kind: 'folder', name: '收藏夹 (1)' }, { ...host, parent: 'fav' },
    { id: '1', kind: 'folder', name: 'Default (5)', open: true },
    { id: '1:2', kind: 'folder', name: '应用 (1)', parent: '1' },
    host, other, db, web, { ...host, id: 'off', name: '<img src=x>', disabled: true }
  ];
  installDialogs(win);
  win.ResizeObserver = class { observe() {} disconnect() {} };
  win.Terminal = class {
    constructor(o) { this.options = o; this.cols = o.cols; this.rows = o.rows; this.data = []; instances.push(this); }
    open(screen) { this.screen = screen; }
    write(bytes, done) { this.data.push(...bytes); done(); }
    onData(fn) { this.input = fn; }
    attachCustomKeyEventHandler(fn) { this.key = fn; }
    hasSelection() { return !!this.selection; }
    getSelection() { return this.selection; }
    focus() {}
    dispose() { this.closed = true; }
  };
  let seq = 0;
  const bridge = win.dbxPlugin = {
    ready: Promise.resolve(), context: { connectionId: 'demo' }, capabilities: { storage: true },
    onContext(fn) { listeners.push(fn); },
    storage: { get: async (key) => storage.get(key), set: async (key, value) => storage.set(key, structuredClone(value)) },
    async invoke(method, params) {
      const op = method.split('/').at(-1);
      calls.push({ op, ...params });
      if (overrides[op]) return overrides[op](params);
      switch (op) {
        case 'profile': return { organizations: [{ id: 'org', name: 'Default' }] };
        case 'resources': return { items: [db] };
        case 'accounts': return { items: [{ id: 'u', name: 'user', protocol: 'mysql' }] };
        case 'tree': return { items: rows };
        case 'types': return { items: [{ ...web, parent: '' }] };
        case 'search': return { items: [web] };
        case 'open': return { terminalId: 't' + (++seq) };
        case 'read': return new Promise(() => {});
        case 'write': case 'close': return {};
        case 'native': return { opened: true };
        default: throw new Error(method);
      }
    },
  };
  t.after(() => { win.dispatchEvent(new win.Event('pagehide')); win.close(); });
  for (const name of ['app.js', 'files.js', 'assets.js', 'ssh.js']) win.eval(await readFile(new URL('../ui/' + name, import.meta.url), 'utf8'));
  await waitFor(() => asset('a'));
  await settled(dom);
  const context = (id) => { bridge.context = { connectionId: id }; listeners.forEach((fn) => fn(bridge.context)); };
  const menu = (id, text) => {
    asset(id).dispatchEvent(new win.MouseEvent('contextmenu'));
    [...$('asset-menu').children].find((button) => button.textContent === text).click();
  };
  const connect = async (id, force = false) => {
    if (force) menu(id, '新建 SSH 标签');
    else asset(id).click();
    await waitFor(() => $('ssh-dialog').open && !$('ssh-open').disabled);
    $('ssh-open').click();
    await turn();
  };
  return { win, $, doc, find, asset, calls, instances, storage, context, connect, menu };
}

test('default tree, folders, favorites, type tree, search restore and native web/database routing', async (t) => {
  const { win, $, doc, asset, calls } = await workspace(t);
  assert.equal($('ssh-panel').hidden, false);
  assert.equal($('database-panel').hidden, true);
  assert.equal($('asset-count').textContent, '5');
  assert.equal(asset('web'), null);
  assert.equal(asset('off').disabled, true);
  assert.equal(asset('off').querySelector('img'), null);
  asset('off').click();
  const folder = (label) => [...$('asset-tree').querySelectorAll('[aria-expanded]')].find((r) => r.textContent.includes(label));
  folder('收藏夹').click();
  assert.equal(doc.querySelectorAll('[data-asset=a]').length, 2);
  $('ssh-search').value = 'nacos';
  $('ssh-find').click();
  await waitFor(() => asset('web'));
  asset('web').click();
  $('ssh-search').value = '';
  $('ssh-search').dispatchEvent(new win.Event('input'));
  assert.equal(folder('收藏夹').getAttribute('aria-expanded'), 'true');
  assert.equal(folder('应用').getAttribute('aria-expanded'), 'false');
  folder('应用').click();
  assert.equal(asset('web').textContent, 'Nacos');
  asset('db-1').click();
  $('asset-types').click();
  await waitFor(() => $('type-tree').querySelector('[data-asset=web]'));
  assert.deepEqual(calls.filter((c) => c.op === 'native').map((c) => [c.orgId,c.assetId]), [['org','web'],['org','db-1']]);
  assert.ok(!calls.some((c) => ['open','credentials','fill'].includes(c.op)));
  $('toggle-assets').click();
  assert.equal($('asset-side').hidden, true);
  $('toggle-assets').click();
  assert.equal($('asset-side').hidden, false);
});

test('SSH tabs keep separate streams, remembered account and explicit duplicate sessions', async (t) => {
  const reads = new Map();
  const { $, asset, calls, instances, connect, context, storage } = await workspace(t, {
    read: ({terminalId}) => new Promise((resolve) => reads.set(terminalId, resolve))
  });
  asset('a').click();
  await waitFor(() => !$('ssh-open').disabled);
  $('ssh-remember').checked = true;
  $('ssh-open').click();
  await waitFor(() => reads.has('t1'));
  assert.deepEqual(storage.get('ssh-account:demo:org:a'), {accountId: 'u'});
  await connect('b');
  reads.get('t1')({data: 'QQ=='});
  reads.get('t2')({data: 'Qg=='});
  await turn();
  assert.deepEqual(instances.map((i) => i.data), [[65], [66]]);
  instances[1].input('b');
  asset('a').click();
  instances[0].input('a');
  await turn();
  assert.deepEqual(calls.filter((c) => c.op === 'write').map((c) => [c.terminalId, c.data]), [['t2','b'],['t1','a']]);
  assert.equal($('session-tabs').childElementCount, 2);
  $('show-database').click();
  $('show-ssh').click();
  assert.equal(calls.filter((c) => c.op === 'close').length, 0);
  await connect('a', true);
  assert.equal($('ssh-remember').checked, true);
  assert.equal($('session-tabs').childElementCount, 3);
  $('session-tabs').lastElementChild.querySelector('.close-tab').click();
  assert.deepEqual(calls.filter((c) => c.op === 'close').map((c) => c.terminalId), ['t3']);
  assert.equal(instances[0].closed, undefined);
  context('next');
  assert.equal($('session-tabs').childElementCount, 0);
  assert.deepEqual(calls.filter((c) => c.op === 'close').map((c) => c.connectionId), ['demo','demo','demo']);
});

test('slow SFTP listing stays on its original tab, path, filter and selection survive switching', async (t) => {
  let release;
  const list = ({assetId}) => ({resolvedPath: '/' + assetId, items: [{name: assetId + '.log'}]});
  const { $, win, find, connect, calls } = await workspace(t, {
    list: (target) => target.assetId === 'a' ? new Promise((done) => { release = () => done(list(target)); }) : list(target)
  });
  const file = (name) => find('.file-pane:not([hidden]) [data-file="' + name + '"]');
  await connect('a');
  $('ssh-tab-files').click();
  await connect('b');
  $('ssh-tab-files').click();
  await waitFor(() => file('path').value === '/b');
  file('filter').value = 'b.';
  file('filter').dispatchEvent(new win.Event('input'));
  file('select-all').click();
  release();
  await turn();
  assert.equal(file('list').rows[0].cells[1].textContent, 'b.log');
  $('session-tabs').firstElementChild.firstElementChild.click();
  assert.equal(file('path').value, '/a');
  assert.equal(file('list').rows[0].cells[1].textContent, 'a.log');
  assert.equal(file('filter').value, '');
  $('session-tabs').lastElementChild.firstElementChild.click();
  assert.equal(file('filter').value, 'b.');
  assert.equal(file('select-all').checked, true);
  const targets = calls.filter((c) => c.op === 'list');
  assert.equal(targets.length, 2);
  assert.notEqual(targets[0].tabId, targets[1].tabId);
});

test('late SSH open is released after the tab closes', async (t) => {
  let finish;
  const { $, connect, calls } = await workspace(t, {open: () => new Promise((done) => { finish = done; })});
  await connect('a');
  $('session-tabs').firstElementChild.querySelector('.close-tab').click();
  finish({terminalId:'late'});
  await turn();
  assert.deepEqual(calls.filter((c) => c.op === 'close').map((c) => c.terminalId), ['late']);
  assert.equal(calls.some((c) => c.op === 'read'), false);
});

test('database menu selects a temporary draft without minting or overwriting another saved profile', async (t) => {
  const { $, menu, calls, storage } = await workspace(t);
  const before = structuredClone(storage.get('profiles:v2:demo'));
  menu('db-1','获取数据库凭证');
  await waitFor(() => $('resource').value === 'db-1' && !$('preview').disabled);
  assert.equal($('database-panel').hidden, false);
  assert.equal($('target').value, '');
  assert.equal($('profile-select').value, '');
  assert.equal($('profile-delete').disabled, true);
  assert.deepEqual(storage.get('profiles:v2:demo'),before);
  assert.equal(calls.some((c) => ['native','credentials','fill'].includes(c.op)), false);
  $('profile-new').click();
  $('profile-name').value = 'From tree';
  $('profile-dialog-confirm').click();
  await waitFor(() => $('profile-dialog').hidden);
  const after = storage.get('profiles:v2:demo');
  assert.deepEqual(after.profiles[0], before.profiles[0]);
  assert.equal(after.profiles[1].selection.resourceId, 'db-1');
});

test('Ctrl+C copies only the active terminal selection and never interrupts on clipboard failure', async (t) => {
  const {win,$,connect,instances,calls} = await workspace(t);
  const copied = [];
  win.dbxPlugin.capabilities.clipboardWrite = true;
  win.dbxPlugin.clipboard = { async writeText(value) { copied.push(value); } };
  await connect('a');
  const a = instances[0];
  const press = (term, init = {}) => {
    const event = new win.KeyboardEvent('keydown', { key:'c', ctrlKey:true, cancelable:true, ...init });
    if (term.key(event) && !init.shiftKey) term.input('\x03');
    return event.defaultPrevented;
  };
  a.selection = '订单 账单\r\n  log 🧪';
  assert.equal(press(a),true);
  a.selection = '';
  assert.equal(press(a,{repeat:true}),true);
  assert.equal(press(a,{shiftKey:true}),true);
  a.selection = 'two';
  assert.equal(press(a,{shiftKey:true}),true);
  a.screen.dispatchEvent(new win.MouseEvent('contextmenu'));
  assert.equal($('terminal-menu').hidden,false);
  $('terminal-copy').click();
  await turn();
  assert.deepEqual(copied,['订单 账单\r\n  log 🧪','two','two']);
  assert.match($('copy-result').textContent,/已复制/);
  win.dbxPlugin.clipboard.writeText = async () => { throw new Error('denied'); };
  assert.equal(press(a),true);
  await turn();
  assert.match($('copy-result').textContent,/复制失败/);
  assert.equal(a.selection,'two');
  assert.equal(calls.filter((c) => c.op==='write').length,0);
  await connect('b');
  assert.equal(press(instances[1]),false);
  await turn();
  assert.deepEqual(calls.filter((c) => c.op==='write').map(c=>[c.terminalId,c.data]),[['t2','\x03']]);
  assert.equal($('copy-result').hidden,true);
});

test('Ctrl+V delegates one paste to the browser only for a live SSH terminal', async (t) => {
  const { win, $, connect, instances, calls } = await workspace(t);
  await connect('a');
  const term = instances[0];
  const press = (init = {}) => {
    const event = new win.KeyboardEvent('keydown', { key:'v', ctrlKey:true, cancelable:true, ...init });
    return [term.key(event), event.defaultPrevented];
  };
  // false 阻止 xterm 发送 0x16，但不取消浏览器第一次粘贴的默认行为。
  assert.deepEqual(press(), [false,false]);
  assert.deepEqual(press({ key:'V', shiftKey:true }), [false,false]);
  assert.deepEqual(press({ repeat:true }), [false,true]);
  for (const init of [{ctrlKey:false}, {altKey:true}, {metaKey:true}, {isComposing:true}]) {
    assert.deepEqual(press(init), [true,false]);
  }
  $('ssh-tab-files').click();
  assert.deepEqual(press(), [true,false]);
  $('ssh-tab-terminal').click();
  await connect('b');
  assert.deepEqual(press(), [true,false]);
  $('session-tabs').firstElementChild.firstElementChild.click();
  $('ssh-close').click();
  assert.deepEqual(press(), [false,true]);
  assert.equal(calls.filter(c => c.op === 'write').length, 0);
});

test('explicit browser choices override the saved default and allow a duplicate tab', async (t) => {
  const mode = manifest.contributions[0].fields.find(field => field.key === 'asset_open_mode');
  assert.equal(mode.default, 'external');
  assert.deepEqual(mode.options.map(o => o.value).sort(), ['chrome','embedded','external']);
  const {asset,menu,calls} = await workspace(t);
  asset('db-1').click();
  for (const option of ['在内置浏览器打开','在新标签页打开','使用 Google Chrome 打开','使用系统默认浏览器打开']) menu('db-1',option);
  menu('a','在内置浏览器打开');
  assert.deepEqual(calls.filter(c=>c.op==='native').map(c=>[c.assetId,c.openMode,c.forceNewTab]),[
    ['db-1','',false],['db-1','embedded',false],['db-1','embedded',true],['db-1','chrome',false],
    ['db-1','external',false],['a','embedded',false]
  ]);
  assert.ok(!calls.some(c=> c.op === 'open' || c.op === 'credentials'));
  await turn();
});
