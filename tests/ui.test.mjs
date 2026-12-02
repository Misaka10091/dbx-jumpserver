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
  fail, holdEdit, holdEditFields, connectionEditApi = true, editKeys = ['name', 'host', 'port', 'database', 'username', 'password'],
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
