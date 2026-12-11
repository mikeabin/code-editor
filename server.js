const express = require('express');
const fs = require('fs/promises');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const WORKSPACE = path.join(__dirname, 'workspace');
const ALLOWED = new Set(['.html', '.css', '.js']);

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Veilig pad binnen de workspace
function safe(rel = '') {
  const full = path.resolve(WORKSPACE, '.' + path.sep + rel);
  if (full !== WORKSPACE && !full.startsWith(WORKSPACE + path.sep)) throw new Error('Ongeldig pad');
  return full;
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
const reloadAll = () => clients.forEach(c => c.write('data: reload\n\n'));

const INJECT = `<script>(function(){var e=new EventSource('/__livereload');e.onmessage=function(){location.reload()};})();</script>`;

// ---------- Bestandsboom ----------
async function readTree(dir, rel = '') {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) out.push({ name: e.name, path: r, type: 'folder', children: await readTree(path.join(dir, e.name), r) });
    else if (ALLOWED.has(path.extname(e.name).toLowerCase())) out.push({ name: e.name, path: r, type: 'file' });
  }
  return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1));
}

app.get('/api/tree', wrap(async (req, res) => res.json(await readTree(WORKSPACE))));

app.get('/api/file', wrap(async (req, res) => {
  res.json({ content: await fs.readFile(safe(req.query.path), 'utf8') });
}));

app.put('/api/file', wrap(async (req, res) => {
  await fs.writeFile(safe(req.body.path), req.body.content ?? '');
  reloadAll();
  res.json({ ok: true });
}));

app.post('/api/create', wrap(async (req, res) => {
  const { path: p, type } = req.body;
  if (type === 'file' && !ALLOWED.has(path.extname(p).toLowerCase())) throw new Error('Alleen .html, .css en .js bestanden');
  const full = safe(p);
  try { await fs.access(full); throw new Error('Bestaat al'); } catch (e) { if (e.message === 'Bestaat al') throw e; }
  if (type === 'folder') await fs.mkdir(full, { recursive: true });
  else { await fs.mkdir(path.dirname(full), { recursive: true }); await fs.writeFile(full, ''); }
  res.json({ ok: true });
}));

app.post('/api/rename', wrap(async (req, res) => {
  const { from, to } = req.body;
  await fs.rename(safe(from), safe(to));
  reloadAll();
  res.json({ ok: true });
}));

app.delete('/api/file', wrap(async (req, res) => {
  await fs.rm(safe(req.query.path), { recursive: true });
  reloadAll();
  res.json({ ok: true });
}));

// ---------- Preview ----------
app.use('/preview', async (req, res, next) => {
  try {
    let rel = decodeURIComponent(req.path).replace(/^\/+/, '');
    let full = safe(rel);
    const stat = await fs.stat(full).catch(() => null);
    if (stat?.isDirectory()) full = path.join(full, 'index.html');
    if (path.extname(full).toLowerCase() === '.html') {
      let html = await fs.readFile(full, 'utf8').catch(() => null);
      if (html === null) return next();
      html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, INJECT + '</body>') : html + INJECT;
      return res.set('Cache-Control', 'no-store').type('html').send(html);
    }
    express.static(WORKSPACE, { etag: false, maxAge: 0 })(req, res, next);
  } catch (e) { res.status(400).send(e.message); }
});

app.listen(PORT, () => console.log(`\n  Editor draait op http://localhost:${PORT}\n`));
