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
app.post('/api/auth/logout', (req, res) => { gitTokens.delete(req.user); sessions.delete(getCookie(req, 'sid')); res.clearCookie('sid'); res.json({ ok: true }); });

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

// ---------- Git via de GitHub API (geen git-programma nodig) ----------
const zlib = require('zlib');
const GH = process.env.GITHUB_API || 'https://api.github.com';
const gitTokens = new Map(); // gebruikersnaam -> { token, login }: alleen in het geheugen, nooit op schijf
const MAX_FILE = 25 * 1024 * 1024, MAX_FILES = 5000;
const sha1 = (...parts) => { const h = crypto.createHash('sha1'); parts.forEach(p => h.update(p)); return h.digest('hex'); };
const blobSha = buf => sha1(`blob ${buf.length}\0`, buf);
const short = s => String(s).slice(0, 7);
const GREEN = s => `\x1b[32m${s}\x1b[0m`, RED = s => `\x1b[31m${s}\x1b[0m`, CYAN = s => `\x1b[36m${s}\x1b[0m`;
const col = (c, f, s) => (c.piped ? s : f(s)); // in een pipe geen kleurcodes
const refPath = b => b.split('/').map(encodeURIComponent).join('/');
const checkBranch = b => { if (!/^\w[\w./-]{0,99}$/.test(b) || b.includes('..') || b.endsWith('/') || b.endsWith('.lock')) throw new Error(`ongeldige branchnaam '${b}'`); return b; };
const validPath = p => { try { checkName(p); return true; } catch { return false; } };

// Eén aanroep naar de GitHub API; het token komt uit het geheugen van de server
async function gh(c, method, url, body, raw) {
  const tok = gitTokens.get(c.req.user)?.token;
  let res;
  try {
    res = await fetch(url.startsWith('http') ? url : GH + url, {
      method, redirect: 'follow', signal: AbortSignal.timeout(60000),
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'web-code-editor', 'X-GitHub-Api-Version': '2022-11-28',
        ...(tok ? { Authorization: `Bearer ${tok}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
  } catch (e) { throw new Error(e.name === 'TimeoutError' ? 'GitHub reageert niet (time-out)' : 'kan GitHub niet bereiken'); }
  if (res.ok) return raw ? res : res.status === 204 ? {} : res.json();
  let msg = ''; try { msg = (await res.json()).message || ''; } catch {}
  if (res.status === 401) throw new Error('GitHub-token ongeldig of verlopen (typ git login)');
  if (res.status === 403 && /rate limit/i.test(msg)) throw new Error('GitHub-limiet bereikt; probeer het later nog eens (met git login is de limiet veel hoger)');
  if (res.status === 403) throw new Error(`geen toegang: ${msg || 'controleer de rechten van je token (Contents: Read and write)'}`);
  if (res.status === 404) throw new Error(tok ? 'niet gevonden (bestaat de repo of branch, en heeft je token toegang?)' : 'niet gevonden (is het een privé repo? typ dan git login)');
  throw Object.assign(new Error(`GitHub: ${msg || res.status}`), { status: res.status });
}
async function pool(items, n, fn) {
  let i = 0, stop = false;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (!stop && i < items.length) { const k = i++; try { await fn(items[k], k); } catch (e) { stop = true; throw e; } }
  }));
}
async function readCapped(res, max) {
  const chunks = []; let n = 0;
  for await (const ch of res.body) { n += ch.length; if (n > max) throw new Error('de repo is te groot voor deze editor (max 30 MB)'); chunks.push(ch); }
  return Buffer.concat(chunks);
}

// Minimale tar-lezer (GitHub levert repo's als .tar.gz)
function* untar(buf) {
  let off = 0, pax = {}, longName = null;
  const text = (h, s, l) => { const x = h.subarray(s, s + l), z = x.indexOf(0); return x.subarray(0, z < 0 ? l : z).toString('utf8'); };
  const records = d => { const o = {}; let i = 0; while (i < d.length) { const sp = d.indexOf(32, i); if (sp < 0) break; const len = parseInt(d.subarray(i, sp).toString(), 10); if (!len) break; const rec = d.subarray(sp + 1, i + len - 1).toString('utf8'), eq = rec.indexOf('='); if (eq > 0) o[rec.slice(0, eq)] = rec.slice(eq + 1); i += len; } return o; };
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every(b => b === 0)) break;
    const size = parseInt(text(h, 124, 12).trim() || '0', 8) || 0, type = String.fromCharCode(h[156] || 48);
    let name = text(h, 0, 100);
    if (text(h, 257, 5) === 'ustar' && h[263] === 48) { const prefix = text(h, 345, 155); if (prefix) name = prefix + '/' + name; }
    off += 512;
    const data = buf.subarray(off, off + size); off += Math.ceil(size / 512) * 512;
    if (type === 'x') pax = records(data);
    else if (type === 'g') { /* globale kop met o.a. de commit-sha: niet nodig */ }
    else if (type === 'L') longName = data.toString('utf8').replace(/\0+$/, '');
    else { if (type === '0') yield { name: pax.path || longName || name, data, mode: parseInt(text(h, 100, 8).trim() || '0', 8) || 0 }; pax = {}; longName = null; }
  }
}

function parseRepo(s) {
  const m = /^(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(String(s || '').trim());
  if (!m || /^\.+$/.test(m[1]) || /^\.+$/.test(m[2])) throw new Error('gebruik: git clone eigenaar/repo  (of een https://github.com/eigenaar/repo-link)');
  return `${m[1]}/${m[2]}`;
}

// Een git-map herken je aan .git/state.json (verborgen voor verkenner, ls en zip)
async function findRepo(c) {
  let v = c.cwd;
  for (;;) {
    try { return { root: v, state: JSON.parse(await fs.readFile(rp(c, path.posix.join(v, '.git/state.json')), 'utf8')) }; } catch {}
    if (v === '/') throw new Error('dit is geen git-map (ga naar een gekloonde map, of typ git clone eigenaar/repo)');
    v = path.posix.dirname(v);
  }
}
const saveState = (c, repo) => fs.writeFile(rp(c, path.posix.join(repo.root, '.git/state.json')), JSON.stringify(repo.state));
const absPath = (repo, p) => path.posix.join(repo.root, p);

// Vergelijk je bestanden met de laatste stand van GitHub: state.files[pad] = [blob-sha, grootte, mtime, modus]
async function changes(c, repo) {
  const local = new Map(); let big = 0;
  const walk = async (dirV, rel) => {
    for (const e of await fs.readdir(rp(c, dirV), { withFileTypes: true })) {
      if (HIDDEN.has(e.name)) continue;
      const r = rel ? rel + '/' + e.name : e.name, v = path.posix.join(dirV, e.name);
      if (e.isDirectory()) await walk(v, r);
      else if (e.isFile()) {
        if (local.size >= MAX_FILES) throw new Error(`te veel bestanden (max ${MAX_FILES})`);
        const st = await fs.stat(rp(c, v));
        if (st.size > MAX_FILE) big++; else local.set(r, { size: st.size, mtime: Math.round(st.mtimeMs) });
      }
    }
  };
  await walk(repo.root, '');
  const base = repo.state.files, added = [], modified = [], deleted = [];
  for (const [p, l] of local) {
    const b = base[p];
    if (!b) added.push(p);
    else if (b[1] !== l.size || b[2] !== l.mtime) { // pas de inhoud bekijken als grootte of tijd veranderd is
      if (blobSha(await fs.readFile(rp(c, absPath(repo, p)))) !== b[0]) modified.push(p);
    }
  }
  for (const p of Object.keys(base)) if (!local.has(p)) deleted.push(p);
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort(), local, big };
}
const flat = ch => [...ch.added.map(p => ['A', p]), ...ch.modified.map(p => ['M', p]), ...ch.deleted.map(p => ['D', p])];

// Regel-voor-regel verschil (alleen het midden wordt echt vergeleken)
function diffLines(a, b) {
  let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length; while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const x = a.slice(s, ea), y = b.slice(s, eb);
  if (x.length > 3000 || y.length > 3000) throw new Error('te veel verschillen voor een diff');
  const L = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops = a.slice(0, s).map(t => [' ', t]); let i = 0, j = 0;
  while (i < x.length && j < y.length) { if (x[i] === y[j]) { ops.push([' ', x[i]]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) ops.push(['-', x[i++]]); else ops.push(['+', y[j++]]); }
  while (i < x.length) ops.push(['-', x[i++]]);
  while (j < y.length) ops.push(['+', y[j++]]);
  for (const t of a.slice(ea)) ops.push([' ', t]);
  return ops;
}
function hunkText(c, ops, ctx = 3) {
  const show = new Uint8Array(ops.length);
  ops.forEach((o, k) => { if (o[0] !== ' ') for (let d = -ctx; d <= ctx; d++) if (ops[k + d]) show[k + d] = 1; });
  const out = []; let la = 1, lb = 1, k = 0;
  while (k < ops.length) {
    if (!show[k]) { if (ops[k][0] !== '+') la++; if (ops[k][0] !== '-') lb++; k++; continue; }
    const sa = la, sb = lb; let na = 0, nb = 0; const body = [];
    for (; k < ops.length && show[k]; k++) {
      const [t, s] = ops[k];
      if (t !== '+') { na++; la++; } if (t !== '-') { nb++; lb++; }
      body.push(t === '-' ? col(c, RED, '-' + s) : t === '+' ? col(c, GREEN, '+' + s) : ' ' + s);
    }
    out.push(col(c, CYAN, `@@ -${sa},${na} +${sb},${nb} @@`), ...body);
  }
  return out;
}

const GIT = {
  async clone(c, args) {
    let branch = null; const pos = [];
    for (let i = 0; i < args.length; i++) { if (args[i] === '-b') branch = args[++i]; else pos.push(args[i]); }
    const repoName = parseRepo(pos[0]), dest = pos[1] || '.', dv = vpath(c.cwd, dest); // zonder map: in de huidige map
    if (dv !== '/') checkName(dv);
    const st = await fs.stat(rp(c, dv)).catch(() => null);
    if (st) {
      if (!st.isDirectory()) throw new Error(`'${dest}' is een bestand`);
      if (await fs.access(rp(c, path.posix.join(dv, '.git/state.json'))).then(() => true, () => false)) throw new Error(`in ${dv} staat al een git-repo`);
      const inhoud = (await fs.readdir(rp(c, dv))).filter(n => !HIDDEN.has(n));
      if (inhoud.length) throw new Error(`${dv === '/' ? 'je werkmap' : dv} is niet leeg: maak hem eerst leeg (rm -r * en rm -r .naam), of kloon naar een eigen map: git clone ${repoName} mapnaam`);
    }
    if (!branch) branch = (await gh(c, 'GET', `/repos/${repoName}`)).default_branch;
    checkBranch(branch);
    const cm = await gh(c, 'GET', `/repos/${repoName}/commits/${refPath(branch)}`);
    const gz = await readCapped(await gh(c, 'GET', `/repos/${repoName}/tarball/${cm.sha}`, null, true), 30 * 1024 * 1024);
    let tar;
    try { tar = zlib.gunzipSync(gz, { maxOutputLength: 150 * 1024 * 1024 }); } catch { throw new Error('kan het gedownloade archief niet uitpakken (de repo is te groot?)'); }
    const files = {}; let n = 0, skipped = 0;
    await fs.mkdir(rp(c, dv), { recursive: true });
    for (const e of untar(tar)) {
      const rel = e.name.split('/').slice(1).join('/'); // eerste map in het archief weglaten
      if (!rel) continue;
      if (!validPath(rel) || e.data.length > MAX_FILE) { skipped++; continue; }
      if (++n > MAX_FILES) throw new Error(`de repo heeft te veel bestanden (max ${MAX_FILES})`);
      const f = rp(c, absPath({ root: dv }, rel));
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, e.data);
      files[rel] = [blobSha(e.data), e.data.length, Math.round((await fs.stat(f)).mtimeMs), e.mode & 0o111 ? '100755' : '100644'];
    }
    const repo = { root: dv, state: { repo: repoName, branch, commit: cm.sha, tree: cm.commit.tree.sha, files, staged: [] } };
    await fs.mkdir(rp(c, path.posix.join(dv, '.git')), { recursive: true });
    await saveState(c, repo);
    c.changed = true;
    return { out: `Gekloond: ${repoName} (branch ${branch}, commit ${short(cm.sha)}) naar ${dv}\n${n} bestanden${skipped ? `, ${skipped} overgeslagen (te groot of ongeldige naam)` : ''}` };
  },

  async status(c) {
    const repo = await findRepo(c), s = repo.state, ch = await changes(c, repo), all = flat(ch);
    const lab = { A: ['nieuw:', GREEN], M: ['gewijzigd:', BLUE], D: ['verwijderd:', RED] };
    const show = list => list.map(([k, p]) => `  ${col(c, lab[k][1], lab[k][0].padEnd(11))} ${p}`);
    const staged = all.filter(([, p]) => s.staged?.includes(p)), rest = all.filter(([, p]) => !s.staged?.includes(p));
    const out = [`Branch ${s.branch} van ${s.repo} (laatste commit ${short(s.commit)})`];
    if (!all.length) out.push('Geen wijzigingen: alles is gelijk aan GitHub.');
    else if (staged.length) { out.push('Klaargezet voor de commit (git add):', ...show(staged)); if (rest.length) out.push('Nog niet klaargezet:', ...show(rest)); }
    else out.push('Wijzigingen (git commit neemt alles mee):', ...show(rest));
    if (ch.big) out.push(`(${ch.big} bestand${ch.big === 1 ? '' : 'en'} groter dan 25 MB wordt genegeerd)`);
    return { out: out.join('\n') };
  },

  async add(c, args) {
    const repo = await findRepo(c), s = repo.state, all = flat(await changes(c, repo)).map(([, p]) => p), set = new Set(s.staged || []);
    if (!args.length) throw new Error('geef op wat je wilt klaarzetten (git add bestand, of git add .)');
    for (const a of args) {
      const rel = a === '-A' ? '' : path.posix.relative(repo.root, vpath(c.cwd, a)), hit = all.filter(p => !rel || p === rel || p.startsWith(rel + '/'));
      if (!hit.length) throw new Error(`geen wijzigingen gevonden voor '${a}'`);
      hit.forEach(p => set.add(p));
    }
    s.staged = [...set]; await saveState(c, repo);
    return { out: `${set.size} bestand${set.size === 1 ? '' : 'en'} klaargezet voor de commit` };
  },

  async reset(c) { const repo = await findRepo(c); repo.state.staged = []; await saveState(c, repo); return { out: 'Niets meer klaargezet.' }; },

  async diff(c, args) {
    const repo = await findRepo(c), s = repo.state, ch = await changes(c, repo);
    const want = args.map(a => path.posix.relative(repo.root, vpath(c.cwd, a)));
    const all = flat(ch).filter(([, p]) => !want.length || want.some(w => !w || p === w || p.startsWith(w + '/')));
    if (!all.length) return { out: 'Geen verschillen.' };
    if (all.length > 20) throw new Error(`${all.length} gewijzigde bestanden: geef een pad op (git diff pad)`);
    const out = [];
    for (const [k, p] of all) {
      if (k === 'A') { out.push(col(c, GREEN, `nieuw bestand: ${p}`)); continue; }
      if (k === 'D') { out.push(col(c, RED, `verwijderd: ${p}`)); continue; }
      const blob = await gh(c, 'GET', `/repos/${s.repo}/git/blobs/${s.files[p][0]}`);
      const oldB = Buffer.from(blob.content, 'base64'), newB = await fs.readFile(rp(c, absPath(repo, p)));
      out.push(col(c, BLUE, `gewijzigd: ${p}`));
      if (oldB.includes(0) || newB.includes(0)) { out.push('  (binair bestand)'); continue; }
      out.push(...hunkText(c, diffLines(linesOf(oldB.toString('utf8')), linesOf(newB.toString('utf8')))));
    }
    return { out: out.join('\n') };
  },

  async restore(c, args) {
    const repo = await findRepo(c), s = repo.state, ch = await changes(c, repo);
    if (!args.length) throw new Error('geef op wat je wilt herstellen (git restore bestand)');
    const want = args.map(a => path.posix.relative(repo.root, vpath(c.cwd, a)));
    const todo = [...ch.modified, ...ch.deleted].filter(p => want.some(w => !w || p === w || p.startsWith(w + '/')));
    if (!todo.length) throw new Error('geen wijzigingen om te herstellen (nieuwe bestanden verwijder je met rm)');
    await pool(todo, 4, async p => {
      const buf = Buffer.from((await gh(c, 'GET', `/repos/${s.repo}/git/blobs/${s.files[p][0]}`)).content, 'base64'), f = rp(c, absPath(repo, p));
      await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, buf);
      s.files[p][2] = Math.round((await fs.stat(f)).mtimeMs); c.touched.push(absPath(repo, p).slice(1));
    });
    await saveState(c, repo); c.changed = true;
    return { out: `${todo.length} bestand${todo.length === 1 ? '' : 'en'} hersteld naar de versie van GitHub` };
  },

  async commit(c, args) {
    const repo = await findRepo(c), s = repo.state;
    let msg = null; for (let i = 0; i < args.length; i++) if (args[i] === '-m' || args[i] === '-am') msg = args[++i];
    if (!msg || !msg.trim()) throw new Error('commitbericht ontbreekt: git commit -m "tekst"');
    if (!gitTokens.get(c.req.user)) throw new Error('je moet ingelogd zijn om te kunnen pushen (typ git login)');
    const ch = await changes(c, repo);
    let all = flat(ch);
    if (s.staged?.length) all = all.filter(([, p]) => s.staged.includes(p));
    if (!all.length) throw new Error('niets te committen');
    if (all.length > 200) throw new Error(`te veel bestanden voor één commit (${all.length}, max 200): zet er een deel klaar met git add`);
    const head = (await gh(c, 'GET', `/repos/${s.repo}/git/ref/heads/${refPath(s.branch)}`)).object.sha;
    if (head !== s.commit) throw new Error('er staan nieuwere wijzigingen op GitHub: typ eerst git pull');
    const entries = [], fresh = {};
    await pool(all.filter(([k]) => k !== 'D'), 3, async ([k, p]) => {
      const buf = await fs.readFile(rp(c, absPath(repo, p)));
      const r = await gh(c, 'POST', `/repos/${s.repo}/git/blobs`, { content: buf.toString('base64'), encoding: 'base64' });
      const mode = s.files[p]?.[3] || '100644';
      entries.push({ path: p, mode, type: 'blob', sha: r.sha });
      fresh[p] = [r.sha, buf.length, ch.local.get(p).mtime, mode];
    });
    for (const [k, p] of all) if (k === 'D') entries.push({ path: p, mode: s.files[p][3] || '100644', type: 'blob', sha: null });
    const tree = await gh(c, 'POST', `/repos/${s.repo}/git/trees`, { base_tree: s.tree, tree: entries });
    const commit = await gh(c, 'POST', `/repos/${s.repo}/git/commits`, { message: msg, tree: tree.sha, parents: [s.commit] });
    try { await gh(c, 'PATCH', `/repos/${s.repo}/git/refs/heads/${refPath(s.branch)}`, { sha: commit.sha, force: false }); }
    catch (e) { if (e.status === 422 || e.status === 409) throw new Error('GitHub weigerde de push (er zijn nieuwere wijzigingen): typ git pull'); throw e; }
    const done = new Set(all.map(([, p]) => p));
    for (const [k, p] of all) { if (k === 'D') delete s.files[p]; else s.files[p] = fresh[p]; }
    s.commit = commit.sha; s.tree = tree.sha; s.staged = (s.staged || []).filter(p => !done.has(p));
    await saveState(c, repo);
    const n = k => all.filter(x => x[0] === k).length;
    return { out: `[${s.branch} ${short(commit.sha)}] ${msg.split('\n')[0]}\n${n('M')} gewijzigd, ${n('A')} nieuw, ${n('D')} verwijderd: gepusht naar ${s.repo}\nhttps://github.com/${s.repo}/commit/${commit.sha}` };
  },

  async push() { return { out: 'Niets te pushen: git commit pusht meteen naar GitHub.' }; },

  async pull(c, args) {
    const force = args.includes('--force') || args.includes('-f');
    const repo = await findRepo(c), s = repo.state;
    const head = (await gh(c, 'GET', `/repos/${s.repo}/git/ref/heads/${refPath(s.branch)}`)).object.sha;
    if (head === s.commit) return { out: 'Al up-to-date.' };
    const cm = await gh(c, 'GET', `/repos/${s.repo}/git/commits/${head}`);
    const tr = await gh(c, 'GET', `/repos/${s.repo}/git/trees/${cm.tree.sha}?recursive=1`);
    if (tr.truncated) throw new Error('de repo is te groot voor pull; clone hem opnieuw in een nieuwe map');
    const remote = {};
    for (const t of tr.tree) if (t.type === 'blob' && t.mode !== '120000' && validPath(t.path)) remote[t.path] = { sha: t.sha, mode: t.mode };
    const ch = await changes(c, repo), mod = new Set(ch.modified), add = new Set(ch.added), del = new Set(ch.deleted);
    const same = async p => blobSha(await fs.readFile(rp(c, absPath(repo, p)))); // lokale inhoud
    const write = [], remove = [], conflicts = [], adopt = [];
    for (const [p, r] of Object.entries(remote)) {
      if (s.files[p]?.[0] === r.sha) continue; // op GitHub niet veranderd
      if (mod.has(p) || add.has(p)) { if (await same(p) === r.sha) adopt.push(p); else conflicts.push(p); }
      else if (del.has(p)) conflicts.push(p);
      else write.push(p);
    }
    for (const p of Object.keys(s.files)) if (!remote[p]) { if (mod.has(p)) conflicts.push(p); else if (del.has(p)) adopt.push(p); else remove.push(p); }
    if (conflicts.length && !force) throw new Error(`pull afgebroken: je hebt ${conflicts.length === 1 ? 'dit bestand' : 'deze bestanden'} ook zelf gewijzigd:\n  ${conflicts.join('\n  ')}\nZet je wijzigingen opzij (git restore), of typ git pull --force om de versie van GitHub te laten winnen.`);
    for (const p of conflicts) (remote[p] ? write : remove).push(p);
    if (write.length + remove.length > 300) throw new Error('te veel wijzigingen (meer dan 300) voor één pull; clone de repo opnieuw in een nieuwe map');
    const touched = new Set();
    try {
      await pool(write, 4, async p => {
        const buf = Buffer.from((await gh(c, 'GET', `/repos/${s.repo}/git/blobs/${remote[p].sha}`)).content, 'base64'), f = rp(c, absPath(repo, p));
        await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, buf);
        s.files[p] = [remote[p].sha, buf.length, Math.round((await fs.stat(f)).mtimeMs), remote[p].mode]; touched.add(p);
      });
      for (const p of adopt) { if (remote[p]) { const st = await fs.stat(rp(c, absPath(repo, p))); s.files[p] = [remote[p].sha, st.size, Math.round(st.mtimeMs), remote[p].mode]; } else delete s.files[p]; }
      for (const p of remove) {
        await fs.rm(rp(c, absPath(repo, p)), { force: true }); delete s.files[p]; touched.add(p);
        for (let d = path.posix.dirname(absPath(repo, p)); d !== repo.root && d !== '/'; d = path.posix.dirname(d)) { try { await fs.rmdir(rp(c, d)); } catch { break; } } // lege mappen opruimen
      }
      s.commit = head; s.tree = cm.tree.sha;
    } finally { await saveState(c, repo); c.changed = true; for (const p of touched) c.touched.push(absPath(repo, p).slice(1)); }
    s.staged = (s.staged || []).filter(p => !touched.has(p));
    return { out: `Bijgewerkt naar ${short(head)}: ${write.length} gewijzigd of nieuw, ${remove.length} verwijderd` };
  },

  async log(c, args) {
    const repo = await findRepo(c), s = repo.state, { n } = lineOpts(args);
    const list = await gh(c, 'GET', `/repos/${s.repo}/commits?sha=${encodeURIComponent(s.branch)}&per_page=${Math.min(n, 50)}`);
    return { out: list.map(x => `${col(c, CYAN, short(x.sha))}  ${(x.commit.author?.date || '').slice(0, 10)}  ${(x.commit.author?.name || '?').padEnd(14).slice(0, 14)}  ${x.commit.message.split('\n')[0]}`).join('\n') };
  },

  async branch(c) {
    const repo = await findRepo(c), s = repo.state;
    const list = await gh(c, 'GET', `/repos/${s.repo}/branches?per_page=100`);
    const names = new Set(list.map(b => b.name)); names.add(s.branch);
    return { out: [...names].sort().map(b => (b === s.branch ? col(c, GREEN, '* ' + b) : '  ' + b)).join('\n') };
  },

  async checkout(c, args) {
    const make = args[0] === '-b' || args[0] === '-c'; // git checkout -b / git switch -c
    if (!make) throw new Error('alleen een nieuwe branch maken kan: git checkout -b naam (wisselen naar een bestaande branch: clone met -b)');
    const repo = await findRepo(c), s = repo.state, name = checkBranch(args[1] || '');
    if (!gitTokens.get(c.req.user)) throw new Error('je moet ingelogd zijn om een branch te maken (typ git login)');
    await gh(c, 'POST', `/repos/${s.repo}/git/refs`, { ref: `refs/heads/${name}`, sha: s.commit });
    s.branch = name; await saveState(c, repo);
    return { out: `Nieuwe branch '${name}' gemaakt op GitHub; je werkt nu op die branch.` };
  },

  async remote(c) { const { state: s } = await findRepo(c); return { out: `origin  https://github.com/${s.repo} (fetch/push)` }; },
  async logout(c) { gitTokens.delete(c.req.user); return { out: 'Uitgelogd bij GitHub (het token is uit het geheugen van de server gewist).' }; },
  async login() { throw new Error('typ git login zonder extra tekst; je token wordt dan niet getoond'); },
};
GIT.switch = (c, a) => GIT.checkout(c, a);

const GIT_HELP = `git (via de GitHub API, zonder git-programma):
  git login                    inloggen met een GitHub-token (blijft verborgen)
  git clone eigenaar/repo [-b branch] [map]   repo in je huidige map (die moet leeg zijn), of in [map]
  git status                   wat is er gewijzigd?
  git diff [pad]               regels vergelijken met GitHub
  git add <pad> | .            kies wat mee moet (zonder git add gaat alles mee)
  git commit -m "tekst"        committen én pushen in één stap
  git pull [--force]           nieuwste versie ophalen (--force: GitHub wint bij conflicten)
  git restore <pad>            lokale wijzigingen ongedaan maken
  git log [-n 10]   git branch   git checkout -b naam   git remote   git logout`;

TERM.git = async c => {
  const [sub, ...args] = c.args;
  if (!sub || sub === 'help' || sub === '--help') return { out: GIT_HELP };
  if (!Object.hasOwn(GIT, sub)) return void c.err.push(`git: '${sub}' is geen git-opdracht (typ git help)`);
  try { return await GIT[sub](c, args); }
  catch (e) { c.err.push('git: ' + (ERR[e.code] || String(e.message).split(c.req.ws).join(''))); }
};

// Inloggen: het token wordt gecontroleerd en alleen in het geheugen bewaard
app.post('/api/git/login', wrap(async (req, res) => {
  const token = String(req.body.token || '').trim();
  if (!/^[\w-]{20,255}$/.test(token)) throw new Error('dat ziet er niet uit als een GitHub-token');
  const prev = gitTokens.get(req.user);
  gitTokens.set(req.user, { token });
  try { const me = await gh({ req }, 'GET', '/user'); gitTokens.set(req.user, { token, login: me.login }); res.json({ login: me.login }); }
  catch (e) { prev ? gitTokens.set(req.user, prev) : gitTokens.delete(req.user); throw e; }
}));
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
