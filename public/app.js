// ---------- Helpers ----------
const $ = s => document.querySelector(s);
const api = async (url, opts = {}) => {
  const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
  if (r.status === 401) { location.href = '/'; throw new Error('Sessie verlopen, log opnieuw in'); }
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'Fout');
  return d;
};
const post = (url, body, method = 'POST') => api(url, { method, body: JSON.stringify(body) });
function toast(msg, ok = false) {
  const t = $('#toast'); t.textContent = msg; t.classList.toggle('ok', ok); t.classList.add('show');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2800);
}
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const extOf = p => (p.split('.').pop() || '').toLowerCase();
const HIDDEN = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db']);
const fmtSize = b => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' KB' : (b / 1048576).toFixed(1) + ' MB';
const rawUrl = (p, extra = '') => '/api/raw?path=' + encodeURIComponent(p) + extra;

// Iconen per bestandstype: [label, kleur]
const FT = {
  html: ['&lt;&gt;', '#e44d26'], htm: ['&lt;&gt;', '#e44d26'], css: ['#', '#42a5f5'], scss: ['S', '#f06292'], less: ['L', '#4a6fa5'],
  js: ['JS', '#f1e05a'], mjs: ['JS', '#f1e05a'], jsx: ['JSX', '#61dafb'], ts: ['TS', '#3b9bd6'], tsx: ['TSX', '#3b9bd6'],
  json: ['{}', '#cbcb41'], md: ['M↓', '#6cb6ff'], txt: ['≡', '#b0b0b0'], log: ['≡', '#808080'], csv: ['▦', '#6bbf59'],
  py: ['PY', '#4b8bbe'], java: ['J', '#e76f00'], c: ['C', '#659ad2'], h: ['H', '#a074c4'], cpp: ['C++', '#659ad2'], cs: ['C#', '#68217a'],
  go: ['GO', '#00add8'], rs: ['RS', '#dea584'], php: ['PHP', '#8892bf'], rb: ['RB', '#cc342d'], sql: ['SQL', '#e38c00'],
  sh: ['$', '#89e051'], bat: ['$', '#89e051'], xml: ['&lt;&gt;', '#ff9800'], yml: ['Y', '#c678dd'], yaml: ['Y', '#c678dd'],
  toml: ['T', '#9c4221'], ini: ['⚙', '#a0a0a0'], env: ['⚙', '#e5c07b'], pdf: ['PDF', '#e44d4d'], zip: ['ZIP', '#c9a227'],
};
const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'svg']);
const IMG_SVG = '<svg class="ic" viewBox="0 0 16 16" width="14" height="14"><path d="M2.5 3h11v10h-11z M2.5 11l3.5-3.5 3 3 2-2 2.5 2.5 M10.5 6.2h.01"/></svg>';
function fileIcon(name) {
  const e = extOf(name);
  if (IMG_EXT.has(e)) return `<span class="ico" style="color:#a074c4">${IMG_SVG}</span>`;
  const [l, c] = FT[e] || ['•', '#9a9a9a'];
  return `<span class="ico" style="color:${c}">${l}</span>`;
}

// ---------- State ----------
const state = { tree: [], open: new Set(JSON.parse(localStorage.getItem('openFolders') || '[]')),
  groups: [], focus: 0, get tabs() { return [...new Set(this.groups.flatMap(g => g.tabs))]; }, get active() { return this.groups[this.focus]?.active ?? null; }, selected: '', sel: new Set(), anchor: '', visible: [], models: {}, saved: {}, kinds: {}, langs: {} };
let editor, monaco, saveTimer, previewWin = null;

// Taal bepalen via Monaco (kent honderden bestandstypes)
function langFor(path) {
  const name = path.split('/').pop(), ext = '.' + extOf(path), ls = monaco.languages.getLanguages();
  const l = ls.find(l => l.filenames?.includes(name)) || ls.find(l => l.extensions?.includes(ext));
  return l ? { id: l.id, name: l.aliases?.[0] || l.id } : { id: 'plaintext', name: 'Platte tekst' };
}

// ---------- Modal ----------
function ask(label, value = '') {
  return new Promise(res => {
    const m = $('#modal'), i = $('#modal-input');
    $('#modal-label').textContent = label; i.value = value; m.classList.remove('hidden'); i.focus();
    const dot = value.lastIndexOf('.'); i.setSelectionRange(0, dot > 0 ? dot : value.length);
    const done = v => { m.classList.add('hidden'); cleanup(); res(v); };
    const ok = () => done(i.value.trim() || null), cancel = () => done(null);
    const key = e => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') cancel(); };
    const cleanup = () => { $('#modal-ok').onclick = $('#modal-cancel').onclick = null; i.removeEventListener('keydown', key); };
    $('#modal-ok').onclick = ok; $('#modal-cancel').onclick = cancel; i.addEventListener('keydown', key);
  });
}

// ---------- Bestandsboom ----------
async function loadTree() { state.tree = await api('/api/tree'); renderTree(); }
function renderTree() {
  const root = $('#tree'); root.innerHTML = ''; state.visible = [];
  if (!state.tree.length) root.innerHTML = '<div class="empty">Nog geen bestanden. Maak er een met de knoppen hierboven of sleep bestanden hierheen.</div>';
  (function walk(nodes, depth) {
    for (const n of nodes) {
      state.visible.push(n.path);
      const row = document.createElement('div');
      row.className = 'row-item' + (state.sel.has(n.path) ? ' selected' : '') + (n.path === state.active ? ' active' : '');
      row.style.paddingLeft = 6 + depth * 12 + 'px';
      if (n.type === 'file') { row.draggable = true; row.ondragstart = e => startDrag(e, dragPaths(n.path), null); }
      const open = state.open.has(n.path);
      row.innerHTML = n.type === 'folder'
        ? `<span class="chev ${open ? 'open' : ''}">▶</span><span class="ico folder">${open ? '📂' : '📁'}</span><span class="name">${esc(n.name)}</span>`
        : `<span class="chev"></span>${fileIcon(n.name)}<span class="name">${esc(n.name)}</span>`;
      row.onclick = e => {
        // Shift: reeks selecteren, Ctrl/Cmd: één item aan- of uitzetten
        if (e.shiftKey && state.anchor) {
          const a = state.visible.indexOf(state.anchor), b = state.visible.indexOf(n.path);
          if (a >= 0 && b >= 0) { state.sel = new Set(state.visible.slice(Math.min(a, b), Math.max(a, b) + 1)); state.selected = n.path; return renderTree(); }
        }
        if (e.ctrlKey || e.metaKey) {
          state.sel.has(n.path) ? state.sel.delete(n.path) : state.sel.add(n.path);
          state.selected = n.path; state.anchor = n.path; return renderTree();
        }
        state.sel = new Set([n.path]); state.selected = n.path; state.anchor = n.path;
        if (n.type === 'folder') { open ? state.open.delete(n.path) : state.open.add(n.path); localStorage.setItem('openFolders', JSON.stringify([...state.open])); renderTree(); }
        else { renderTree(); openFile(n.path); }
      };
      row.oncontextmenu = e => {
        e.preventDefault();
        if (!state.sel.has(n.path)) state.sel = new Set([n.path]);
        state.selected = n.path; state.anchor = n.path; renderTree(); showCtx(e, n);
      };
      root.appendChild(row);
      if (n.type === 'folder' && open) walk(n.children, depth + 1);
    }
  })(state.tree, 0);
  state.sel = new Set([...state.sel].filter(p => state.visible.includes(p))); // verdwenen of ingeklapte items deselecteren
  updateSelUI();
}
$('#tree').oncontextmenu = e => { if (e.target.id === 'tree') { e.preventDefault(); state.selected = ''; state.sel = new Set(); renderTree(); showCtx(e, null); } };
$('#tree').onclick = e => { if (e.target.id === 'tree') { state.selected = ''; state.sel = new Set(); renderTree(); } };

function targetDir() {
  const s = state.selected; if (!s) return '';
  const find = nodes => { for (const n of nodes) { if (n.path === s) return n; if (n.children) { const f = find(n.children); if (f) return f; } } };
  const n = find(state.tree);
  if (!n) return '';
  return n.type === 'folder' ? n.path : n.path.split('/').slice(0, -1).join('/');
}
async function createItem(type) {
  const dir = targetDir();
  const name = await ask(type === 'file' ? 'Bestandsnaam (bijv. index.html, app.py, notes.txt)' : 'Mapnaam');
  if (!name) return;
  const p = dir ? dir + '/' + name : name;
  try {
    await post('/api/create', { path: p, type });
    if (dir) state.open.add(dir);
    await loadTree();
    if (type === 'file') openFile(p);
  } catch (e) { toast(e.message); }
}
$('#new-file').onclick = () => createItem('file');
$('#new-folder').onclick = () => createItem('folder');
$('#refresh').onclick = loadTree;

// ---------- Meerdere items selecteren en verwijderen ----------
const delBtn = document.createElement('button');
delBtn.className = 'hidden';
delBtn.id = 'del-sel';
delBtn.innerHTML = '<svg class="ic" viewBox="0 0 16 16" width="16" height="16"><path d="M3 4.5h10 M6.5 4.5V3h3v1.5 M4.5 4.5l.6 8.5h5.8l.6-8.5 M7 7v4 M9 7v4"/></svg>';
$('#sidebar-head .actions').prepend(delBtn);
delBtn.onclick = () => deleteSelected();
function updateSelUI() {
  const n = state.sel.size;
  delBtn.classList.toggle('hidden', n === 0);
  delBtn.title = n > 1 ? `${n} items verwijderen (Delete)` : 'Verwijderen (Delete)';
  $('#sidebar').classList.toggle('has-sel', n > 0);
}
async function deletePaths(paths) {
  // Staat een map én een bestand erin geselecteerd, dan volstaat het verwijderen van de map
  const top = paths.filter(p => !paths.some(q => q !== p && p.startsWith(q + '/')));
  if (!top.length) return;
  const label = top.length === 1 ? `"${top[0].split('/').pop()}"` : `${top.length} items`;
  if (!confirm(`${label} verwijderen? Dit kan niet ongedaan worden gemaakt.`)) return;
  const results = await Promise.allSettled(top.map(p => api('/api/file?path=' + encodeURIComponent(p), { method: 'DELETE' })));
  top.forEach((p, i) => { if (results[i].status === 'fulfilled') state.tabs.filter(t => t === p || t.startsWith(p + '/')).forEach(t => closeTab(t, true)); });
  const failed = results.filter(r => r.status === 'rejected').length;
  state.sel = new Set(); state.selected = '';
  await loadTree();
  failed ? toast(`${top.length - failed} verwijderd, ${failed} mislukt`) : toast(`${top.length === 1 ? '1 item' : top.length + ' items'} verwijderd`, true);
}
const deleteSelected = () => deletePaths([...state.sel]);
$('#tree').tabIndex = 0;
$('#tree').addEventListener('keydown', e => {
  if (e.key === 'Delete') { e.preventDefault(); deleteSelected(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); state.sel = new Set(state.visible); renderTree(); }
  else if (e.key === 'Escape') { state.sel = new Set(); renderTree(); }
});

// ---------- Contextmenu ----------
function showCtx(e, n) {
  const m = $('#ctx');
  let items;
  if (n && state.sel.size > 1 && state.sel.has(n.path)) items = [[`${state.sel.size} items verwijderen`, deleteSelected]];
  else {
    items = [['Nieuw bestand', () => createItem('file')], ['Nieuwe map', () => createItem('folder')]];
    if (n) {
      items.push('-');
      if (n.type === 'file') items.push(['Downloaden', () => { const a = document.createElement('a'); a.href = rawUrl(n.path, '&download=1'); a.click(); }]);
      items.push(['Naam wijzigen', () => renameItem(n)], ['Verwijderen', () => deleteItem(n)]);
    }
  }
  m.innerHTML = '';
  items.forEach(it => {
    if (it === '-') return m.appendChild(document.createElement('hr'));
    const b = document.createElement('button'); b.textContent = it[0]; b.onclick = () => { hideCtx(); it[1](); }; m.appendChild(b);
  });
  m.classList.remove('hidden');
  m.style.left = Math.min(e.clientX, innerWidth - 190) + 'px'; m.style.top = Math.min(e.clientY, innerHeight - m.offsetHeight - 6) + 'px';
}
const hideCtx = () => $('#ctx').classList.add('hidden');
addEventListener('click', hideCtx); addEventListener('blur', hideCtx);

async function renameItem(n) {
  const name = await ask('Nieuwe naam', n.name); if (!name || name === n.name) return;
  const parent = n.path.split('/').slice(0, -1).join('/');
  const to = parent ? parent + '/' + name : name;
  try {
    await post('/api/rename', { from: n.path, to });
    state.tabs.filter(t => t === n.path || t.startsWith(n.path + '/')).forEach(t => closeTab(t, true));
    await loadTree();
    if (n.type === 'file') openFile(to);
  } catch (e) { toast(e.message); }
}
const deleteItem = n => deletePaths([n.path]);

// ---------- Tabs, editor en viewer (met split view) ----------
// state.groups = de editorhelften (links/rechts); elke groep heeft eigen tabs, editor en viewer.
const MAX_GROUPS = 2;
let dnd = null; // wat er nu gesleept wordt: { paths, from: groep (tab) of null (zijbalk) }
const grp = () => state.groups[state.focus];

async function openFile(path, g = grp()) {
  try {
    if (!state.kinds[path]) {
      const info = await api('/api/file?path=' + encodeURIComponent(path));
      state.kinds[path] = info;
      if (info.kind === 'text') {
        const lang = langFor(path);
        const model = monaco.editor.createModel(info.content, lang.id);
        state.models[path] = model; state.saved[path] = info.content; state.langs[path] = lang.name;
        model.onDidChangeContent(() => { renderTabs(); if ($('#autosave').checked) { clearTimeout(saveTimer); saveTimer = setTimeout(() => save(path), 600); } });
      }
    }
    activate(path, g);
  } catch (e) { toast(e.message); }
}
function showViewer(g, path, info) {
  const v = g.viewerEl; v.innerHTML = ''; v.classList.remove('hidden');
  if (info.kind === 'image') {
    const wrap = document.createElement('div'), img = new Image(), bar = document.createElement('div');
    wrap.className = 'img-wrap'; bar.className = 'img-info';
    bar.textContent = fmtSize(info.size);
    img.onload = () => bar.textContent = `${img.naturalWidth} × ${img.naturalHeight} px · ${fmtSize(info.size)}`;
    img.onerror = () => bar.textContent = 'Afbeelding kan niet worden geladen';
    img.src = rawUrl(path, '&t=' + Date.now());
    wrap.appendChild(img); v.append(wrap, bar);
  } else {
    const box = document.createElement('div'), p = document.createElement('p'), a = document.createElement('a');
    box.className = 'nofile'; p.textContent = `${path.split('/').pop()} (${fmtSize(info.size)}) kan niet in de editor worden getoond.`;
    a.href = rawUrl(path, '&download=1'); a.textContent = 'Downloaden';
    box.append(p, a); v.appendChild(box);
  }
}
function refreshStatus(g) {
  const p = g.active, info = p && state.kinds[p];
  $('#st-lang').textContent = !info ? '' : info.kind === 'text' ? state.langs[p] : info.kind === 'image' ? 'Afbeelding' : 'Binair bestand';
  const pos = info?.kind === 'text' && g.editor.getPosition();
  $('#st-pos').textContent = pos ? `Rg ${pos.lineNumber}, Kol ${pos.column}` : '';
}
function focusGroup(g, quiet) {
  const i = state.groups.indexOf(g); if (i < 0) return;
  const changed = state.focus !== i || editor !== g.editor;
  state.focus = i; editor = g.editor;
  state.groups.forEach(x => x.el.classList.toggle('focused', x === g));
  refreshStatus(g);
  if (changed && !quiet) renderTree();
}
function activate(path, g = grp(), grab = true) {
  const info = state.kinds[path];
  if (!g.tabs.includes(path)) g.tabs.push(path);
  g.active = path;
  $('#welcome').classList.add('hidden');
  if (info.kind === 'text') {
    g.viewerEl.classList.add('hidden'); g.editorEl.classList.remove('hidden');
    g.editor.setModel(state.models[path]); g.editor.layout();
  } else { g.editorEl.classList.add('hidden'); showViewer(g, path, info); }
  g.crumbsEl.textContent = path.split('/').join('  ›  ');
  if (grab) { state.selected = path; state.sel = new Set([path]); focusGroup(g, true); if (info.kind === 'text') g.editor.focus(); }
  else if (g === grp()) refreshStatus(g);
  renderTabs(); renderTree();
}
const isDirty = p => state.models[p] && state.models[p].getValue() !== state.saved[p];
function renderTabs() {
  for (const g of state.groups) {
    g.tabsEl.innerHTML = '';
    for (const p of g.tabs) {
      const t = document.createElement('div');
      t.className = 'tab' + (p === g.active ? ' active' : '') + (isDirty(p) ? ' dirty' : '');
      t.draggable = true;
      t.innerHTML = `${fileIcon(p)}<span>${esc(p.split('/').pop())}</span><span class="x" title="Sluiten"><svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7m0-7l-7 7"/></svg><i class="dot"></i></span>`;
      t.onclick = () => activate(p, g);
      t.onauxclick = e => { if (e.button === 1) closeTab(p, false, g); };
      t.querySelector('.x').onclick = e => { e.stopPropagation(); closeTab(p, false, g); };
      t.ondragstart = e => { startDrag(e, [p], g); setTimeout(() => t.classList.add('dragging')); };
      g.tabsEl.appendChild(t);
    }
  }
}
// Sluit een tab in één groep (g), of overal als g ontbreekt (bij verwijderen of hernoemen van het bestand)
function closeTab(p, force, g) {
  const from = g ? [g] : [...state.groups];
  const elders = state.groups.some(x => !from.includes(x) && x.tabs.includes(p)); // staat het bestand ook elders open? dan gaat er niets verloren
  if (!force && !elders && isDirty(p) && !confirm(`${p.split('/').pop()} heeft niet-opgeslagen wijzigingen. Toch sluiten?`)) return;
  for (const x of from) if (x.tabs.includes(p)) removeTab(x, p);
  if (!state.tabs.includes(p)) { state.models[p]?.dispose(); delete state.models[p]; delete state.saved[p]; delete state.kinds[p]; delete state.langs[p]; }
  pruneGroups(); renderTabs(); renderTree();
}
function removeTab(g, p) {
  const i = g.tabs.indexOf(p); g.tabs.splice(i, 1);
  if (g.active !== p) return;
  const next = g.tabs[Math.min(i, g.tabs.length - 1)];
  if (next) activate(next, g, false);
  else { g.active = null; g.editorEl.classList.add('hidden'); g.viewerEl.classList.add('hidden'); g.crumbsEl.textContent = ''; if (g === grp()) refreshStatus(g); }
}
function pruneGroups() { // een lege helft verdwijnt (behalve als het de enige is)
  for (const g of [...state.groups]) if (!g.tabs.length && state.groups.length > 1) removeGroup(g);
  $('#welcome').classList.toggle('hidden', state.tabs.length > 0);
}
function moveTab(p, from, to, index = to.tabs.length) {
  if (from === to) { // alleen van volgorde veranderen
    const i = from.tabs.indexOf(p); if (i < 0) return;
    from.tabs.splice(i, 1); from.tabs.splice(Math.max(0, Math.min(index > i ? index - 1 : index, from.tabs.length)), 0, p);
    renderTabs(); return;
  }
  removeTab(from, p);
  if (!to.tabs.includes(p)) to.tabs.splice(Math.min(index, to.tabs.length), 0, p);
  activate(p, to);
}

// ----- editorhelften -----
function makeEditor(g) {
  const ed = monaco.editor.create(g.editorEl, {
    theme: 'vs-dark', automaticLayout: true, fontSize: 14, minimap: { enabled: true },
    fontFamily: 'Consolas, "Courier New", monospace', scrollBeyondLastLine: false, tabSize: 2,
    renderWhitespace: 'selection', smoothScrolling: true, cursorSmoothCaretAnimation: 'on', bracketPairColorization: { enabled: true },
    dropIntoEditor: { enabled: false }, // slepen doen wij zelf (split view)
  });
  setupHtmlTags(ed);
  ed.onDidChangeCursorPosition(e => { if (grp() === g) $('#st-pos').textContent = `Rg ${e.position.lineNumber}, Kol ${e.position.column}`; });
  ed.onDidFocusEditorText(() => focusGroup(g));
  ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => save());
  ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyP, openPreview);
  return ed;
}
function addGroup(side = 'right') {
  if (state.groups.length >= MAX_GROUPS) return state.groups[side === 'left' ? 0 : state.groups.length - 1];
  const el = document.createElement('div'); el.className = 'group';
  el.innerHTML = '<div class="g-tabs"></div><div class="g-crumbs"></div><div class="g-viewer hidden"></div><div class="g-editor"></div><div class="g-catch"></div>';
  const g = { el, tabs: [], active: null, tabsEl: el.querySelector('.g-tabs'), crumbsEl: el.querySelector('.g-crumbs'), viewerEl: el.querySelector('.g-viewer'), editorEl: el.querySelector('.g-editor'), catchEl: el.querySelector('.g-catch') };
  const keep = grp();
  if (!state.groups.length) { $('#groups').prepend(el); state.groups.push(g); }
  else if (side === 'left') { state.groups[0].el.before(el); state.groups.unshift(g); }
  else { state.groups.at(-1).el.after(el); state.groups.push(g); }
  state.focus = keep ? state.groups.indexOf(keep) : 0;
  g.editor = makeEditor(g); g.editorEl.classList.add('hidden');
  el.addEventListener('mousedown', () => { if (grp() !== g) focusGroup(g); }, true);
  wireTabBar(g); wireCatch(g); layoutGroups();
  if (!keep) focusGroup(g, true);
  return g;
}
function removeGroup(g) {
  const i = state.groups.indexOf(g); if (i < 0 || state.groups.length < 2) return;
  const keep = grp() === g ? null : grp();
  state.groups.splice(i, 1); g.editor.dispose(); g.el.remove();
  focusGroup(keep || state.groups[0]); layoutGroups();
}
function layoutGroups() { // een versleepbare scheiding tussen twee helften
  $('#groups').querySelector('.sash')?.remove();
  state.groups.forEach(g => { g.el.style.flex = ''; });
  if (state.groups.length < 2) return;
  const sash = document.createElement('div'); sash.className = 'sash'; state.groups[0].el.after(sash);
  sash.onmousedown = e => {
    e.preventDefault(); sash.classList.add('drag');
    const box = $('#groups').getBoundingClientRect();
    const move = ev => { const r = Math.min(0.85, Math.max(0.15, (ev.clientX - box.left) / box.width)); state.groups[0].el.style.flex = `${r} 1 0`; state.groups[1].el.style.flex = `${1 - r} 1 0`; };
    const up = () => { sash.classList.remove('drag'); removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
    addEventListener('mousemove', move); addEventListener('mouseup', up);
  };
}

// ----- slepen: tabs omwisselen, tabs en bestanden naar een helft, of naar de rand voor split view -----
function startDrag(e, paths, from) {
  dnd = { paths, from };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('application/x-editor-file', paths.join('\n'));
  setTimeout(() => { if (dnd) document.body.classList.add('dnd'); }); // pas na de start: anders breekt Chrome het slepen soms af
}
function endDrag() { dnd = null; document.body.classList.remove('dnd'); clearMarks(); hideOverlay(); }
document.addEventListener('dragend', endDrag);
const hideOverlay = () => $('#drop-overlay').classList.add('hidden');
function showOverlay(g, zone) { // lichtgrijze overlay op de helft (of de hele groep) waar je loslaat
  const c = g.catchEl.getBoundingClientRect(), box = $('#groups').getBoundingClientRect(), o = $('#drop-overlay');
  let left = c.left - box.left, width = c.width;
  if (zone === 'left') width = c.width / 2; else if (zone === 'right') { left += c.width / 2; width = c.width / 2; }
  Object.assign(o.style, { left: left + 'px', top: c.top - box.top + 'px', width: width + 'px', height: c.height + 'px' });
  o.classList.remove('hidden');
}
function clearMarks() { document.querySelectorAll('.drop-before, .drop-after, .drop-empty').forEach(el => el.classList.remove('drop-before', 'drop-after', 'drop-empty')); }
function wireCatch(g) {
  const zoneOf = e => {
    if (state.groups.length >= MAX_GROUPS) return 'center'; // maximaal twee helften
    const r = g.catchEl.getBoundingClientRect(), x = (e.clientX - r.left) / r.width;
    return x < 0.33 ? 'left' : x > 0.67 ? 'right' : 'center';
  };
  g.catchEl.addEventListener('dragover', e => {
    if (!dnd) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'move'; clearMarks();
    const z = zoneOf(e);
    if (z === 'center' && dnd.from === g) hideOverlay(); else showOverlay(g, z); // een tab op zijn eigen helft: niets te doen
  });
  g.catchEl.addEventListener('dragleave', hideOverlay);
  g.catchEl.addEventListener('drop', e => {
    if (!dnd) return;
    e.preventDefault(); const z = zoneOf(e), d = dnd; endDrag(); dropOn(g, z, d);
  });
}
async function dropOn(g, zone, d) {
  const target = zone === 'center' ? g : addGroup(zone);
  for (const p of d.paths) {
    if (d.from && d.from !== target) moveTab(p, d.from, target);
    else if (!d.from) await openFile(p, target);
  }
  pruneGroups(); renderTabs();
}
function wireTabBar(g) { // tabs omwisselen door ze te slepen, ook naar de tabbalk van de andere helft
  const bar = g.tabsEl;
  const indexAt = e => { const tabs = [...bar.querySelectorAll('.tab')]; const i = tabs.findIndex(t => { const r = t.getBoundingClientRect(); return e.clientX < r.left + r.width / 2; }); return i < 0 ? tabs.length : i; };
  bar.addEventListener('dragover', e => {
    if (!dnd) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'move'; hideOverlay(); clearMarks();
    const tabs = bar.querySelectorAll('.tab'), i = indexAt(e);
    if (!tabs.length) bar.classList.add('drop-empty'); else if (i < tabs.length) tabs[i].classList.add('drop-before'); else tabs[tabs.length - 1].classList.add('drop-after');
  });
  bar.addEventListener('dragleave', e => { if (!bar.contains(e.relatedTarget)) clearMarks(); });
  bar.addEventListener('drop', async e => {
    if (!dnd) return;
    e.preventDefault(); const i = indexAt(e), d = dnd; endDrag();
    for (const [k, p] of d.paths.entries()) {
      if (d.from) moveTab(p, d.from, g, i + k);
      else { await openFile(p, g); moveTab(p, g, g, i + k); }
    }
    pruneGroups(); renderTabs();
  });
}
function dragPaths(p) { // sleep je een van meerdere geselecteerde bestanden, dan gaan ze allemaal mee
  const files = new Set(); (function w(ns) { for (const n of ns) n.type === 'file' ? files.add(n.path) : w(n.children); })(state.tree);
  return state.sel.has(p) && state.sel.size > 1 ? [...state.sel].filter(x => files.has(x)) : [p];
}
async function save(path = state.active) {
  const model = state.models[path]; if (!model) return;
  const content = model.getValue();
  try {
    await post('/api/file', { path, content }, 'PUT');
    state.saved[path] = content; renderTabs();
    $('#st-left').textContent = '✓ Opgeslagen'; setTimeout(() => $('#st-left').textContent = '● Klaar', 1500);
  } catch (e) { toast(e.message); }
}

// ---------- Live preview ----------
function openPreview() {
  const a = state.active;
  const url = '/preview/' + (a && /\.html?$/i.test(a) ? a : '');
  if (previewWin && !previewWin.closed) { previewWin.location.href = url; previewWin.focus(); }
  else previewWin = window.open(url, 'live-preview');
  if (!previewWin) toast('Pop-up geblokkeerd: sta pop-ups toe voor deze site');
}
$('#btn-preview').onclick = openPreview;

// ---------- Upload (alle bestandstypes) ----------
// Open tabs verversen na een upload die ze overschreef
async function refreshOpen(paths) {
  for (const p of paths) {
    if (!state.kinds[p]) continue;
    const fresh = await api('/api/file?path=' + encodeURIComponent(p)).catch(() => null);
    if (!fresh) continue;
    state.kinds[p] = fresh;
    if (fresh.kind === 'text' && state.models[p]) { state.saved[p] = fresh.content; state.models[p].setValue(fresh.content); }
  }
  for (const g of state.groups) if (g.active && paths.includes(g.active) && state.kinds[g.active]?.kind !== 'text') showViewer(g, g.active, state.kinds[g.active]);
}
async function uploadList(list) {
  const dir = targetDir();
  const valid = list.filter(i => !i.path.split('/').some(s => HIDDEN.has(s)));
  if (!valid.length) return toast('Geen bestanden om te uploaden');
  let next = 0, done = 0, failed = 0; const ok = [];
  const worker = async () => {
    while (next < valid.length) {
      const { path, file } = valid[next++], target = dir ? dir + '/' + path : path;
      try {
        const r = await fetch('/api/upload?path=' + encodeURIComponent(target), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
        if (!r.ok) throw new Error(); ok.push(target);
      } catch { failed++; }
      $('#st-left').textContent = `Uploaden ${++done}/${valid.length}…`;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, valid.length) }, worker));
  $('#st-left').textContent = '● Klaar';
  if (dir) state.open.add(dir);
  await loadTree(); await refreshOpen(ok);
  failed ? toast(`${ok.length} geüpload, ${failed} mislukt`) : toast(`${ok.length} bestand${ok.length === 1 ? '' : 'en'} geüpload`, true);
}
const toList = files => [...files].map(f => ({ path: f.webkitRelativePath || f.name, file: f }));
$('#up-files').onclick = () => $('#in-files').click();
$('#up-folder').onclick = () => $('#in-folder').click();
$('#in-files').onchange = e => { uploadList(toList(e.target.files)); e.target.value = ''; };
// Map uploaden: alleen de inhoud, niet de gekozen map zelf
$('#in-folder').onchange = e => {
  uploadList(toList(e.target.files).map(i => ({ ...i, path: i.path.split('/').slice(1).join('/') })).filter(i => i.path));
  e.target.value = '';
};

(() => { // Slepen vanuit je bestandsbeheer
  const tree = $('#tree');
  ['dragenter', 'dragover'].forEach(ev => tree.addEventListener(ev, e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); tree.classList.add('dropping'); } }));
  tree.addEventListener('dragleave', e => { if (!tree.contains(e.relatedTarget)) tree.classList.remove('dropping'); });
  tree.addEventListener('drop', async e => {
    e.preventDefault(); tree.classList.remove('dropping');
    const entries = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    const list = [];
    const walk = async (en, prefix) => {
      if (HIDDEN.has(en.name)) return;
      if (en.isFile) list.push({ path: prefix + en.name, file: await new Promise((res, rej) => en.file(res, rej)) });
      else {
        const rd = en.createReader(); let part;
        do { part = await new Promise((res, rej) => rd.readEntries(res, rej)); for (const c of part) await walk(c, prefix + en.name + '/'); } while (part.length);
      }
    };
    for (const en of entries) await walk(en, '');
    uploadList(list);
  });
})();
addEventListener('dragover', e => e.preventDefault()); addEventListener('drop', e => e.preventDefault());

// ---------- Download als zip ----------
$('#btn-download').onclick = async () => {
  await Promise.all(state.tabs.filter(isDirty).map(p => save(p)));
  const a = document.createElement('a'); a.href = '/api/download'; a.download = 'project.zip'; a.click();
};

// ---------- Sidebar resizen ----------
(() => {
  const r = $('#resizer'), s = $('#sidebar');
  r.onmousedown = e => {
    e.preventDefault(); r.classList.add('drag');
    const move = ev => { s.style.width = Math.max(160, Math.min(600, ev.clientX - 48)) + 'px'; editor?.layout(); };
    const up = () => { r.classList.remove('drag'); removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
    addEventListener('mousemove', move); addEventListener('mouseup', up);
  };
})();

// ---------- HTML: tags automatisch afsluiten ----------
// <h + Tab/Enter geeft <h1></h1> met de cursor ertussen; zelf <div> typen zet </div> erbij.
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const VOID_MET_ATTR = new Set(['area', 'base', 'col', 'embed', 'img', 'input', 'link', 'meta', 'param', 'source', 'track']); // krijgen meestal attributen
function setupHtmlTags(ed) {
  const ins = (line, col, text, cursorCol) => ed.executeEdits('html-tags', [{ range: new monaco.Range(line, col, line, col), text }], [new monaco.Selection(line, cursorCol, line, cursorCol)]);
  ed.onDidChangeModelContent(e => {
    const m = ed.getModel();
    if (!m || m.getLanguageId() !== 'html' || e.changes.length !== 1 || e.isUndoing || e.isRedoing || e.isFlush) return;
    const ch = e.changes[0], line = ch.range.startLineNumber, col = ch.range.startColumn;
    // a) een tagnaam gekozen uit de suggesties: <h wordt <h1 (de naam is langer dan wat je typte, en staat direct achter <)
    const tagName = ch.text.length >= 2 && ch.text.length > ch.rangeLength && /^[A-Za-z][\w-]*$/.test(ch.text) && col > 1 && m.getValueInRange(new monaco.Range(line, col - 1, line, col)) === '<';
    // b) zelf een > typen aan het eind van een openingstag
    const typedGt = ch.text === '>' && ch.rangeLength === 0;
    if (!tagName && !typedGt) return;
    setTimeout(() => { // wachten tot Monaco de cursor heeft verplaatst
      const pos = ed.getPosition();
      if (ed.getModel() !== m || !pos || pos.lineNumber !== line) return;
      if (tagName) {
        const end = col + ch.text.length;
        if (pos.column !== end) return;
        if (/^\s*(\/|>|[\w:-]+\s*=)/.test(m.getLineContent(line).slice(end - 1))) return; // je past een bestaande tag aan
        const name = ch.text.toLowerCase();
        if (VOID_TAGS.has(name)) ins(line, end, VOID_MET_ATTR.has(name) ? ' >' : '>', end + 1);
        else ins(line, end, `></${ch.text}>`, end + 1);
      } else {
        if (pos.column !== col + 1) return;
        const upTo = m.getValueInRange(new monaco.Range(Math.max(1, line - 15), 1, line, pos.column));
        const mt = !upTo.endsWith('/>') && /<([A-Za-z][\w:-]*)(?:\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?>$/.exec(upTo);
        if (!mt || VOID_TAGS.has(mt[1].toLowerCase())) return;
        if (m.getLineContent(line).slice(pos.column - 1).toLowerCase().startsWith(`</${mt[1].toLowerCase()}`)) return; // is al afgesloten
        ins(line, pos.column, `</${mt[1]}>`, pos.column);
      }
    }, 0);
  });
}

// ---------- Monaco starten ----------
require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.45.0/min/vs' } });
require(['vs/editor/editor.main'], async () => {
  monaco = window.monaco;
  addGroup(); // de eerste editorhelft; een tweede ontstaat als je een bestand naar de rand sleept
  await loadTree();
});
addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); } });
addEventListener('beforeunload', e => { if (state.tabs.some(isDirty)) e.preventDefault(); });

// ---------- PWA ----------
if ('serviceWorker' in navigator) addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
let installEvt;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('#btn-install').classList.remove('hidden'); });
$('#btn-install').onclick = async () => {
  if (!installEvt) return;
  installEvt.prompt(); await installEvt.userChoice;
  installEvt = null; $('#btn-install').classList.add('hidden');
};
addEventListener('appinstalled', () => $('#btn-install').classList.add('hidden'));

// ---------- Account ----------
fetch('/api/auth/me').then(r => r.ok ? r.json() : null).then(d => { if (d) $('#user-name').textContent = d.username; }).catch(() => {});
$('#btn-logout').onclick = async () => { await fetch('/api/auth/logout', { method: 'POST' }); location.href = '/'; };

// ---------- Terminal ----------
const CMDS = ['cat', 'cd', 'clear', 'cp', 'date', 'echo', 'exit', 'find', 'git', 'grep', 'head', 'help', 'ls', 'mkdir', 'mv', 'pwd', 'python', 'python3', 'rm', 'rmdir', 'sort', 'tail', 'tee', 'touch', 'tree', 'uniq', 'wc', 'whoami'];
const HELP = `Beschikbare opdrachten:
  ls [-a] [-l] [pad]      bestanden tonen
  cd <map>                naar een map gaan (/ is je hoofdmap)
  pwd                     huidige map tonen
  mkdir [-p] <map>        map maken
  touch <bestand>         leeg bestand maken
  cat <bestand>           inhoud tonen
  head / tail [-n N] <b>  begin of einde van een bestand
  wc [-l -w -c] <bestand> regels, woorden en bytes tellen
  grep [-i -n -v -c -r] patroon [bestand...]   zoeken (patroon zoals in JavaScript)
  sort [-r -n -u]         regels sorteren
  uniq [-c -d -i]         opeenvolgende dubbele regels samenvoegen
  find [pad] [-name "*.py"] [-type f|d]        bestanden zoeken
  tee [-a] <bestand>      invoer doorgeven én naar een bestand schrijven
  git <opdracht>          git via GitHub: typ git help (login, clone, status, commit, pull ...)
  echo tekst [> bestand]  tekst tonen, of naar een bestand schrijven (>> voegt toe)
  cp [-r] van naar        kopiëren
  mv van naar             verplaatsen of hernoemen
  rm [-r] [-f] <pad>      verwijderen (rm -r * wist alles)
  rmdir <map>             lege map verwijderen
  tree [map]              mappenstructuur tonen
  python3 bestand.py      Python uitvoeren (python3 -c "code" kan ook)
  clear                   scherm leegmaken
  exit                    terminal sluiten

Combineren:
  a | b       de uitvoer van a wordt de invoer van b (ook bij python3: input() leest die)
  a < bestand een bestand als invoer geven
  a && b      b alleen als a lukt     a || b   b alleen als a mislukt     a ; b   altijd allebei
Voorbeelden:  ls | grep css     cat log.txt | sort | uniq -c     python3 spel.py < antwoorden.txt

Tab vult aan, pijltje omhoog/omlaag toont eerdere opdrachten, Ctrl+C stopt een draaiend programma.`;

const term = { cwd: '/', hist: [], hi: 0, busy: false, worker: null, cancel: null, aborted: false, secret: false };
const termOut = $('#term-out'), termIn = $('#term-in');
const promptText = () => `${$('#user-name').textContent || 'gebruiker'}@editor:${term.cwd}$ `;
const updatePrompt = () => { $('#term-prompt').textContent = promptText(); };
function termRaw(html, cls = '') {
  const d = document.createElement('div'); d.className = 't-line ' + cls; d.innerHTML = html;
  termOut.appendChild(d); $('#term-body').scrollTop = 1e9;
}
const ANSI = { 31: 't-del', 32: 't-add', 34: 't-dir', 36: 't-hunk' };
const termPrint = (text, cls = '') => text != null && termRaw(esc(String(text)).replace(/\x1b\[(31|32|34|36)m([\s\S]*?)\x1b\[0m/g, (m, n, t) => `<span class="${ANSI[n]}">${t}</span>`), cls);

function toggleTerm(show = $('#term').classList.contains('hidden')) {
  $('#term').classList.toggle('hidden', !show);
  if (show) {
    if (!termOut.childNodes.length) termPrint('Typ help voor een lijst met opdrachten.', 't-muted');
    updatePrompt(); termIn.focus();
  }
  editor?.layout();
}
$('#btn-term').onclick = () => toggleTerm();
$('#term-close').onclick = () => toggleTerm(false);
$('#term-clear').onclick = () => { termOut.innerHTML = ''; termIn.focus(); };
$('#term-body').onclick = () => { if (!String(getSelection())) termIn.focus(); };
addEventListener('keydown', e => { if (e.ctrlKey && e.code === 'Backquote') { e.preventDefault(); toggleTerm(); } });
$('#term-resize').onmousedown = e => {
  e.preventDefault();
  const t = $('#term'), y0 = e.clientY, h0 = t.offsetHeight;
  const move = ev => { t.style.height = Math.max(100, Math.min(innerHeight - 200, h0 + y0 - ev.clientY)) + 'px'; };
  const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
  addEventListener('mousemove', move); addEventListener('mouseup', up);
};

// Opdrachtregel in woorden knippen: aanhalingstekens, \ en de tekens | || < > >> && ;
function tokenize(line) {
  const out = []; let cur = '', q = false, has = false;
  const push = () => { if (has) out.push({ t: cur, q }); cur = ''; q = false; has = false; };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) { cur += line[++i]; has = true; }
    else if (c === "'" || c === '"') {
      const e = line.indexOf(c, i + 1);
      if (e < 0) throw new Error('aanhalingsteken niet afgesloten');
      cur += line.slice(i + 1, e); has = true; q = true; i = e;
    }
    else if (/\s/.test(c)) push();
    else if (c === '&' && line[i + 1] === '&') { push(); out.push({ op: '&&' }); i++; }
    else if (c === ';') { push(); out.push({ op: ';' }); }
    else if (c === '|') { push(); if (line[i + 1] === '|') { out.push({ op: '||' }); i++; } else out.push({ op: '|' }); }
    else if (c === '<') { push(); out.push({ op: '<' }); }
    else if (c === '>') { push(); const app = line[i + 1] === '>'; out.push({ op: app ? '>>' : '>' }); if (app) i++; }
    else { cur += c; has = true; }
  }
  push();
  return out;
}

// Tokens -> reeks pipelines; elke pipeline is een rij opdrachten die met | aan elkaar hangen
function parseLine(toks) {
  const pls = []; let pl = { before: null, cmds: [] }, cmd = { argv: [], redirect: null, input: null };
  const fresh = () => ({ argv: [], redirect: null, input: null });
  const target = k => { const t = toks[k]; if (!t || t.op) throw new Error(`bestandsnaam ontbreekt na ${toks[k - 1].op}`); return t.t; };
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.op === '>' || t.op === '>>') cmd.redirect = { op: t.op, target: target(++k) };
    else if (t.op === '<') cmd.input = target(++k);
    else if (t.op === '|') { if (!cmd.argv.length) throw new Error('opdracht ontbreekt voor |'); pl.cmds.push(cmd); cmd = fresh(); }
    else if (t.op) { // && || ;
      if (cmd.argv.length) pl.cmds.push(cmd); else if (pl.cmds.length) throw new Error('opdracht ontbreekt na |');
      if (pl.cmds.length) pls.push(pl);
      pl = { before: t.op, cmds: [] }; cmd = fresh();
    } else cmd.argv.push(t);
  }
  if (cmd.argv.length) pl.cmds.push(cmd); else if (pl.cmds.length) throw new Error('opdracht ontbreekt na |');
  if (pl.cmds.length) pls.push(pl);
  return pls;
}

async function runLine(line) {
  let pls;
  try { pls = parseLine(tokenize(line)); } catch (e) { return termPrint('fout: ' + e.message, 't-err'); }
  let ok = true;
  for (const pl of pls) {
    if (term.aborted) break;
    if ((pl.before === '&&' && !ok) || (pl.before === '||' && ok)) continue;
    ok = await runPipeline(pl.cmds);
  }
}

// De uitvoer van elke opdracht wordt de invoer van de volgende; alleen de laatste toont zijn uitvoer
async function runPipeline(cmds) {
  let stdin = null, ok = true;
  for (let i = 0; i < cmds.length; i++) {
    const cmd = cmds[i];
    if (cmd.input) { stdin = await readInput(cmd.input); if (stdin == null) return false; }
    const r = await execCmd(cmd, stdin, i < cmds.length - 1 || !!cmd.redirect);
    if (term.aborted) return false;
    stdin = r.out; ok = r.ok;
  }
  return ok;
}

// Pad in je eigen mappenstructuur uitrekenen ('/' is je hoofdmap)
function resolveVirtual(cwd, p) {
  const parts = p.startsWith('/') || p.startsWith('~') ? [] : cwd.split('/').filter(Boolean);
  for (const s of p.replace(/^~/, '').split('/')) { if (s === '..') parts.pop(); else if (s && s !== '.') parts.push(s); }
  return '/' + parts.join('/');
}
async function readInput(target) {
  try {
    const r = await api('/api/file?path=' + encodeURIComponent(resolveVirtual(term.cwd, target).slice(1)));
    if (r.kind !== 'text') throw new Error('geen tekstbestand');
    return r.content;
  } catch (e) { termPrint(`${target}: ${e.message.charAt(0).toLowerCase() + e.message.slice(1)}`, 't-err'); return null; }
}

// Voert één opdracht uit. piped = de uitvoer gaat naar een volgende opdracht of bestand (dan niet tonen)
async function execCmd({ argv, redirect }, stdin, piped) {
  const name = argv[0].t;
  try {
    if (name === 'git') {
      const sub = argv[1]?.t;
      if (sub === 'login') return await gitLogin(argv.length > 2);
      if (['clone', 'pull', 'push', 'diff', 'log', 'branch', 'restore'].includes(sub)) termPrint('(bezig met GitHub…)', 't-muted');
    }
    if (name === 'clear') { termOut.innerHTML = ''; return { out: '', ok: true }; }
    if (name === 'exit') { toggleTerm(false); return { out: '', ok: true }; }
    if (name === 'help' || name === 'python3' || name === 'python') {
      let out = '', ok = true;
      if (name === 'help') { out = HELP; if (!piped) termPrint(out); }
      else ({ out, ok } = await runPython(argv.slice(1).map(a => a.t), { stdin, capture: piped }));
      if (redirect) { // uitvoer van deze opdrachten laten wegschrijven door de server (cat met invoer)
        const r = await post('/api/term', { cwd: term.cwd, argv: [{ t: 'cat', q: true }], stdin: out, redirect, piped: true });
        if (r.err) { termPrint(r.err, 't-err'); ok = false; }
        if (r.changed) await afterFsChange(r.touched);
        return { out: '', ok };
      }
      return { out, ok };
    }
    const r = await post('/api/term', { cwd: term.cwd, argv, redirect, stdin, piped });
    if (r.err) termPrint(r.err, 't-err');
    if (r.cwd) { term.cwd = r.cwd; updatePrompt(); }
    if (!piped && r.out) termPrint(r.out);
    if (r.changed) await afterFsChange(r.touched);
    return { out: r.out || '', ok: r.status === 0 };
  } catch (e) { termPrint(e.message, 't-err'); return { out: '', ok: false }; }
}

// Een verborgen invoerregel (voor je GitHub-token): niet zichtbaar en niet in de geschiedenis
function askSecret(label) {
  return new Promise(resolve => {
    const el = $('#term-prompt'), old = el.textContent;
    term.secret = true; el.textContent = label; termIn.type = 'password'; termIn.value = ''; termIn.focus();
    const done = v => { termIn.removeEventListener('keydown', h); term.secret = false; termIn.type = 'text'; termIn.value = ''; el.textContent = old; resolve(v); };
    const h = e => {
      if (e.key === 'Enter') { e.preventDefault(); done(termIn.value.trim()); }
      else if (e.key === 'Escape' || (e.ctrlKey && e.key.toLowerCase() === 'c')) { e.preventDefault(); done(null); }
    };
    termIn.addEventListener('keydown', h);
  });
}
async function gitLogin(hasArgs) {
  if (hasArgs) {
    term.hist.pop(); term.hi = term.hist.length;
    termPrint('Typ alleen git login (zonder token erachter): je token wordt dan verborgen ingevoerd.', 't-err');
    return { out: '', ok: false };
  }
  termPrint('Maak een token op github.com > Settings > Developer settings > Fine-grained tokens (recht: Contents = Read and write).', 't-muted');
  const token = await askSecret('GitHub-token (verborgen): ');
  if (!token) { termPrint('geannuleerd', 't-muted'); return { out: '', ok: false }; }
  const r = await post('/api/git/login', { token });
  termPrint(`Ingelogd bij GitHub als ${r.login}. Het token blijft alleen in het geheugen van de server, tot je git logout typt of uitlogt.`);
  return { out: '', ok: true };
}

// Na een opdracht die bestanden wijzigt: boom verversen, verdwenen bestanden sluiten, open bestanden herladen
async function afterFsChange(touched = []) {
  await loadTree();
  const files = new Set();
  (function w(ns) { for (const n of ns) n.type === 'file' ? files.add(n.path) : w(n.children); })(state.tree);
  state.tabs.filter(p => !files.has(p)).forEach(p => closeTab(p, true));
  await refreshOpen(touched.filter(p => state.kinds[p]));
}

// Python draait in je browser (Pyodide in een Worker), niet op de server
async function runPython(args, { stdin = null, capture = false } = {}) {
  if (!args.length) { termPrint('gebruik: python3 bestand.py [argumenten]   of   python3 -c "code"   (python3 --version)', 't-muted'); return { out: '', ok: true }; }
  const r = await fetch('/api/bundle');
  if (!r.ok) throw new Error('python3: kan het project niet ophalen');
  const zip = await r.arrayBuffer();
  const w = (term.worker ||= new Worker('/pyworker.js')), buf = [];
  return new Promise(resolve => {
    const end = ok => { term.cancel = null; resolve({ out: buf.join('\n'), ok }); };
    term.cancel = () => { term.aborted = true; w.terminate(); term.worker = null; termPrint('^C', 't-err'); end(false); };
    w.onmessage = async ({ data: m }) => {
      if (m.type === 'out') capture ? buf.push(m.text) : termPrint(m.text);
      else if (m.type === 'err') termPrint(m.text, 't-err');
      else if (m.type === 'status') termPrint(m.text, 't-muted');
      else if (m.type === 'done') { await syncBack(m); end(!m.failed); }
    };
    w.onerror = e => { termPrint('python3: ' + (e.message || 'fout in de Python-worker'), 't-err'); w.terminate(); term.worker = null; end(false); };
    w.postMessage({ type: 'run', args, cwd: term.cwd, zip, stdin }, [zip]);
  });
}
// Bestanden die Python heeft gemaakt, gewijzigd of verwijderd terugzetten in je map
async function syncBack({ changed = [], deleted = [] }) {
  const paths = [];
  for (const f of changed) {
    const r = await fetch('/api/upload?path=' + encodeURIComponent(f.path), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f.data });
    if (r.ok) paths.push(f.path);
  }
  for (const p of deleted) await fetch('/api/file?path=' + encodeURIComponent(p), { method: 'DELETE' });
  const n = paths.length + deleted.length;
  if (n) { termPrint(`(${n} bestand${n === 1 ? '' : 'en'} bijgewerkt)`, 't-muted'); await afterFsChange(paths); }
}

// Tab-aanvulling
async function complete() {
  const pos = termIn.selectionStart, head = termIn.value.slice(0, pos), word = head.match(/\S*$/)[0];
  const isCmd = head.slice(0, head.length - word.length).trim() === '';
  let cands, dirPart = '';
  if (isCmd) cands = CMDS.filter(c => c.startsWith(word));
  else {
    try { const r = await api(`/api/complete?cwd=${encodeURIComponent(term.cwd)}&p=${encodeURIComponent(word)}`); cands = r.matches; dirPart = r.dirPart; } catch { return; }
  }
  if (!cands.length) return;
  const base = word.slice(dirPart.length);
  let common = cands.reduce((a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return a.slice(0, i); });
  if (cands.length > 1 && common.length <= base.length) { termPrint(cands.map(c => c.endsWith('/') ? `\x1b[34m${c}\x1b[0m` : c).join('  ')); return; }
  if (cands.length === 1 && !common.endsWith('/')) common += ' ';
  const ins = dirPart + common.replace(/ (?!$)/g, '\\ ');
  termIn.value = termIn.value.slice(0, pos - word.length) + ins + termIn.value.slice(pos);
  const np = pos - word.length + ins.length; termIn.setSelectionRange(np, np);
}

async function submit(line) {
  if (term.busy) return;
  termRaw(`<span class="t-prompt">${esc(promptText())}</span>${esc(line)}`);
  if (!line.trim()) return;
  term.hist.push(line); term.hi = term.hist.length;
  term.busy = true; term.aborted = false;
  try { await runLine(line); } catch (e) { termPrint(e.message, 't-err'); }
  term.busy = false; updatePrompt();
}
termIn.addEventListener('keydown', e => {
  if (term.secret) return;
  if (e.key === 'Enter') { const line = termIn.value; termIn.value = ''; submit(line); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); if (term.hi > 0) termIn.value = term.hist[--term.hi]; }
  else if (e.key === 'ArrowDown') { e.preventDefault(); term.hi = Math.min(term.hi + 1, term.hist.length); termIn.value = term.hist[term.hi] || ''; }
  else if (e.key === 'Tab') { e.preventDefault(); complete(); }
  else if (e.ctrlKey && e.key.toLowerCase() === 'c' && term.busy && term.cancel) { e.preventDefault(); term.cancel(); }
  else if (e.ctrlKey && e.key.toLowerCase() === 'l') { e.preventDefault(); termOut.innerHTML = ''; }
});

// ---------- Git leegmaken ----------
$('#btn-git-reset').onclick = async () => {
  if (!confirm('Git leegmaken?\n\nDe git-gegevens van al je mappen worden gewist: klaargezette wijzigingen en commits die je nog niet hebt gepusht gaan verloren. Je bestanden blijven staan. Daarna kun je een andere repo klonen.')) return;
  try {
    const r = await post('/api/git/reset', {});
    toast(r.count ? `Git leeggemaakt (${r.count} repo${r.count === 1 ? '' : "'s"})` : 'Er stond geen git-repo in je mappen', true);
  } catch (e) { toast(e.message); }
};
