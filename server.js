const express = require('express');
const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const archiver = require('archiver');

const app = express();
app.set('trust proxy', 1); // nodig achter de proxy van Render (https)
const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const DATA = path.join(__dirname, 'data');
const WS_ROOT = path.join(DATA, 'workspaces');
const USERS_FILE = path.join(DATA, 'users.json');
fsSync.mkdirSync(WS_ROOT, { recursive: true });

const HIDDEN = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db']);
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif']);
const MAX_TEXT = 5 * 1024 * 1024;
const BAD_NAME = /[<>:"|?*\\\x00-\x1f]/;
const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(400).json({ error: e.code === 'ENOENT' ? 'Bestand of map niet gevonden' : e.message }));

// ---------- Accounts (naam + wachtwoord) ----------
let users = {};
try { users = JSON.parse(fsSync.readFileSync(USERS_FILE, 'utf8')); } catch {}
const hashPw = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => (e ? no(e) : ok(k))));
const NAME_RE = /^[a-z0-9_-]{3,20}$/;

// Sessies leven in het geheugen: herstart de server, dan log je opnieuw in
const sessions = new Map(); // token -> gebruikersnaam
const getCookie = (req, name) => (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='))?.slice(name.length + 1);
function startSession(req, res, name) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, name);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 30 * 864e5 });
}
app.use((req, res, next) => { req.user = sessions.get(getCookie(req, 'sid')); next(); });

const authJson = express.json({ limit: '10kb' });
const creds = req => ({ name: String(req.body.username || '').trim().toLowerCase(), pw: String(req.body.password || '') });

app.post('/api/auth/register', authJson, wrap(async (req, res) => {
  const { name, pw } = creds(req);
  if (!NAME_RE.test(name)) throw new Error('Gebruikersnaam: 3-20 tekens, alleen letters, cijfers, - en _');
  if (pw.length < 6 || pw.length > 200) throw new Error('Wachtwoord moet minstens 6 tekens hebben');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await hashPw(pw, salt)).toString('hex');
  if (users[name]) throw new Error('Die naam is al in gebruik');
  users[name] = { salt, hash };
  await fs.writeFile(USERS_FILE, JSON.stringify(users));
  await fs.mkdir(path.join(WS_ROOT, name), { recursive: true });
  startSession(req, res, name);
  res.json({ ok: true, username: name });
}));

app.post('/api/auth/login', authJson, wrap(async (req, res) => {
  const { name, pw } = creds(req), u = users[name];
  if (!u || !crypto.timingSafeEqual(await hashPw(pw.slice(0, 200), u.salt), Buffer.from(u.hash, 'hex'))) throw new Error('Onjuiste naam of wachtwoord');
  startSession(req, res, name);
  res.json({ ok: true, username: name });
}));

app.get('/api/auth/me', (req, res) => (req.user ? res.json({ username: req.user }) : res.status(401).json({ error: 'Niet ingelogd' })));
app.post('/api/auth/logout', (req, res) => { sessions.delete(getCookie(req, 'sid')); res.clearCookie('sid'); res.json({ ok: true }); });

// ---------- Pagina's ----------
// Zelfde URL, andere inhoud (geen redirect, dat past beter bij de service worker)
app.get('/', (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(PUBLIC, req.user ? 'index.html' : 'login.html')));
app.get('/index.html', (req, res) => res.redirect('/'));
app.use(express.static(PUBLIC, { index: false }));

// Alles hieronder vereist een login en werkt in de eigen map van die gebruiker
app.use(['/api', '/preview', '/__livereload'], (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Niet ingelogd' });
  req.ws = path.join(WS_ROOT, req.user);
  fsSync.mkdirSync(req.ws, { recursive: true });
  next();
});
app.use(express.json({ limit: '50mb' }));

// ---------- Padveiligheid ----------
function safe(req, rel = '') {
  const full = path.resolve(req.ws, '.' + path.sep + rel);
  if (full !== req.ws && !full.startsWith(req.ws + path.sep)) throw new Error('Ongeldig pad');
  return full;
}
function checkName(rel) {
  const parts = String(rel).split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '..' || HIDDEN.has(p) || BAD_NAME.test(p))) throw new Error('Ongeldige naam');
}

// ---------- Live reload (per gebruiker) ----------
const clients = new Map(), timers = new Map();
app.get('/__livereload', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write('retry: 1000\n\n');
  if (!clients.has(req.user)) clients.set(req.user, new Set());
  clients.get(req.user).add(res);
  req.on('close', () => clients.get(req.user)?.delete(res));
});
const reloadAll = user => {
  clearTimeout(timers.get(user));
  timers.set(user, setTimeout(() => clients.get(user)?.forEach(c => c.write('data: reload\n\n')), 150));
};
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
app.get('/api/tree', wrap(async (req, res) => res.json(await readTree(req.ws))));

async function describe(full) {
  const st = await fs.stat(full);
  if (st.isDirectory()) throw new Error('Dit is een map');
  if (IMAGE.has(path.extname(full).toLowerCase())) return { kind: 'image', size: st.size };
  if (st.size > MAX_TEXT) return { kind: 'binary', size: st.size };
  const buf = await fs.readFile(full);
  if (buf.subarray(0, 8000).includes(0)) return { kind: 'binary', size: st.size };
  return { kind: 'text', size: st.size, content: buf.toString('utf8') };
}
app.get('/api/file', wrap(async (req, res) => res.json(await describe(safe(req, req.query.path)))));

app.get('/api/raw', (req, res) => {
  try {
    const rel = path.relative(req.ws, safe(req, req.query.path));
    const opts = { root: req.ws, dotfiles: 'allow' };
    if (req.query.download) return res.download(rel, path.basename(rel), opts);
    res.set('Cache-Control', 'no-store').sendFile(rel, opts, err => err && !res.headersSent && res.status(404).end());
  } catch (e) { res.status(400).send(e.message); }
});

app.put('/api/file', wrap(async (req, res) => {
  await fs.writeFile(safe(req, req.body.path), req.body.content ?? '');
  reloadAll(req.user);
  res.json({ ok: true });
}));

app.post('/api/upload', express.raw({ type: () => true, limit: '100mb' }), wrap(async (req, res) => {
  const rel = String(req.query.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  checkName(rel);
  const full = safe(req, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
  reloadAll(req.user);
  res.json({ ok: true });
}));

app.post('/api/create', wrap(async (req, res) => {
  const { path: p, type } = req.body;
  checkName(p);
  const full = safe(req, p);
  if (await fs.access(full).then(() => true, () => false)) throw new Error('Bestaat al');
  if (type === 'folder') await fs.mkdir(full, { recursive: true });
  else { await fs.mkdir(path.dirname(full), { recursive: true }); await fs.writeFile(full, ''); }
  res.json({ ok: true });
}));

app.post('/api/rename', wrap(async (req, res) => {
  checkName(req.body.to);
  await fs.rename(safe(req, req.body.from), safe(req, req.body.to));
  reloadAll(req.user);
  res.json({ ok: true });
}));

app.delete('/api/file', wrap(async (req, res) => {
  await fs.rm(safe(req, req.query.path), { recursive: true });
  reloadAll(req.user);
  res.json({ ok: true });
}));

app.get('/api/download', (req, res) => {
  res.attachment('project.zip');
  const zip = archiver('zip', { zlib: { level: 9 } });
  zip.on('error', e => res.destroy(e));
  zip.pipe(res);
  zip.glob('**/*', { cwd: req.ws, dot: true, ignore: ['**/node_modules/**', '**/.git/**', '**/.DS_Store'] });
  zip.finalize();
});

// ---------- Preview ----------
async function findFavicon(ws) {
  for (const n of ['favicon.ico', 'favicon.png', 'favicon.svg', 'favicon.jpg', 'favicon.gif'])
    if (await fs.access(path.join(ws, n)).then(() => true, () => false)) return n;
}
app.use('/preview', async (req, res, next) => {
  try {
    const rel = decodeURIComponent(req.path).replace(/^\/+/, '');
    let full = safe(req, rel);
    const stat = await fs.stat(full).catch(() => null);
    if (stat?.isDirectory()) full = path.join(full, 'index.html');
    if (path.extname(full).toLowerCase() === '.html') {
      let html = await fs.readFile(full, 'utf8').catch(() => null);
      if (html === null) return next();
      let extra = INJECT;
      if (!/<link[^>]+rel=["'](?:shortcut )?icon["']/i.test(html)) {
        const fav = await findFavicon(req.ws);
        if (fav) extra = `<link rel="icon" href="/preview/${fav}">` + extra;
      }
      html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, extra + '</body>') : html + extra;
      return res.set('Cache-Control', 'no-store').type('html').send(html);
    }
    express.static(req.ws, { etag: false, maxAge: 0, dotfiles: 'allow' })(req, res, next);
  } catch (e) { res.status(400).send(e.message); }
});

app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
app.listen(PORT, () => console.log(`\n  Editor draait op http://localhost:${PORT}\n`));