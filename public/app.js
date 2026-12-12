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
  tabs: [], active: null, selected: '', sel: new Set(), anchor: '', visible: [], models: {}, saved: {}, kinds: {}, langs: {} };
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

// ---------- Tabs, editor en viewer ----------
async function openFile(path) {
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
    if (!state.tabs.includes(path)) state.tabs.push(path);
    activate(path);
  } catch (e) { toast(e.message); }
}
function showViewer(path, info) {
  const v = $('#viewer'); v.innerHTML = ''; v.classList.remove('hidden');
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
function activate(path) {
  state.active = path; state.selected = path; state.sel = new Set([path]);
  const info = state.kinds[path];
  $('#welcome').classList.add('hidden');
  if (info.kind === 'text') {
    $('#viewer').classList.add('hidden'); $('#editor').classList.remove('hidden');
    editor.setModel(state.models[path]); editor.layout(); editor.focus();
    $('#st-lang').textContent = state.langs[path];
    const p = editor.getPosition(); $('#st-pos').textContent = `Rg ${p.lineNumber}, Kol ${p.column}`;
  } else {
    $('#editor').classList.add('hidden'); showViewer(path, info);
    $('#st-lang').textContent = info.kind === 'image' ? 'Afbeelding' : 'Binair bestand'; $('#st-pos').textContent = '';
  }
  $('#crumbs').textContent = path.split('/').join('  ›  ');
  renderTabs(); renderTree();
}
const isDirty = p => state.models[p] && state.models[p].getValue() !== state.saved[p];
function renderTabs() {
  const el = $('#tabs'); el.innerHTML = '';
  for (const p of state.tabs) {
    const t = document.createElement('div');
    t.className = 'tab' + (p === state.active ? ' active' : '') + (isDirty(p) ? ' dirty' : '');
    t.innerHTML = `${fileIcon(p)}<span>${esc(p.split('/').pop())}</span><span class="x" title="Sluiten"><svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7m0-7l-7 7"/></svg><i class="dot"></i></span>`;
    t.onclick = () => activate(p);
    t.onauxclick = e => { if (e.button === 1) closeTab(p); };
    t.querySelector('.x').onclick = e => { e.stopPropagation(); closeTab(p); };
    el.appendChild(t);
  }
}
function closeTab(p, force) {
  if (!force && isDirty(p) && !confirm(`${p.split('/').pop()} heeft niet-opgeslagen wijzigingen. Toch sluiten?`)) return;
  const i = state.tabs.indexOf(p); state.tabs.splice(i, 1);
  state.models[p]?.dispose(); delete state.models[p]; delete state.saved[p]; delete state.kinds[p]; delete state.langs[p];
  if (state.active === p) {
    const next = state.tabs[Math.min(i, state.tabs.length - 1)];
    if (next) activate(next);
    else {
      state.active = null; $('#welcome').classList.remove('hidden'); $('#editor').classList.add('hidden'); $('#viewer').classList.add('hidden');
      $('#crumbs').textContent = ''; $('#st-lang').textContent = ''; $('#st-pos').textContent = '';
    }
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
  const a = state.active;
  if (a && paths.includes(a) && state.kinds[a] && state.kinds[a].kind !== 'text') showViewer(a, state.kinds[a]);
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

// ---------- Monaco starten ----------
require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.45.0/min/vs' } });
require(['vs/editor/editor.main'], async () => {
  monaco = window.monaco;
  editor = monaco.editor.create($('#editor'), {
    theme: 'vs-dark', automaticLayout: true, fontSize: 14, minimap: { enabled: true },
    fontFamily: 'Consolas, "Courier New", monospace', scrollBeyondLastLine: false, tabSize: 2,
    renderWhitespace: 'selection', smoothScrolling: true, cursorSmoothCaretAnimation: 'on', bracketPairColorization: { enabled: true },
  });
  $('#editor').classList.add('hidden');
  editor.onDidChangeCursorPosition(e => $('#st-pos').textContent = `Rg ${e.position.lineNumber}, Kol ${e.position.column}`);
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => save());
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyP, openPreview);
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