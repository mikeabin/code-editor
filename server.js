const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const archiver = require('archiver');

const app = express();
const PORT = process.env.PORT || 3000;
const WORKSPACE = path.join(__dirname, 'workspace');
require('fs').mkdirSync(WORKSPACE, { recursive: true });
const HIDDEN = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db']);
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif']);
const MAX_TEXT = 5 * 1024 * 1024;
const BAD_NAME = /[<>:"|?*\\\x00-\x1f]/;

app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Padveiligheid ----------
function safe(rel = '') {
  const full = path.resolve(WORKSPACE, '.' + path.sep + rel);
  if (full !== WORKSPACE && !full.startsWith(WORKSPACE + path.sep)) throw new Error('Ongeldig pad');
  return full;
}
function checkName(rel) {
  const parts = String(rel).split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '..' || HIDDEN.has(p) || BAD_NAME.test(p))) throw new Error('Ongeldige naam');
}
const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(400).json({ error: e.message }));

// ---------- Live reload (Server-Sent Events) ----------
const clients = new Set();
app.get('/__livereload', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write('retry: 1000\n\n');
  clients.add(res);
  req.on('close', () => clients.delete(res));
});
let reloadTimer;
const reloadAll = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(() => clients.forEach(c => c.write('data: reload\n\n')), 150); };
const INJECT = `<script>(function(){var e=new EventSource('/__livereload');e.onmessage=function(){location.reload()};})();</script>`;

// ---------- Bestandsboom ----------
async function readTree(dir, rel = '') {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (HIDDEN.has(e.name)) continue;
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) out.push({ name: e.name, path: r, type: 'folder', children: await readTree(path.join(dir, e.name), r) });
    else if (e.isFile()) out.push({ name: e.name, path: r, type: 'file' });
  }
  return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1));
}
app.get('/api/tree', wrap(async (req, res) => res.json(await readTree(WORKSPACE))));

// Bepaal of een bestand tekst, afbeelding of binair is
async function describe(full) {
  const st = await fs.stat(full);
  if (st.isDirectory()) throw new Error('Dit is een map');
  if (IMAGE.has(path.extname(full).toLowerCase())) return { kind: 'image', size: st.size };
  if (st.size > MAX_TEXT) return { kind: 'binary', size: st.size };
  const buf = await fs.readFile(full);
  if (buf.subarray(0, 8000).includes(0)) return { kind: 'binary', size: st.size };
  return { kind: 'text', size: st.size, content: buf.toString('utf8') };
}
app.get('/api/file', wrap(async (req, res) => res.json(await describe(safe(req.query.path)))));

app.get('/api/raw', (req, res) => {
  try {
    const rel = path.relative(WORKSPACE, safe(req.query.path));
    const opts = { root: WORKSPACE, dotfiles: 'allow' };
    if (req.query.download) return res.download(rel, path.basename(rel), opts);
    res.set('Cache-Control', 'no-store').sendFile(rel, opts, err => err && !res.headersSent && res.status(404).end());
  } catch (e) { res.status(400).send(e.message); }
});

app.put('/api/file', wrap(async (req, res) => {
  await fs.writeFile(safe(req.body.path), req.body.content ?? '');
  reloadAll();
  res.json({ ok: true });
}));

// Upload van één bestand (ook binair); de client stuurt ze na elkaar
app.post('/api/upload', express.raw({ type: () => true, limit: '100mb' }), wrap(async (req, res) => {
  const rel = String(req.query.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  checkName(rel);
  const full = safe(rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
  reloadAll();
  res.json({ ok: true });
}));

app.post('/api/create', wrap(async (req, res) => {
  const { path: p, type } = req.body;
  checkName(p);
  const full = safe(p);
  if (await fs.access(full).then(() => true, () => false)) throw new Error('Bestaat al');
  if (type === 'folder') await fs.mkdir(full, { recursive: true });
  else { await fs.mkdir(path.dirname(full), { recursive: true }); await fs.writeFile(full, ''); }
  res.json({ ok: true });
}));

app.post('/api/rename', wrap(async (req, res) => {
  checkName(req.body.to);
  await fs.rename(safe(req.body.from), safe(req.body.to));
  reloadAll();
  res.json({ ok: true });
}));

app.delete('/api/file', wrap(async (req, res) => {
  await fs.rm(safe(req.query.path), { recursive: true });
  reloadAll();
  res.json({ ok: true });
}));

app.get('/api/download', (req, res) => {
  res.attachment('project.zip');
  const zip = archiver('zip', { zlib: { level: 9 } });
  zip.on('error', e => res.destroy(e));
  zip.pipe(res);
  zip.glob('**/*', { cwd: WORKSPACE, dot: true, ignore: ['**/node_modules/**', '**/.git/**', '**/.DS_Store'] });
  zip.finalize();
});

// ---------- Preview ----------
const staticWs = express.static(WORKSPACE, { etag: false, maxAge: 0, dotfiles: 'allow' });
async function findFavicon() {
  for (const n of ['favicon.ico', 'favicon.png', 'favicon.svg', 'favicon.jpg', 'favicon.gif'])
    if (await fs.access(path.join(WORKSPACE, n)).then(() => true, () => false)) return n;
}
app.use('/preview', async (req, res, next) => {
  try {
    const rel = decodeURIComponent(req.path).replace(/^\/+/, '');
    let full = safe(rel);
    const stat = await fs.stat(full).catch(() => null);
    if (stat?.isDirectory()) full = path.join(full, 'index.html');
    if (path.extname(full).toLowerCase() === '.html') {
      let html = await fs.readFile(full, 'utf8').catch(() => null);
      if (html === null) return next();
      let extra = INJECT;
      // Pagina zonder favicon-link? Gebruik favicon.* uit de hoofdmap als die er is
      if (!/<link[^>]+rel=["'](?:shortcut )?icon["']/i.test(html)) {
        const fav = await findFavicon();
        if (fav) extra = `<link rel="icon" href="/preview/${fav}">` + extra;
      }
      html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, extra + '</body>') : html + extra;
      return res.set('Cache-Control', 'no-store').type('html').send(html);
    }
    staticWs(req, res, next);
  } catch (e) { res.status(400).send(e.message); }
});

app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
app.listen(PORT, () => console.log(`\n  Editor draait op http://localhost:${PORT}\n`));
