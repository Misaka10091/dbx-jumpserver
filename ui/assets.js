// JumpServer 的目录 key 与资产 UUID 是两种不同的标识。
window.createJumpServerAssets = function ({ bridge, invoke, choose, connection }) {
  const $ = (id) => document.getElementById(id);
  const org = $('ssh-org');
  const search = $('ssh-search');
  const menu = $('asset-menu');
  const tree = $('asset-tree');
  const typeTree = $('type-tree');
  const scroll = $('asset-scroll');
  const side = $('asset-side');
  let generation = 0, queryId = 0, typeId = 0, timer;
  let normal = null, savedScroll = 0, searching = false, current = null;
  const expanded = new Map();

  function status(message, tone = '') {
    const note = $('asset-status');
    note.textContent = note.title = message;
    note.dataset.tone = tone;
  }

  function icon(kind) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', kind);
    use.setAttribute('href', '#i-' + kind);
    svg.append(use);
    return svg;
  }

  function mark(target) {
    current = target;
    for (const row of scroll.querySelectorAll('[data-asset]')) {
      row.toggleAttribute('data-active', current?.orgId === org.value && row.dataset.asset === current.assetId);
    }
  }

  function hideMenu() {
    menu.hidden = true;
    menu.replaceChildren();
  }

  function showMenu(event, item, row) {
    event.preventDefault();
    hideMenu();
    if (item.disabled) return;
    function add(label, action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      button.textContent = label;
      button.addEventListener('click', () => { hideMenu(); choose(item, action); });
      menu.append(button);
    }
    if (item.kind === 'ssh' || item.kind === 'other') {
      add('新建 SSH 标签', 'new');
      add('文件管理', 'files');
    }
    if (item.kind === 'database') add('获取数据库凭证', 'credentials');
    add('在内置浏览器打开', 'embedded');
    add('在新标签页打开', 'new-web');
    add('使用 Google Chrome 打开', 'chrome');
    add('使用系统默认浏览器打开', 'external');
    menu.hidden = false;
    const rect = row.getBoundingClientRect();
    menu.style.left = Math.max(0, Math.min(event.clientX || rect.left, innerWidth - menu.offsetWidth - 6)) + 'px';
    menu.style.top = Math.max(0, Math.min(event.clientY || rect.bottom, innerHeight - menu.offsetHeight - 6)) + 'px';
    menu.firstElementChild.focus();
  }

  // 折叠的目录只保留数据，展开时才创建子节点。
  function render(container, data, flat = false) {
    const folders = new Set(data.items.filter((item) => item.kind === 'folder').map((item) => item.id));
    const groups = new Map();
    for (const item of data.items) {
      const parent = !flat && folders.has(item.parent) && item.parent !== item.id ? item.parent : '';
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push(item);
    }
    function branch(parent, dest) {
      const fragment = document.createDocumentFragment();
      const rows = groups.get(parent) || [];
      if (!rows.length) {
        const empty = document.createElement('p');
        empty.className = 'tree-empty';
        empty.textContent = parent ? '空文件夹' : '没有匹配的资产';
        fragment.append(empty);
      }
      for (const item of rows) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'asset-row';
        const name = document.createElement('span');
        name.textContent = item.name;
        row.title = [item.name, item.address, item.platform, item.disabled ? '已停用' : ''].filter(Boolean).join(' · ');
        fragment.append(row);
        if (item.kind === 'folder') {
          const key = container.id + '/' + item.id;
          const children = document.createElement('div');
          children.className = 'tree-children';
          fragment.append(children);
          const setOpen = (open) => {
            row.setAttribute('aria-expanded', String(open));
            row.replaceChildren(icon('arrow'), icon(open ? 'open' : 'folder'), name);
            children.hidden = !open;
            if (open && !children.childElementCount) branch(item.id, children);
          };
          setOpen(expanded.get(key) ?? (!!item.open && groups.has(item.id)));
          row.addEventListener('click', () => {
            expanded.set(key, children.hidden);
            setOpen(children.hidden);
          });
        } else {
          row.dataset.asset = item.id;
          row.dataset.kind = item.kind;
          row.toggleAttribute('data-active', current?.orgId === org.value && item.id === current.assetId);
          row.disabled = item.disabled;
          row.append(icon(item.kind), name);
          if (item.kind !== 'ssh') row.append(icon('other'));
          const asset = { ...item, orgId: org.value, orgName: org.selectedOptions[0]?.textContent, connectionId: connection() };
          row.addEventListener('click', () => choose(asset, item.kind === 'ssh' ? 'select' : 'native'));
          row.addEventListener('contextmenu', (event) => showMenu(event, asset, row));
        }
      }
      dest.replaceChildren(fragment);
    }
    branch('', container);
  }

  function expandSection(button, panel, open) {
    button.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
  }

  async function loadTypes() {
    const request = ++typeId;
    typeTree.textContent = '加载中…';
    try {
      const data = await invoke('types', { orgId: org.value });
      if (request === typeId) render(typeTree, data);
    } catch (error) {
      if (request === typeId) {
        typeTree.replaceChildren();
        expandSection($('asset-types'), typeTree, false);
        status(error.message, 'error');
      }
    }
  }

  async function load(refresh = false) {
    clearTimeout(timer);
    hideMenu();
    const request = ++queryId;
    const keyword = search.value.trim();
    const orgId = org.value;
    if (!orgId) return;
    if (!!keyword !== searching) {
      if (keyword) savedScroll = scroll.scrollTop;
      searching = !!keyword;
    }
    if (refresh) {
      if (!keyword) savedScroll = scroll.scrollTop;
      normal = null;
      typeId++;
      typeTree.replaceChildren();
    }
    $('asset-mine').querySelector('span').textContent = keyword ? '搜索结果' : '我的资产';
    $('asset-types').hidden = !!keyword;
    typeTree.hidden = !!keyword || $('asset-types').getAttribute('aria-expanded') !== 'true';
    if (!typeTree.hidden && !typeTree.hasChildNodes()) void loadTypes();
    expandSection($('asset-mine'), tree, true);
    tree.replaceChildren();
    $('asset-count').textContent = '';
    status(keyword ? '正在搜索全部授权资产…' : '正在加载资产…');
    try {
      const data = keyword ? await invoke('search', { orgId, search: keyword }) : normal || await invoke('tree', { orgId });
      if (request !== queryId) return;
      if (!keyword) normal = data;
      render(tree, data, !!keyword);
      const count = new Set(data.items.filter((item) => item.kind !== 'folder').map((item) => item.id)).size;
      $('asset-count').textContent = count;
      scroll.scrollTop = keyword ? 0 : savedScroll;
      status(data.flat ? '当前服务没有目录接口，已显示授权列表。' : data.limited ? '最多显示 999 个结果，请缩小搜索范围。' : '');
    } catch (error) {
      if (request === queryId) status(error.message, 'error');
    }
  }

  function changeOrg() {
    queryId++;
    typeId++;
    clearTimeout(timer);
    hideMenu();
    expanded.clear();
    savedScroll = 0;
    normal = null;
    searching = false;
    $('asset-count').textContent = '';
    expandSection($('asset-types'), typeTree, false);
    tree.replaceChildren();
    typeTree.replaceChildren();
    search.disabled = $('ssh-find').disabled = $('asset-types').disabled = !org.value;
    if (org.value) void load();
    else status('请选择组织');
  }

  async function initialize() {
    const start = ++generation;
    org.replaceChildren(new Option('选择组织', ''));
    search.value = '';
    changeOrg();
    const id = connection();
    if (!id) { status('请先在 DBX 连接 JumpServer。', 'error'); return; }
    status('正在加载组织…');
    try {
      const profile = await (window.jumpServerDatabase?.profile(id) ?? bridge.invoke('jumpserver/profile', { connectionId: id }, { timeoutMs: 120000 }));
      if (start !== generation) return;
      for (const item of profile.organizations) org.add(new Option(item.name || item.id, item.id));
      if (org.options.length === 2) org.selectedIndex = 1;
      search.value = String(profile.sshAssetSearch || '').trim();
      changeOrg();
      if (org.options.length === 1) status('没有可用组织，请检查 JumpServer 授权。', 'error');
    } catch (error) {
      if (start === generation) status(error.message, 'error');
    }
  }

  org.addEventListener('change', changeOrg);
  search.addEventListener('input', () => {
    queryId++;
    clearTimeout(timer);
    if (!search.value.trim()) void load();
    else timer = setTimeout(load, 280);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) void load();
    if (e.key === 'Escape') { e.preventDefault(); search.value = ''; void load(); }
  });
  $('ssh-find').addEventListener('click', () => load());
  $('asset-refresh').addEventListener('click', () => org.value ? load(true) : initialize());
  $('asset-mine').addEventListener('click', () => expandSection($('asset-mine'), tree, tree.hidden));
  $('asset-types').addEventListener('click', () => {
    expandSection($('asset-types'), typeTree, typeTree.hidden);
    if (!typeTree.hidden && !typeTree.hasChildNodes()) void loadTypes();
  });
  document.addEventListener('pointerdown', (event) => { if (!menu.contains(event.target)) hideMenu(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hideMenu(); });
  scroll.addEventListener('scroll', hideMenu);
  window.addEventListener('blur', hideMenu);
  const splitter = $('splitter');
  function width(px) {
    const size = Math.max(180, Math.min(540, px, innerWidth - 270));
    side.style.setProperty('--sidebar-size', size + 'px');
    splitter.setAttribute('aria-valuenow', String(Math.round(size)));
  }
  function collapse(hide) {
    side.hidden = splitter.hidden = hide;
    $('toggle-assets').setAttribute('aria-expanded', String(!hide));
    hideMenu();
  }
  $('toggle-assets').addEventListener('click', () => collapse(!side.hidden));
  splitter.addEventListener('pointerdown', (e) => splitter.setPointerCapture(e.pointerId));
  splitter.addEventListener('pointermove', (e) => {
    if (splitter.hasPointerCapture(e.pointerId)) width(e.clientX - side.getBoundingClientRect().left);
  });
  splitter.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') width(side.offsetWidth + (e.key === 'ArrowLeft' ? -16 : 16));
  });
  function cancel() {
    generation++;
    queryId++;
    typeId++;
    clearTimeout(timer);
    hideMenu();
  }
  return { initialize, mark, status, collapse, cancel };
};
