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

// ---------- Terminal (nagebootst in Node: geen echte shell, alleen deze opdrachten) ----------
const vm = require('vm');
const BLUE = s => `\x1b[34m${s}\x1b[0m`;
const vpath = (cwd, p) => path.posix.resolve(cwd, String(p).replace(/^~(?=\/|$)/, '/')); // '/' = hoofdmap van de gebruiker
const rp = (c, v) => safe(c.req, v.replace(/^\/+/, ''));
const flagsOf = args => { const f = new Set(), rest = []; let end = false; for (const a of args) { if (!end && a === '--') end = true; else if (!end && /^-[A-Za-z]+$/.test(a)) for (const x of a.slice(1)) f.add(x); else rest.push(a); } return { f, rest }; };
const ERR = { ENOENT: 'bestand of map bestaat niet', EEXIST: 'bestaat al', ENOTDIR: 'is geen map', EISDIR: 'is een map', ENOTEMPTY: 'map is niet leeg', EINVAL: 'ongeldige bewerking', ERR_FS_CP_EINVAL: 'kan niet naar zichzelf kopiëren' };
const fail = (c, cmd, t, e) => c.err.push(`${cmd}: ${t}: ${ERR[e.code] || String(e.message).split(c.req.ws).join('')}`);
const need = (c, cmd, rest) => rest.length || (c.err.push(`${cmd}: operand ontbreekt`), false);
const notRoot = v => { if (v === '/') throw new Error('de hoofdmap kan niet worden aangepast'); };
async function each(c, cmd, targets, fn, quiet) {
  for (const t of targets) {
    try { await fn(t, vpath(c.cwd, t)); } catch (e) { if (!(quiet && e.message === 'binair bestand')) fail(c, cmd, t, e); }
  }
}
const linesOf = t => (t === '' ? [] : t.replace(/\n$/, '').split('\n'));
const globRe = (pat, ci) => new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', ci ? 'i' : '');
const collator = new Intl.Collator('nl');

async function readText(c, v) {
  const buf = await fs.readFile(rp(c, v));
  if (buf.length > 1048576) throw new Error('bestand is te groot (max 1 MB)');
  if (buf.subarray(0, 8000).includes(0)) throw new Error('binair bestand');
  return buf.toString('utf8');
}
// Invoer: de opgegeven bestanden, of anders de uitvoer van het vorige commando (pipe of <)
async function inputs(c, cmd, files, fn, quiet) {
  if (files.length) return each(c, cmd, files, async (t, v) => fn(t, await readText(c, v)), quiet);
  if (c.stdin == null) return void c.err.push(`${cmd}: geen invoer (geef een bestand op of gebruik een pipe)`);
  return fn('', c.stdin);
}

// Zoeken met een patroon dat de server nooit mag laten vastlopen: maximaal een halve seconde
function matches(re, lines) {
  const ctx = vm.createContext({ re, lines, out: [] });
  try { new vm.Script('for (let i = 0; i < lines.length; i++) out.push(re.test(lines[i]));').runInContext(ctx, { timeout: 500 }); }
  catch { throw new Error('patroon is te ingewikkeld of te traag'); }
  return ctx.out;
}

const lineOpts = args => { let n = 10; const files = []; for (let i = 0; i < args.length; i++) { if (args[i] === '-n') n = parseInt(args[++i], 10) || 10; else if (/^-\d+$/.test(args[i])) n = -parseInt(args[i], 10); else files.push(args[i]); } return { n, files }; };
async function lines(c, cmd, pick) {
  const { n, files } = lineOpts(c.args), out = [];
  await inputs(c, cmd, files, async (t, text) => {
    if (files.length > 1) out.push(`==> ${t} <==`);
    out.push(pick(linesOf(text), n).join('\n'));
  });
  return { out: out.join('\n') };
}

// Alle bestanden onder de opgegeven paden (voor grep -r)
async function listFiles(c, targets) {
  const out = [];
  const walk = async (v, shown) => {
    if (out.length >= 2000) return;
    if (!(await fs.stat(rp(c, v))).isDirectory()) return void out.push(shown);
    const list = (await fs.readdir(rp(c, v), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of list) if (!HIDDEN.has(e.name) && !e.name.startsWith('.')) await walk(path.posix.join(v, e.name), shown ? shown.replace(/\/$/, '') + '/' + e.name : e.name);
  };
  for (const t of targets) { try { await walk(vpath(c.cwd, t), t === '.' ? '' : t); } catch (e) { fail(c, 'grep', t, e); } }
  return out;
}

const TERM = {
  async pwd(c) { return { out: c.cwd }; },
  async whoami(c) { return { out: c.req.user }; },
  async date() { return { out: new Date().toString() }; },
  async echo(c) { return { out: c.args.join(' ') }; },

  async cd(c) {
    const v = vpath(c.cwd, c.args[0] || '/');
    const st = await fs.stat(rp(c, v)).catch(() => null);
    if (!st) c.err.push(`cd: ${c.args[0]}: bestand of map bestaat niet`);
    else if (!st.isDirectory()) c.err.push(`cd: ${c.args[0]}: is geen map`);
    else c.newCwd = v;
  },

  async ls(c) {
    const { f, rest } = flagsOf(c.args), out = [], targets = rest.length ? rest : ['.'];
    for (const t of targets) {
      try {
        const v = vpath(c.cwd, t), r = rp(c, v), st = await fs.stat(r);
        let items;
        if (st.isDirectory()) {
          const names = (await fs.readdir(r)).filter(n => !HIDDEN.has(n) && (f.has('a') || !n.startsWith('.'))).sort((a, b) => a.localeCompare(b));
          items = await Promise.all(names.map(async n => ({ n, st: await fs.stat(path.join(r, n)) })));
        } else items = [{ n: path.posix.basename(v), st }];
        const name = ({ n, st }) => (st.isDirectory() && !c.piped ? BLUE(n) : n);
        if (targets.length > 1) out.push(`${t}:`);
        out.push(f.has('l')
          ? items.map(i => `${i.st.isDirectory() ? 'd' : '-'} ${String(i.st.size).padStart(9)} ${i.st.mtime.toISOString().slice(0, 16).replace('T', ' ')} ${name(i)}`).join('\n')
          : items.map(name).join(c.piped ? '\n' : '  ')); // in een pipe: één naam per regel, zonder kleur
      } catch (e) { fail(c, 'ls', t, e); }
    }
    return { out: out.filter(Boolean).join('\n') };
  },

  async mkdir(c) {
    const { f, rest } = flagsOf(c.args);
    if (!need(c, 'mkdir', rest)) return;
    await each(c, 'mkdir', rest, async (t, v) => { notRoot(v); checkName(v); await fs.mkdir(rp(c, v), { recursive: f.has('p') }); c.changed = true; });
  },

  async touch(c) {
    if (!need(c, 'touch', c.args)) return;
    await each(c, 'touch', c.args, async (t, v) => {
      checkName(v);
      const r = rp(c, v);
      if (await fs.access(r).then(() => true, () => false)) { const now = new Date(); await fs.utimes(r, now, now); }
      else { await fs.writeFile(r, '', { flag: 'wx' }); c.changed = true; }
    });
  },

  async rm(c) {
    const { f, rest } = flagsOf(c.args);
    if (!need(c, 'rm', rest)) return;
    await each(c, 'rm', rest, async (t, v) => {
      notRoot(v);
      const r = rp(c, v), st = await fs.stat(r).catch(() => null);
      if (!st) { if (f.has('f')) return; throw Object.assign(new Error(), { code: 'ENOENT' }); }
      if (st.isDirectory() && !f.has('r') && !f.has('R')) throw Object.assign(new Error(), { code: 'EISDIR' });
      await fs.rm(r, { recursive: true, force: true });
      c.changed = true;
    });
  },

  async rmdir(c) {
    if (!need(c, 'rmdir', c.args)) return;
    await each(c, 'rmdir', c.args, async (t, v) => { notRoot(v); await fs.rmdir(rp(c, v)); c.changed = true; });
  },

  async mv(c) {
    const { rest } = flagsOf(c.args);
    if (rest.length < 2) return void c.err.push('mv: operand ontbreekt (gebruik: mv van naar)');
    const dest = rest.pop(), dv = vpath(c.cwd, dest), dst = await fs.stat(rp(c, dv)).catch(() => null);
    if (rest.length > 1 && !dst?.isDirectory()) return void c.err.push(`mv: '${dest}' is geen map`);
    await each(c, 'mv', rest, async (t, v) => {
      notRoot(v);
      const target = dst?.isDirectory() ? path.posix.join(dv, path.posix.basename(v)) : dv;
      notRoot(target); checkName(target);
      if (target === v) return;
      if (target.startsWith(v + '/')) throw new Error('kan een map niet in zichzelf verplaatsen');
      await fs.rename(rp(c, v), rp(c, target));
      c.changed = true;
    });
  },

  async cp(c) {
    const { f, rest } = flagsOf(c.args);
    if (rest.length < 2) return void c.err.push('cp: operand ontbreekt (gebruik: cp van naar)');
    const dest = rest.pop(), dv = vpath(c.cwd, dest), dst = await fs.stat(rp(c, dv)).catch(() => null);
    if (rest.length > 1 && !dst?.isDirectory()) return void c.err.push(`cp: '${dest}' is geen map`);
    await each(c, 'cp', rest, async (t, v) => {
      notRoot(v);
      const st = await fs.stat(rp(c, v));
      if (st.isDirectory() && !f.has('r') && !f.has('R')) throw new Error('is een map (gebruik -r)');
      const target = dst?.isDirectory() ? path.posix.join(dv, path.posix.basename(v)) : dv;
      checkName(target);
      if (target === v || target.startsWith(v + '/')) throw new Error('kan niet naar zichzelf kopiëren');
      await fs.cp(rp(c, v), rp(c, target), { recursive: true, force: true });
      c.changed = true;
    });
  },

  async cat(c) {
    const out = [];
    await inputs(c, 'cat', c.args, async (t, text) => { out.push(text.replace(/\n$/, '')); });
    return { out: out.join('\n') };
  },

  head: c => lines(c, 'head', (l, n) => l.slice(0, n)),
  tail: c => lines(c, 'tail', (l, n) => l.slice(-n)),

  async wc(c) {
    const { f, rest } = flagsOf(c.args), out = [];
    const show = ['l', 'w', 'c'].filter(k => f.has(k)), cols = show.length ? show : ['l', 'w', 'c'];
    await inputs(c, 'wc', rest, async (t, text) => {
      const n = { l: t ? (text.match(/\n/g) || []).length : linesOf(text).length, w: text.split(/\s+/).filter(Boolean).length, c: Buffer.byteLength(text) };
      const nums = cols.map(k => n[k]);
      out.push((nums.length === 1 ? String(nums[0]) : nums.map(x => String(x).padStart(7)).join(' ')) + (t ? ' ' + t : ''));
    });
    return { out: out.join('\n') };
  },

  async grep(c) {
    const { f, rest } = flagsOf(c.args);
    if (!rest.length) return void c.err.push('grep: patroon ontbreekt (gebruik: grep [-inv] patroon [bestand...])');
    const pattern = rest.shift();
    if (pattern.length > 200) return void c.err.push('grep: patroon is te lang');
    let re;
    try { re = new RegExp(f.has('F') ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern, f.has('i') ? 'i' : ''); }
    catch { return void c.err.push('grep: ongeldig patroon (reguliere expressies zoals in JavaScript)'); }
    const recursive = f.has('r') || f.has('R');
    const files = recursive ? await listFiles(c, rest.length ? rest : ['.']) : rest;
    if (recursive && !files.length) { c.status = 1; return { out: '' }; }
    const multi = files.length > 1 || recursive, out = [];
    let hits = 0;
    await inputs(c, 'grep', files, async (t, text) => {
      const ls = linesOf(text), m = matches(re, ls), sel = [];
      ls.forEach((l, i) => { if (m[i] !== f.has('v')) sel.push([i, l]); });
      hits += sel.length;
      const pre = multi && t ? t + ':' : '';
      if (f.has('l')) { if (sel.length) out.push(t || '(invoer)'); }
      else if (f.has('c')) out.push(pre + sel.length);
      else for (const [i, l] of sel) out.push(pre + (f.has('n') ? (i + 1) + ':' : '') + l);
    }, recursive);
    if (!hits) c.status = 1; // net als echte grep: geen treffer = "mislukt" (handig met && en ||)
    return { out: out.join('\n') };
  },

  async sort(c) {
    const { f, rest } = flagsOf(c.args);
    let all = [];
    await inputs(c, 'sort', rest, async (t, text) => { all.push(...linesOf(text)); });
    const num = s => parseFloat(s) || 0;
    all.sort(f.has('n') ? (a, b) => num(a) - num(b) || collator.compare(a, b) : collator.compare);
    if (f.has('u')) all = all.filter((l, i) => i === 0 || l !== all[i - 1]);
    if (f.has('r')) all.reverse();
    return { out: all.join('\n') };
  },

  async uniq(c) {
    const { f, rest } = flagsOf(c.args), out = [];
    await inputs(c, 'uniq', rest.slice(0, 1), async (t, text) => {
      const key = l => (f.has('i') ? l.toLowerCase() : l);
      let run = [];
      const flush = () => { if (run.length && (!f.has('d') || run.length > 1)) out.push(f.has('c') ? `${String(run.length).padStart(7)} ${run[0]}` : run[0]); };
      for (const l of linesOf(text)) { if (run.length && key(l) !== key(run[0])) { flush(); run = []; } run.push(l); }
      flush();
    });
    return { out: out.join('\n') };
  },

  async find(c) {
    const a = c.args; let start = '.', pat = null, ci = false, type = null;
    for (let i = 0; i < a.length; i++) {
      if (a[i] === '-name' || a[i] === '-iname') { ci = a[i] === '-iname'; pat = a[++i]; }
      else if (a[i] === '-type') type = a[++i];
      else if (a[i].startsWith('-')) return void c.err.push(`find: onbekende optie '${a[i]}'`);
      else start = a[i];
    }
    if (pat === undefined || type === undefined) return void c.err.push('find: waarde ontbreekt bij -name of -type');
    const sv = vpath(c.cwd, start), st = await fs.stat(rp(c, sv)).catch(() => null);
    if (!st) return void c.err.push(`find: '${start}': bestand of map bestaat niet`);
    const re = pat != null ? globRe(pat, ci) : null, out = [];
    const shown = v => { const rel = v === sv ? '' : sv === '/' ? v.slice(1) : v.slice(sv.length + 1); return rel ? (start.endsWith('/') ? start : start + '/') + rel : start; };
    const ok = (v, dir) => (!re || re.test(path.posix.basename(v))) && (type == null || (type === 'd' ? dir : type === 'f' ? !dir : true));
    const walk = async (v, depth) => {
      if (out.length >= 5000 || depth > 20) return;
      const list = (await fs.readdir(rp(c, v), { withFileTypes: true })).sort((x, y) => x.name.localeCompare(y.name));
      for (const e of list) {
        if (HIDDEN.has(e.name)) continue;
        const w = path.posix.join(v, e.name), dir = e.isDirectory();
        if (ok(w, dir)) out.push(shown(w));
        if (dir) await walk(w, depth + 1);
      }
    };
    if (!re && ok(sv, st.isDirectory())) out.push(start);
    if (st.isDirectory()) await walk(sv, 0);
    return { out: out.join('\n') };
  },

  async tee(c) {
    const { f, rest } = flagsOf(c.args);
    if (c.stdin == null) return void c.err.push('tee: geen invoer (gebruik een pipe, bijvoorbeeld: ls | tee lijst.txt)');
    const text = c.stdin ? c.stdin.replace(/\n$/, '') + '\n' : '';
    await each(c, 'tee', rest, async (t, v) => {
      notRoot(v); checkName(v);
      await fs[f.has('a') ? 'appendFile' : 'writeFile'](rp(c, v), text);
      c.changed = true; c.touched.push(v.slice(1));
    });
    return { out: c.stdin.replace(/\n$/, '') };
  },

  async tree(c) {
    const start = vpath(c.cwd, c.args[0] || '.'), out = [c.args[0] || '.'];
    let dirs = 0, files = 0;
    const walk = async (dir, prefix, depth) => {
      if (depth > 6) return;
      const list = (await fs.readdir(rp(c, dir), { withFileTypes: true }))
        .filter(e => !HIDDEN.has(e.name) && !e.name.startsWith('.'))
        .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
      for (const [i, e] of list.entries()) {
        const last = i === list.length - 1;
        out.push(prefix + (last ? '└── ' : '├── ') + (e.isDirectory() && !c.piped ? BLUE(e.name) : e.name));
        if (e.isDirectory()) { dirs++; await walk(path.posix.join(dir, e.name), prefix + (last ? '    ' : '│   '), depth + 1); } else files++;
      }
    };
    try { await walk(start, '', 0); out.push(`\n${dirs} mappen, ${files} bestanden`); } catch (e) { fail(c, 'tree', c.args[0] || '.', e); return; }
    return { out: out.join('\n') };
  },
};

// * en ? in een bestandsnaam uitbreiden (alleen in het laatste padgedeelte, en niet tussen aanhalingstekens)
async function expand(c, a) {
  if (a.q || !/[*?]/.test(a.t)) return [a.t];
  const v = vpath(c.cwd, a.t), dir = path.posix.dirname(v), pat = path.posix.basename(v);
  if (/[*?]/.test(dir)) return [a.t];
  const re = globRe(pat);
  const names = (await fs.readdir(rp(c, dir)).catch(() => [])).filter(n => re.test(n) && !HIDDEN.has(n) && (pat.startsWith('.') || !n.startsWith('.'))).sort();
  const prefix = a.t.includes('/') ? path.posix.dirname(a.t) + '/' : '';
  return names.length ? names.map(n => prefix + n) : [a.t];
}

app.post('/api/term', wrap(async (req, res) => {
  const cwd = path.posix.resolve('/', String(req.body.cwd || '/'));
  const argv = (Array.isArray(req.body.argv) ? req.body.argv : []).slice(0, 200).map(a => ({ t: String(a.t), q: !!a.q }));
  if (!argv.length) return res.json({ cwd, status: 0 });
  const cmd = argv[0].t;
  if (!Object.hasOwn(TERM, cmd)) return res.json({ err: `${cmd}: opdracht niet gevonden (typ help)`, cwd, status: 127 });
  const c = { req, cwd, args: [], err: [], changed: false, touched: [], newCwd: cwd, status: 0, piped: !!req.body.piped,
    stdin: req.body.stdin == null ? null : String(req.body.stdin) };
  if (c.stdin && c.stdin.length > 5e6) return res.json({ err: `${cmd}: invoer is te groot (max 5 MB)`, cwd, status: 1 });
  for (const a of argv.slice(1)) c.args.push(...await expand(c, a));
  let out = '';
  try { out = (await TERM[cmd](c))?.out || ''; } catch (e) { fail(c, cmd, '', e); }
  const rd = req.body.redirect;
  if (rd && rd.target) {
    try {
      const v = vpath(cwd, String(rd.target));
      notRoot(v); checkName(v);
      await fs[rd.op === '>>' ? 'appendFile' : 'writeFile'](rp(c, v), out ? out.replace(/\x1b\[[0-9;]*m/g, '') + '\n' : '');
      c.changed = true; c.touched.push(v.slice(1)); out = '';
    } catch (e) { fail(c, cmd, String(rd.target), e); }
  }
  if (c.changed) reloadAll(req.user);
  res.json({ out, err: c.err.join('\n'), cwd: c.newCwd, changed: c.changed, touched: c.touched, status: c.err.length ? 1 : c.status });
}));

// Tab-aanvulling voor bestands- en mapnamen
app.get('/api/complete', wrap(async (req, res) => {
  const cwd = path.posix.resolve('/', String(req.query.cwd || '/')), p = String(req.query.p || '');
  const i = p.lastIndexOf('/'), dirPart = i >= 0 ? p.slice(0, i + 1) : '', base = p.slice(i + 1);
  const list = await fs.readdir(safe(req, vpath(cwd, dirPart || '.').replace(/^\/+/, '')), { withFileTypes: true }).catch(() => []);
  const matches = list.filter(e => !HIDDEN.has(e.name) && e.name.startsWith(base) && (base.startsWith('.') || !e.name.startsWith('.'))).map(e => e.name + (e.isDirectory() ? '/' : '')).sort();
  res.json({ dirPart, matches });
}));

// Hele map als zip, snel gecomprimeerd (voor Python in de browser)
app.get('/api/bundle', (req, res) => {
  res.attachment('bundle.zip');
  const zip = archiver('zip', { zlib: { level: 1 } });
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