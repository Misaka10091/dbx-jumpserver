/* 每个标签独立持有终端、文件面板与固定目标。认证与网络通信留在后端。 */
(() => {
  const bridge = window.dbxPlugin;
  if (!bridge || typeof window.Terminal !== 'function') return;
  const $ = (id) => document.getElementById(id);
  const dialog = $('ssh-dialog');
  const account = $('ssh-account');
  const tabs = [];
  const views = [$('ssh-tab-terminal'), $('ssh-tab-files')];
  let active = null, selection = null, connectionId = '', sequence = 0;
  const assets = window.createJumpServerAssets({ bridge, invoke, choose, connection: () => connectionId });

  function invoke(method, params, bound = connectionId) {
    const timeoutMs = { open: 120000, tree: 120000, types: 120000, search: 120000, native: 65000,
      'files/list': 50000, 'files/delete': 50000, 'files/prepare-download': 250000, 'files/commit-upload': 50000 }[method] || 30000;
    return bridge.invoke('jumpserver/ssh/' + method, { ...params, connectionId: bound }, { timeoutMs });
  }

  function dismiss() {
    selection = null;
    if (dialog.open) dialog.close();
  }

  async function choose(item, action) {
    if (item.disabled || item.connectionId !== connectionId) return;
    const { orgId, id: assetId } = item;
    if (['native', 'embedded', 'new-web', 'chrome', 'external'].includes(action)) {
      assets.status('正在打开 ' + item.name + '…');
      try {
        const openMode = action === 'native' ? '' : action === 'new-web' ? 'embedded' : action;
        const result = await invoke('native', { orgId, assetId, openMode, forceNewTab: action === 'new-web' });
        if (!result.opened) throw new Error('未能打开 JumpServer 连接页');
        const mode = { embedded: '内置浏览器', chrome: 'Google Chrome', external: '系统默认浏览器' }[result.openMode] || '浏览器';
        if (item.connectionId === connectionId) assets.status('已在' + mode + '中请求打开 ' + item.name, 'success');
      } catch (error) {
        if (item.connectionId === connectionId) assets.status(error.message, 'error');
      }
      return;
    }
    if (action === 'credentials') {
      switchPanel(false);
      await window.jumpServerDatabase.selectAsset({ connectionId, orgId, resourceId: assetId });
      return;
    }
    if (action !== 'new') {
      const found = [active, ...tabs].find((tab) => tab && tab.target.orgId === orgId &&
        tab.target.assetId === assetId && (action === 'files' || tab.id || tab.opening));
      if (found) { activate(found, action === 'files' ? 1 : 0); return; }
    }
    const request = { item, action, key: 'ssh-account:' + connectionId + ':' + orgId + ':' + assetId };
    selection = request;
    $('ssh-dialog-title').textContent = action === 'files' ? '打开文件管理' : '连接 SSH';
    $('ssh-description').textContent = [item.orgName, item.name, item.address].filter(Boolean).join(' · ');
    $('ssh-open').textContent = action === 'files' ? '打开' : '连接';
    $('ssh-remember').checked = false;
    $('ssh-remember').disabled = !bridge.capabilities?.storage;
    $('ssh-open').disabled = account.disabled = true;
    account.replaceChildren(new Option('正在加载…', ''));
    const note = $('account-status');
    note.textContent = '';
    note.dataset.tone = '';
    dialog.showModal();
    try {
      const result = await invoke('accounts', { orgId, assetId });
      if (selection !== request) return;
      let saved;
      if (bridge.capabilities?.storage) {
        try { saved = await bridge.storage.get(request.key); }
        catch { note.textContent = '无法读取记住的账号，请手动选择。'; }
      }
      if (selection !== request) return;
      account.replaceChildren(new Option('选择授权账号', ''));
      for (const entry of result.items) {
        const label = entry.name || entry.id;
        account.add(new Option(entry.username && entry.username !== label ? label + ' (' + entry.username + ')' : label, entry.id));
      }
      if (result.items.some((a) => a.id === saved?.accountId)) {
        account.value = saved.accountId;
        $('ssh-remember').checked = true;
      } else if (result.items.length === 1) account.selectedIndex = 1;
      if (!result.items.length) note.textContent = '没有可用的托管 SSH 账号，可尝试原生连接页。';
      account.disabled = !result.items.length;
      $('ssh-open').disabled = !account.value;
      (account.value ? $('ssh-open') : account).focus();
    } catch (error) {
      if (selection !== request) return;
      account.replaceChildren(new Option('无法加载账号', ''));
      note.textContent = error.message;
      note.dataset.tone = 'error';
    }
  }

  function confirm() {
    if (!selection || !account.value || account.disabled) return;
    const { item, action, key } = selection;
    const accountId = account.value;
    const label = account.selectedOptions[0].textContent;
    if (bridge.capabilities?.storage) {
      const choice = $('ssh-remember').checked ? { accountId } : {};
      void bridge.storage.set(key, choice).catch(() => assets.status('账号选择未能保存。', 'error'));
    }
    dismiss();
    const tab = createTab(item, accountId, label);
    if (innerWidth < 650) assets.collapse(true);
    activate(tab, action === 'files' ? 1 : 0);
    if (action !== 'files') void connect(tab);
  }

  function createTab(item, accountId, accountName) {
    const key = 'tab-' + (++sequence);
    const target = Object.freeze({ orgId: item.orgId, assetId: item.id, accountId, tabId: key });
    const pane = $('ssh-files-template').content.firstElementChild.cloneNode(true);
    const screen = document.createElement('div');
    screen.className = 'ssh-screen';
    screen.addEventListener('contextmenu', (event) => showCopyMenu(event, tab));
    const holder = document.createElement('div');
    holder.className = 'session';
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', 'session-body');
    const duplicate = tabs.some((t) => t.target.assetId === item.id);
    button.textContent = item.name + (duplicate ? ' · ' + sequence : '');
    const description = [item.orgName, item.name, item.address, accountName].filter(Boolean).join(' · ');
    holder.title = description;
    const close = document.createElement('button');
    close.className = 'close-tab';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭 ' + button.textContent);
    holder.append(button, close);
    $('session-tabs').append(holder);
    $('screens').append(screen);
    $('ssh-files-panel').append(pane);
    const tab = { target, description, connectionId, screen, pane, holder, button, close, view: 0, message: '文件管理可独立使用。', tone: '',
      busy: false, disposed: false, opening: false, id: '', term: null, resize: null };
    const update = () => {
      tab.files?.sync(tab.busy, !tab.disposed);
      close.disabled = tab.busy;
      close.title = tab.busy ? '文件操作结束后可关闭' : '关闭标签';
      holder.toggleAttribute('data-busy', tab.busy);
    };
    tab.files = window.createJumpServerFiles({
      bridge, invoke, pane, selection: () => target, connection: () => tab.connectionId, update,
      async run(action) {
        if (tab.busy || tab.disposed) return;
        tab.busy = true;
        update();
        try { await action(); }
        finally { tab.busy = false; update(); }
      },
    });
    tabs.push(tab);
    update();
    button.addEventListener('click', () => activate(tab));
    button.addEventListener('keydown', (event) => {
      const delta = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (!delta) return;
      event.preventDefault();
      const next = tabs[(tabs.indexOf(tab) + delta + tabs.length) % tabs.length];
      activate(next);
      next.button.focus();
    });
    close.addEventListener('click', () => remove(tab));
    return tab;
  }

  function paint(tab) {
    tab.holder.dataset.state = tab.opening ? 'pending' : tab.id ? 'connected' : 'idle';
    if (tab !== active) return;
    const status = $('ssh-status');
    status.textContent = status.title = tab.message;
    status.dataset.tone = tab.tone;
    $('ssh-close').disabled = !tab.id;
    $('ssh-retry').hidden = !!tab.id || tab.opening;
    $('ssh-retry').textContent = tab.term ? '重新连接' : '打开 SSH 终端';
  }

  function activate(tab, view = tab?.view) {
    hideCopyMenu();
    $('copy-result').hidden = true;
    active = tab;
    $('ssh-welcome').hidden = !!tab;
    $('session-body').hidden = !tab;
    for (const other of tabs) {
      other.holder.toggleAttribute('data-current', tab === other);
      other.button.setAttribute('aria-selected', String(tab === other));
      other.button.tabIndex = tab === other ? 0 : -1;
      other.screen.hidden = other.pane.hidden = tab !== other;
    }
    assets.mark(tab?.target);
    if (!tab) return;
    tab.view = view;
    tab.holder.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    $('ssh-target').textContent = $('ssh-target').title = tab.description;
    for (const [i, button] of views.entries()) {
      button.setAttribute('aria-selected', String(i === view));
      button.tabIndex = i === view ? 0 : -1;
      $(button.getAttribute('aria-controls')).hidden = i !== view;
    }
    paint(tab);
    if (view === 1) void tab.files.open();
    else if (tab.id) tab.term.focus();
  }

  function disconnect(tab, message = 'SSH 已断开。', tone = '') {
    const id = tab.id;
    tab.id = '';
    tab.resize?.disconnect();
    if (tab.term) tab.term.options.disableStdin = true;
    if (id) void invoke('close', { terminalId: id }, tab.connectionId).catch(() => {});
    tab.message = message;
    tab.tone = tone;
    paint(tab);
  }

  function remove(tab) {
    const index = tabs.indexOf(tab);
    if (index === -1) return;
    tab.disposed = true;
    tabs.splice(index, 1);
    disconnect(tab);
    tab.files.reset();
    tab.term?.dispose();
    tab.holder.remove();
    tab.pane.remove();
    tab.screen.remove();
    if (active === tab) activate(tabs[index] || tabs[index - 1] || null);
  }

  const copyMenu = $('terminal-menu');
  let menuTerm, copyTimer;
  function hideCopyMenu() {
    menuTerm = null;
    copyMenu.hidden = true;
  }

  function isCurrent(tab, term) {
    return !!term && tab === active && !tab.disposed && tab.term === term && !tab.view &&
      !$('ssh-panel').hidden && !dialog.open;
  }

  async function copySelection(tab, term) {
    if (!isCurrent(tab, term) || !term.hasSelection()) return;
    const text = term.getSelection();
    const note = $('copy-result');
    try {
      if (!text || !bridge.capabilities?.clipboardWrite) throw new Error();
      await bridge.clipboard.writeText(text);
      if (!isCurrent(tab, term)) return;
      note.textContent = '已复制 ' + Array.from(text).length + ' 个字符';
      note.dataset.tone = 'success';
    } catch {
      if (!isCurrent(tab, term)) return;
      note.textContent = '复制失败，请重新选择后重试';
      note.dataset.tone = 'error';
    }
    clearTimeout(copyTimer);
    note.hidden = false;
    copyTimer = setTimeout(() => { note.hidden = true; }, 2400);
  }

  function bindClipboard(tab, term) {
    let copying = false;
    term.attachCustomKeyEventHandler((event) => {
      const key = event.key.toLowerCase();
      if (event.type === 'keyup' && key === 'c') { copying = false; return true; }
      if (event.type !== 'keydown' || !event.ctrlKey || event.altKey || event.metaKey ||
          event.isComposing || !isCurrent(tab, term)) return true;
      if (key === 'v') {
        // 只阻止 xterm 发送 0x16，保留系统的 paste 事件，由 xterm 处理换行和括号粘贴。
        event.stopPropagation();
        if (event.repeat || !tab.id) event.preventDefault();
        return false;
      }
      if (key !== 'c') return true;
      // 先同步拦截。即使复制被拒绝、按键自动重复，也不能补发中断字符。
      if (!event.repeat) copying = event.shiftKey || term.hasSelection();
      if (!copying && !event.shiftKey && !term.hasSelection()) return true;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void copySelection(tab, term);
      return false;
    });
  }

  function showCopyMenu(event, tab) {
    if (!isCurrent(tab, tab.term) || !tab.term.hasSelection()) return;
    event.preventDefault();
    menuTerm = tab.term;
    copyMenu.hidden = false;
    copyMenu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - copyMenu.offsetWidth - 4)) + 'px';
    copyMenu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - copyMenu.offsetHeight - 4)) + 'px';
  }
  $('terminal-copy').addEventListener('mousedown', (event) => event.preventDefault());
  $('terminal-copy').addEventListener('click', () => {
    if (menuTerm) void copySelection(active, menuTerm);
    hideCopyMenu();
  });
  document.addEventListener('pointerdown', (event) => { if (!copyMenu.contains(event.target)) hideCopyMenu(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hideCopyMenu(); });
  window.addEventListener('blur', hideCopyMenu);

  function dimensions(screen) {
    const measure = screen.querySelector('.xterm-screen');
    const width = measure?.clientWidth && screen.cols ? measure.clientWidth / screen.cols : 8;
    const height = measure?.clientHeight && screen.rows ? measure.clientHeight / screen.rows : 16;
    return {
      cols: Math.max(10, Math.min(500, Math.floor((screen.clientWidth - 32) / width))),
      rows: Math.max(3, Math.min(250, Math.floor((screen.clientHeight - 20) / height))),
    };
  }

  async function read(tab, id) {
    try {
      while (tab.id === id) {
        const result = await invoke('read', { terminalId: id }, tab.connectionId);
        if (tab.id !== id) return;
        if (result.closed) { disconnect(tab, 'SSH 会话已结束。'); return; }
        if (result.data) {
          const bytes = Uint8Array.from(atob(result.data), (char) => char.charCodeAt(0));
          await new Promise((resolve) => tab.term.write(bytes, resolve));
        }
      }
    } catch (error) {
      if (tab.id === id) disconnect(tab, error.message, 'error');
    }
  }

  async function connect(tab) {
    if (!tab || tab.disposed || tab.id || tab.opening) return;
    tab.opening = true;
    tab.message = '正在通过 JumpServer 连接…';
    tab.tone = '';
    paint(tab);
    try {
      const screen = tab.screen;
      tab.term?.dispose();
      screen.replaceChildren();
      const term = new window.Terminal({
        ...dimensions(screen), fontSize: 13, lineHeight: 1.2, cursorBlink: true, scrollback: 2500,
        fontFamily: 'Menlo, Consolas, monospace', theme: { background: '#141821', foreground: '#e5e9f0' },
      });
      tab.term = term;
      term.open(screen);
      bindClipboard(tab, term);
      screen.cols = term.cols;
      screen.rows = term.rows;
      const { terminalId: id } = await invoke('open', { ...tab.target, cols: term.cols, rows: term.rows }, tab.connectionId);
      if (tab.disposed) {
        void invoke('close', { terminalId: id }, tab.connectionId).catch(() => {});
        return;
      }
      tab.id = id;
      let pending = Promise.resolve();
      const send = (method, params) => {
        pending = pending.then(async () => {
          if (tab.id === id) await invoke(method, { ...params, terminalId: id }, tab.connectionId);
        }).catch((error) => {
          if (tab.id === id) disconnect(tab, error.message, 'error');
        });
      };
      tab.resize = new ResizeObserver(() => {
        if (!screen.offsetWidth || !screen.offsetHeight || tab.id !== id || tab !== active) return;
        const size = dimensions(screen);
        if (size.cols === term.cols && size.rows === term.rows) return;
        term.resize(size.cols, size.rows);
        screen.cols = term.cols;
        screen.rows = term.rows;
        send('resize', size);
      });
      tab.resize.observe(screen);
      term.onData((data) => {
        if (active !== tab || tab.view !== 0 || $('ssh-panel').hidden) return;
        for (const chunk of data.match(/[\s\S]{1,1800}/gu) || []) send('write', { data: chunk });
      });
      tab.message = '已连接';
      tab.tone = 'success';
      if (tab === active && !tab.view && !$('ssh-panel').hidden && !dialog.open) term.focus();
      void read(tab, id);
    } catch (error) {
      if (!tab.disposed) disconnect(tab, error.message, 'error');
    } finally {
      tab.opening = false;
      if (!tab.disposed) paint(tab);
    }
  }

  function switchPanel(ssh) {
    hideCopyMenu();
    $('database-panel').hidden = $('reload').hidden = ssh;
    $('ssh-panel').hidden = !ssh;
    document.body.toggleAttribute('data-ssh-workspace', ssh);
    $('show-database').setAttribute('aria-pressed', String(!ssh));
    $('show-ssh').setAttribute('aria-pressed', String(ssh));
    if (ssh && active?.id && !active.view) active.term.focus();
  }

  function reset() {
    assets.cancel();
    dismiss();
    active = null;
    for (const tab of [...tabs]) remove(tab);
    activate(null);
    connectionId = '';
  }

  $('show-database').addEventListener('click', () => switchPanel(false));
  $('show-ssh').addEventListener('click', () => switchPanel(true));
  account.addEventListener('change', () => { $('ssh-open').disabled = !account.value; });
  $('ssh-cancel').addEventListener('click', dismiss);
  dialog.addEventListener('cancel', () => { selection = null; });
  $('ssh-open').addEventListener('click', confirm);
  $('ssh-native').addEventListener('click', () => {
    const item = selection?.item;
    dismiss();
    if (item) void choose(item, 'native');
  });
  $('ssh-close').addEventListener('click', () => { if (active?.id) disconnect(active); });
  $('ssh-retry').addEventListener('click', () => connect(active));
  for (const [index, button] of views.entries()) {
    button.addEventListener('click', () => { if (active) activate(active, index); });
    button.addEventListener('keydown', (event) => {
      const next = { ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1 }[event.key];
      if (next === undefined || !active) return;
      event.preventDefault();
      activate(active, next);
      views[next].focus();
    });
  }
  window.addEventListener('pagehide', reset);
  switchPanel(true);
  void bridge.ready.then(() => {
    connectionId = bridge.context?.connectionId || '';
    bridge.onContext?.((context) => {
      const next = context && 'connectionId' in context ? context.connectionId || '' : bridge.context?.connectionId || '';
      if (next === connectionId) return;
      reset();
      connectionId = next;
      assets.collapse(false);
      switchPanel(true);
      void assets.initialize();
    });
    void assets.initialize();
  });
})();
