// ---------- Helpers ----------
const $ = s => document.querySelector(s);
const api = async (url, opts = {}) => {
  const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'Fout');
  return d;
};
const post = (url, body, method = 'POST') => api(url, { method, body: JSON.stringify(body) });
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2800); }
const extOf = p => (p.split('.').pop() || '').toLowerCase();
const LANG = { html: 'html', css: 'css', js: 'javascript' };
const ICON = { html: '&lt;&gt;', css: '#', js: 'JS' };

// ---------- State ----------
const state = { tree: [], open: new Set(JSON.parse(localStorage.getItem('openFolders') || '[]')),
  tabs: [], active: null, selected: '', models: {}, saved: {} };
let editor, monaco, saveTimer, previewWin = null;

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
  const root = $('#tree'); root.innerHTML = '';
  if (!state.tree.length) root.innerHTML = '<div class="empty">Nog geen bestanden. Maak er een met de knoppen hierboven.</div>';
  (function walk(nodes, depth) {
    for (const n of nodes) {
      const row = document.createElement('div');
      row.className = 'row-item' + (n.path === state.selected ? ' selected' : '') + (n.path === state.active ? ' active' : '');
      row.style.paddingLeft = 6 + depth * 12 + 'px';
      row.dataset.path = n.path; row.dataset.type = n.type;
      const open = state.open.has(n.path);
      row.innerHTML = n.type === 'folder'
        ? `<span class="chev ${open ? 'open' : ''}">▶</span><span class="ico folder">${open ? '📂' : '📁'}</span><span class="name">${n.name}</span>`
        : `<span class="chev"></span><span class="ico ${extOf(n.name)}">${ICON[extOf(n.name)] || ''}</span><span class="name">${n.name}</span>`;
      row.onclick = () => {
        state.selected = n.path;
        if (n.type === 'folder') { open ? state.open.delete(n.path) : state.open.add(n.path); localStorage.setItem('openFolders', JSON.stringify([...state.open])); renderTree(); }
        else openFile(n.path);
      };
      row.oncontextmenu = e => { e.preventDefault(); state.selected = n.path; renderTree(); showCtx(e, n); };
      root.appendChild(row);
      if (n.type === 'folder' && open) walk(n.children, depth + 1);
    }
  })(state.tree, 0);
}
$('#tree').oncontextmenu = e => { if (e.target.id === 'tree') { e.preventDefault(); state.selected = ''; renderTree(); showCtx(e, null); } };

// Doelmap voor nieuwe items
function targetDir() {
  const s = state.selected; if (!s) return '';
  const find = (nodes) => { for (const n of nodes) { if (n.path === s) return n; if (n.children) { const f = find(n.children); if (f) return f; } } };
  const n = find(state.tree);
  if (!n) return '';
  return n.type === 'folder' ? n.path : n.path.split('/').slice(0, -1).join('/');
}
async function createItem(type) {
  const dir = targetDir();
  const name = await ask(type === 'file' ? 'Bestandsnaam (.html, .css of .js)' : 'Mapnaam');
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

// ---------- Contextmenu ----------
function showCtx(e, n) {
  const m = $('#ctx');
  const items = [['Nieuw bestand', () => createItem('file')], ['Nieuwe map', () => createItem('folder')]];
  if (n) items.push('-', ['Naam wijzigen', () => renameItem(n)], ['Verwijderen', () => deleteItem(n)]);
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
    // Tabs bijwerken
    state.tabs.filter(t => t === n.path || t.startsWith(n.path + '/')).forEach(t => closeTab(t, true));
    await loadTree();
    if (n.type === 'file') openFile(to);
  } catch (e) { toast(e.message); }
}
async function deleteItem(n) {
  if (!(await ask(`Typ "ja" om ${n.name} te verwijderen`))?.toLowerCase().startsWith('j')) return;
  try {
    await api('/api/file?path=' + encodeURIComponent(n.path), { method: 'DELETE' });
    state.tabs.filter(t => t === n.path || t.startsWith(n.path + '/')).forEach(t => closeTab(t, true));
    await loadTree();
  } catch (e) { toast(e.message); }
}

// ---------- Tabs & editor ----------
async function openFile(path) {
  if (!state.models[path]) {
    const { content } = await api('/api/file?path=' + encodeURIComponent(path));
    const model = monaco.editor.createModel(content, LANG[extOf(path)] || 'plaintext');
    state.models[path] = model; state.saved[path] = content;
    model.onDidChangeContent(() => { renderTabs(); if ($('#autosave').checked) { clearTimeout(saveTimer); saveTimer = setTimeout(() => save(path), 600); } });
  }
  if (!state.tabs.includes(path)) state.tabs.push(path);
  activate(path);
}
function activate(path) {
  state.active = path; state.selected = path;
  editor.setModel(state.models[path]);
  $('#welcome').classList.add('hidden'); $('#editor').style.visibility = 'visible';
  $('#crumbs').textContent = path.split('/').join('  ›  ');
  $('#st-lang').textContent = (LANG[extOf(path)] || '').toUpperCase().replace('JAVASCRIPT', 'JavaScript');
  renderTabs(); renderTree(); editor.focus();
}
const isDirty = p => state.models[p] && state.models[p].getValue() !== state.saved[p];
function renderTabs() {
  const el = $('#tabs'); el.innerHTML = '';
  for (const p of state.tabs) {
    const t = document.createElement('div');
    t.className = 'tab' + (p === state.active ? ' active' : '') + (isDirty(p) ? ' dirty' : '');
    t.innerHTML = `<span class="ico ${extOf(p)}" style="font-size:10px;font-weight:700">${ICON[extOf(p)]}</span><span>${p.split('/').pop()}</span><span class="x" title="Sluiten"><svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7m0-7l-7 7"/></svg><i class="dot"></i></span>`;
    t.onclick = () => activate(p);
    t.onauxclick = e => { if (e.button === 1) closeTab(p); };
    t.querySelector('.x').onclick = e => { e.stopPropagation(); closeTab(p); };
    el.appendChild(t);
  }
}
function closeTab(p, force) {
  if (!force && isDirty(p) && !confirm(`${p.split('/').pop()} heeft niet-opgeslagen wijzigingen. Toch sluiten?`)) return;
  const i = state.tabs.indexOf(p); state.tabs.splice(i, 1);
  state.models[p]?.dispose(); delete state.models[p]; delete state.saved[p];
  if (state.active === p) {
    const next = state.tabs[Math.min(i, state.tabs.length - 1)];
    if (next) activate(next); else { state.active = null; $('#welcome').classList.remove('hidden'); $('#editor').style.visibility = 'hidden'; $('#crumbs').textContent = ''; $('#st-lang').textContent = ''; $('#st-pos').textContent = ''; }
  }
  renderTabs(); renderTree();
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
  const active = state.active;
  const url = '/preview/' + (active && extOf(active) === 'html' ? active : '');
  if (previewWin && !previewWin.closed) { previewWin.location.href = url; previewWin.focus(); }
  else previewWin = window.open(url, 'live-preview');
  if (!previewWin) toast('Pop-up geblokkeerd: sta pop-ups toe voor deze site');
}
$('#btn-preview').onclick = openPreview;

// ---------- Upload ----------
const OK_EXT = new Set(['html', 'css', 'js']);
async function uploadList(list) {
  const dir = targetDir();
  const valid = list.filter(i => OK_EXT.has(extOf(i.path)) && !i.path.split('/').some(s => s.startsWith('.') || s === 'node_modules'));
  const skipped = list.length - valid.length;
  if (!valid.length) return toast(`Geen .html, .css of .js bestanden gevonden${skipped ? ` (${skipped} overgeslagen)` : ''}`);
  let saved = 0, batch = [], size = 0;
  const flush = async () => {
    if (!batch.length) return;
    const r = await post('/api/upload', { files: batch });
    saved += r.saved;
    for (const p of r.paths) { const m = state.models[p]; if (m) { const c = batch.find(f => f.path === p).content; state.saved[p] = c; m.setValue(c); } }
    batch = []; size = 0;
  };
  try {
    for (const { path, file } of valid) {
      const content = await file.text();
      batch.push({ path: dir ? dir + '/' + path : path, content }); size += content.length;
      if (size > 8e6) await flush();
    }
    await flush();
    if (dir) state.open.add(dir);
    await loadTree();
    toast(`${saved} bestand${saved === 1 ? '' : 'en'} geüpload${skipped ? `, ${skipped} overgeslagen (alleen html/css/js)` : ''}`);
    $('#toast').style.borderLeftColor = '#3fb950';
  } catch (e) { $('#toast').style.borderLeftColor = ''; toast(e.message); }
}
const toList = files => [...files].map(f => ({ path: f.webkitRelativePath || f.name, file: f }));
$('#up-files').onclick = () => $('#in-files').click();
$('#up-folder').onclick = () => $('#in-folder').click();
for (const id of ['#in-files', '#in-folder']) $(id).onchange = e => { uploadList(toList(e.target.files)); e.target.value = ''; };

// Slepen vanuit je bestandsbeheer (bestanden en mappen)
(() => {
  const tree = $('#tree');
  ['dragenter', 'dragover'].forEach(ev => tree.addEventListener(ev, e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); tree.classList.add('dropping'); } }));
  tree.addEventListener('dragleave', e => { if (!tree.contains(e.relatedTarget)) tree.classList.remove('dropping'); });
  tree.addEventListener('drop', async e => {
    e.preventDefault(); tree.classList.remove('dropping');
    const entries = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    const list = [];
    const walk = async (en, prefix) => {
      if (en.name.startsWith('.') || en.name === 'node_modules') return;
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

// ---------- Monaco starten ----------
require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.45.0/min/vs' } });
require(['vs/editor/editor.main'], async () => {
  monaco = window.monaco;
  editor = monaco.editor.create($('#editor'), {
    theme: 'vs-dark', automaticLayout: true, fontSize: 14, minimap: { enabled: true },
    fontFamily: 'Consolas, "Courier New", monospace', scrollBeyondLastLine: false, tabSize: 2,
    renderWhitespace: 'selection', smoothScrolling: true, cursorSmoothCaretAnimation: 'on', bracketPairColorization: { enabled: true },
  });
  $('#editor').style.visibility = 'hidden';
  editor.onDidChangeCursorPosition(e => $('#st-pos').textContent = `Rg ${e.position.lineNumber}, Kol ${e.position.column}`);
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => save());
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyP, openPreview);
  await loadTree();
});
addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); } });
addEventListener('beforeunload', e => { if (state.tabs.some(isDirty)) e.preventDefault(); });
