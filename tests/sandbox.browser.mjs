// Reproduce DBX's allow-scripts iframe in a real Chromium browser.
// All bridge data is synthetic; no JumpServer requests or DBX URLs are opened.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = resolve(import.meta.dirname, '..');
const browser = [
  process.env.DBX_TEST_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find((candidate) => candidate && existsSync(candidate));
assert.ok(browser, 'Set DBX_TEST_BROWSER to an installed Chrome or Edge executable.');
const directory = join(root, '.cache', 'sandbox-browser', randomUUID());
await mkdir(directory, { recursive: true });
const escapeScript = (source) => source.replaceAll('</script', '<\\/script');
const inline = (source) => '<script>' + escapeScript(source) + '</script>';

const baseline = '<!doctype html><form id="legacy-form"><button id="legacy-fill" type="submit">Fill</button></form>' + inline(`
  let submitEvents = 0;
  document.getElementById('legacy-form').addEventListener('submit', event => { event.preventDefault(); submitEvents++; });
  document.getElementById('legacy-fill').click();
  parent.postMessage({ kind: 'baseline', submitEvents }, '*');
`);
const stub = `
  window.addEventListener('error', event => parent.postMessage({kind:'fixed',error:event.message + ' line ' + event.lineno}, '*'));
  window.addEventListener('unhandledrejection', event => parent.postMessage({kind:'fixed',error:String(event.reason)}, '*'));
  window.fillCalls = 0;
  window.nativeCalls = [];
  window.outputs = new Set();
  window.copied = [];
  window.sent = [];
  window.dbxPlugin = {
    ready: Promise.resolve(), context: { connectionId: 'test-service' },
    capabilities: { storage: true, connectionsApi: true, connectionEditApi: true, clipboardWrite: true },
    clipboard: {async writeText(value) { window.copied.push(value); }},
    connections: {
      async getEditFields(connectionId) {
        if (connectionId !== 'target-1') throw new Error('Wrong edit target');
        return [{ key: 'username' }, { key: 'password' }];
      },
      async openEdit({ connectionId, fields }) {
        if (connectionId !== 'target-1' || Object.keys(fields).length !== 2 || fields.username !== 'test-token' || fields.password !== 'test-secret') {
          throw new Error('Wrong edit draft');
        }
        window.fillCalls++;
        return { opened: true };
      },
    },
    storage: {
      async get() { return { orgId: 'org-1', kind: 'application', resourceId: 'db-1', accountId: 'account-1', targetId: 'target-1', database: '', updateEndpoint: false }; },
      async set() {},
    },
    async getConnections() { return [{ id: 'target-1', name: 'Test connection', dbType: 'mysql' }]; },
    onContext() {},
    async invoke(method, params) {
      if (method === 'jumpserver/ssh/tree') return {items:[
        { id:'fav', name:'收藏夹 (0)', kind:'folder' },
        { id:'1', name:'Default (6)', kind:'folder', open:true },
        { id:'1:2', parent:'1', name:'Demo项目 (3)', kind:'folder', open:true },
        { id:'1:3', parent:'1', name:'Web 管理 (2)', kind:'folder', open:true },
        { id:'1:4', parent:'1', name:'数据库查询 (1)', kind:'folder' },
        { id:'a', parent:'1:2', name:'Demo-app', address:'app.example.test', kind:'ssh' },
        { id:'b', parent:'1:2', name:'Demo-api', address:'api.example.test', kind:'ssh' },
        { id:'db-1', parent:'1:2', name:'Demo-数据库-主', kind:'database' },
        { id:'web', parent:'1:3', name:'Demo Nacos', kind:'web' },
        { id:'xxl', parent:'1:3', name:'XXL-JOB', kind:'web' },
        { id:'db-2', parent:'1:4', name:'MySQL', kind:'database' }
      ]};
      if (method === 'jumpserver/ssh/native') { window.nativeCalls.push(params.assetId); return {opened:true}; }
      if (method === 'jumpserver/ssh/accounts') return {items:[{id:'tester', name:'tester'}]};
      if (method === 'jumpserver/ssh/open') return {terminalId:params.assetId};
      if (method === 'jumpserver/ssh/write') { window.sent.push(params.data); return {}; }
      if (method === 'jumpserver/ssh/read') {
        if (window.outputs.has(params.terminalId)) return new Promise(() => {});
        window.outputs.add(params.terminalId);
        return {data:btoa('JumpServer  |  Demo workspace\\r\\n\\r\\n[tester@' + (params.terminalId === 'a' ? 'Demo-app' : 'Demo-api') + ' ~]$ ')};
      }
      if (method === 'jumpserver/ssh/close' || method === 'jumpserver/ssh/resize') return {};
      if (method === 'jumpserver/ssh/files/list') return {sftpRoot:'/home/tester',resolvedPath:'/home/tester',items:[
        {name:'config', is_dir:true}, {name:'logs',is_dir:true}, {name:'run.log',size:4096,mod_time:1700000000}
      ]};
      if (method === 'jumpserver/profile') return { username: 'test-user', organizations: [{ id: 'org-1', name: 'Default' }], expireMinutes: 60 };
      if (method === 'jumpserver/resources') return { items: [{ id: 'db-1', name: 'Test database', protocol: 'mysql' }] };
      if (method === 'jumpserver/accounts') return { items: [{ id: 'account-1', name: 'Test account', protocol: 'mysql' }] };
      if (method === 'jumpserver/credentials') return { username: 'test-token', password: 'test-secret', expiresAt: '2030-01-01T00:00:00Z' };
      throw new Error('Unexpected test method');
    },
  };
`;
const probe = `
  (async () => {
    async function waitFor(predicate) {
      for (let i = 0; i < 200; i++) {
        if (predicate()) return;
        if (i < 15) await Promise.resolve();
        else await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('Sandbox UI timed out ' + String(predicate));
    }
    try {
      await waitFor(() => document.getElementById('form').getAttribute('aria-busy') === 'false');
      const $ = (id) => document.getElementById(id);
      const asset = (id) => document.querySelector('[data-asset="' + id + '"]');
      await waitFor(() => asset('a'));
      if ($('ssh-panel').hidden || !$('database-panel').hidden || $('asset-side').offsetWidth < 175) throw new Error('Missing default workspace');
      for (const id of ['a', 'b']) {
        asset(id).click();
        await waitFor(() => $('ssh-dialog').open && !$('ssh-open').disabled);
        $('ssh-open').click();
        await waitFor(() => window.outputs.has(id));
      }
      if (document.querySelectorAll('.ssh-screen .xterm').length !== 2) throw new Error('Missing xterm');
      if ($('screens').offsetHeight < 200 || $('screens').offsetWidth < 300) throw new Error('Invalid terminal size');
      const liveTerm = window.testTerminals[1];
      const key = (letter = 'c', shiftKey = false) => liveTerm.textarea.dispatchEvent(new KeyboardEvent('keydown', {
        bubbles:true, cancelable:true, ctrlKey:true, shiftKey, key:letter, code:'Key' + letter.toUpperCase(),
        keyCode:letter.toUpperCase().charCodeAt(0), which:letter.toUpperCase().charCodeAt(0)
      }));
      await new Promise(done => liveTerm.write('\\r\\ncopy-demo', done));
      liveTerm.select(0,liveTerm.buffer.active.cursorY,9);
      key();
      await waitFor(() => window.copied.length === 1);
      if (window.copied[0] !== 'copy-demo' || window.sent.length) throw new Error('Selected Ctrl+C leaked to the SSH session');
      // 合成键盘事件不会自动触发系统粘贴。只在快捷键未被取消时投递一次标准 paste 事件。
      async function pasteText(text, expected, shiftKey = false) {
        const allowed = key('v', shiftKey);
        await Promise.resolve();
        if (!allowed || window.sent.length) throw new Error('Ctrl+V blocked or sent terminal data: ' + JSON.stringify(window.sent));
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', text);
        liveTerm.textarea.dispatchEvent(new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData}));
        await waitFor(() => window.sent.join('').length >= expected.length);
        if (window.sent.join('') !== expected) throw new Error('Missing or duplicated paste text');
        window.sent.length = 0;
      }
      await pasteText(window.copied[0], 'copy-demo');
      await new Promise(done => liveTerm.write('\\x1b[?2004h', done));
      const multiline = '剪贴板 🧪\\r\\n' + '汉'.repeat(1802) + '\\n尾行';
      await pasteText(multiline, '\\x1b[200~' + multiline.replace(/\\r?\\n/g, '\\r') + '\\x1b[201~', true);
      liveTerm.clearSelection();
      key();
      await waitFor(() => window.sent.length);
      if (window.sent.join('') !== String.fromCharCode(3)) throw new Error('Missing interruption');
      $('ssh-tab-files').click();
      await waitFor(() => document.querySelector('.file-pane:not([hidden]) tbody tr'));
      if (document.querySelector('.file-pane:not([hidden]) [data-file="path"]').value !== '/home/tester') throw new Error('Wrong file panel');
      $('session-tabs').firstElementChild.firstElementChild.click();
      if (!$('ssh-files-panel').hidden || $('ssh-terminal-panel').hidden) throw new Error('Wrong tab view');
      asset('web').click();
      asset('db-1').click();
      if (window.nativeCalls.join(',') !== 'web,db-1') throw new Error('Native route missing');
      $('show-database').click();
      const button = document.getElementById('fill');
      if (button.disabled) throw new Error('Fill button unexpectedly disabled');
      let submitEvents = 0;
      document.getElementById('form').addEventListener('submit', () => { submitEvents++; });
      button.click();
      const immediateFeedback = button.textContent === '正在填入…';
      await waitFor(() => window.fillCalls === 1 && document.getElementById('form').getAttribute('aria-busy') === 'false');
      const feedback = document.getElementById('action-status');
      $('show-ssh').click();
      if (document.querySelectorAll('.session[data-state=connected]').length !== 2) throw new Error('Lost SSH tabs');
      if (window.sent.join('') !== String.fromCharCode(3)) throw new Error('Unexpected late terminal data');
      parent.postMessage({ kind: 'fixed', fillCalls: window.fillCalls, submitEvents, immediateFeedback, feedbackVisible: !feedback.hidden, feedbackTone: feedback.dataset.tone, feedbackText: feedback.textContent }, '*');
    } catch (error) { parent.postMessage({ kind: 'fixed', error: error.message }, '*'); }
  })();
`;
let ui = await readFile(join(root, 'ui/index.html'), 'utf8');
for (const name of ['vendor/xterm.css','style.css']) {
  const css = await readFile(join(root, 'ui', name), 'utf8');
  ui = ui.replace('<link rel="stylesheet" href="./' + name + '">', () => '<style>' + css + '</style>');
}
for (const name of ['app.js','vendor/xterm.js','files.js','assets.js','ssh.js']) {
  const js = await readFile(join(root, 'ui', name), 'utf8');
  ui = ui.replace('<script src="./' + name + '"></script>', () =>
    (name === 'app.js' ? inline(stub) : '') + inline(js) +
    (name === 'vendor/xterm.js' ? inline('window.testTerminals=[];window.Terminal=class extends window.Terminal {constructor(options){super(options);window.testTerminals.push(this)}};') : '') +
    (name === 'ssh.js' ? inline(probe) : ''));
}
const controller = `
  const results = {};
  window.addEventListener('message', event => {
    if (!['baseline', 'fixed'].includes(event.data?.kind)) return;
    if (!results[event.data.kind]?.error) results[event.data.kind] = event.data;
    document.getElementById('sandbox-test-result').textContent = JSON.stringify(results);
  });
  const baseline = document.createElement('iframe');
  baseline.setAttribute('sandbox', 'allow-scripts'); baseline.srcdoc = ${JSON.stringify(baseline)};
  const fixed = document.createElement('iframe');
  fixed.setAttribute('sandbox', 'allow-scripts'); fixed.srcdoc = ${JSON.stringify(ui)};
  baseline.hidden = true;
  document.getElementById('sandbox-test-result').hidden = true;
  fixed.style.cssText = 'border:none;position:fixed;inset:0;width:100%;height:100%';
  document.body.append(baseline, fixed);
`;
const html = '<!doctype html><html><head><meta charset="utf-8"></head><body><pre id="sandbox-test-result">pending</pre>' + inline(controller) + '</body></html>';
const entry = join(directory, 'sandbox.html');
await writeFile(entry, html, 'utf8');
const result = spawnSync(browser, [
  '--window-size=1230,780', '--disable-background-timer-throttling', '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--user-data-dir=' + join(directory, 'profile'), '--enable-logging=stderr', '--dump-dom', '--virtual-time-budget=3500',
  pathToFileURL(entry).href,
], { encoding: 'utf8', timeout: 75000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
assert.ifError(result.error);
assert.equal(result.status, 0, 'Headless browser failed: ' + result.stderr);
await writeFile(join(directory, 'browser-dom.html'), result.stdout, 'utf8');
const capture = result.stdout.match(/<pre id="sandbox-test-result"[^>]*>([^<]*)<\/pre>/);
assert.ok(capture && capture[1] !== 'pending', 'Browser did not report both sandbox results.' + result.stderr.slice(-1500));
const results = JSON.parse(capture[1]);
assert.ok(results.baseline && results.fixed, 'Incomplete results: ' + capture[1] + result.stderr.slice(-1500));
assert.equal(results.baseline.submitEvents, 0, 'Expected native form submission to be blocked without allow-forms.');
assert.equal(results.fixed.error, undefined, results.fixed.error);
assert.equal(results.fixed.fillCalls, 1);
assert.equal(results.fixed.submitEvents, 0);
assert.equal(results.fixed.immediateFeedback, true);
assert.equal(results.fixed.feedbackVisible, true);
assert.equal(results.fixed.feedbackTone, 'success');
assert.match(results.fixed.feedbackText, /请在 DBX 连接表单中检查并保存/);
console.log('PASS: two xterm tabs, Ctrl+C, Ctrl+V, bracketed multi-chunk paste, interrupt, SFTP, native routing and database draft in Chromium.');
console.log('PASS: click opens one host draft and shows progress and success in an allow-scripts sandbox.');
