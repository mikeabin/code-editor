// Python (Pyodide) draait in deze Worker: veilig in je eigen browser, niet op de server.
importScripts('https://cdn.jsdelivr.net/pyodide/v0.27.7/full/pyodide.js');

const PY = `
import sys, os, runpy, traceback, json, importlib
sys.dont_write_bytecode = True

def _reset():
    for n, m in list(sys.modules.items()):
        f = getattr(m, '__file__', None)
        if f and f.startswith('/work'):
            del sys.modules[n]
    sys.path[:] = [p for p in sys.path if not p.startswith('/work')]
    importlib.invalidate_caches()

def _exit_code(e):
    c = e.code
    if c is None or c == 0:
        return 0
    if isinstance(c, int):
        return c
    print(c, file=sys.stderr)
    return 1

def run_file(path, argv_json):
    path = os.path.abspath(path)
    sys.argv = [os.path.basename(path)] + json.loads(argv_json)
    sys.path.insert(0, os.path.dirname(path))
    try:
        runpy.run_path(path, run_name='__main__')
        return 0
    except SystemExit as e:
        return _exit_code(e)
    except BaseException:
        et, ev, tb = sys.exc_info()
        while tb is not None and tb.tb_frame.f_code.co_filename != path:
            tb = tb.tb_next
        traceback.print_exception(et, ev, tb)
        return 1
    finally:
        sys.stdout.flush()
        sys.stderr.flush()

def run_code(code, argv_json):
    sys.argv = ['-c'] + json.loads(argv_json)
    sys.path.insert(0, os.getcwd())
    try:
        exec(compile(code, '<string>', 'exec'), {'__name__': '__main__'})
        return 0
    except SystemExit as e:
        return _exit_code(e)
    except BaseException:
        et, ev, tb = sys.exc_info()
        traceback.print_exception(et, ev, tb.tb_next if tb else None)
        return 1
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
`;

let py = null;
const send = m => postMessage(m);
const SKIP = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db']);
const sig = u => { let h = 2166136261; for (let i = 0; i < u.length; i++) { h ^= u[i]; h = Math.imul(h, 16777619); } return u.length + ':' + (h >>> 0); };

// Alle bestanden onder /work met een vingerafdruk, om straks te zien wat er is veranderd
function snapshot(dir, base = '') {
  const m = new Map();
  for (const n of py.FS.readdir(dir)) {
    if (n === '.' || n === '..' || SKIP.has(n)) continue;
    const full = dir + '/' + n, rel = base ? base + '/' + n : n;
    if (py.FS.isDir(py.FS.stat(full).mode)) for (const [k, v] of snapshot(full, rel)) m.set(k, v);
    else m.set(rel, sig(py.FS.readFile(full)));
  }
  return m;
}

onmessage = async ({ data }) => {
  if (data.type !== 'run') return;
  let failed = true; const changed = [], deleted = [];
  try {
    if (!py) {
      send({ type: 'status', text: 'Python wordt geladen (de eerste keer duurt even)…' });
      py = await loadPyodide();
      py.runPython(PY);
    }
    py.setStdout({ batched: t => send({ type: 'out', text: t }) });
    py.setStderr({ batched: t => send({ type: 'err', text: t.split('/work/').join('/') }) });
    // Invoer uit een pipe of < bestand: regel voor regel; zonder invoer geeft input() een EOFError
    const invoer = data.stdin == null || data.stdin === '' ? [] : data.stdin.replace(/\n$/, '').split('\n');
    py.setStdin({ stdin: () => (invoer.length ? invoer.shift() : null) });

    // Het project als /work neerzetten; je terminalmap '/' is hier '/work'
    py.FS.chdir('/'); // niet in /work blijven staan, anders kan die map niet worden gewist
    py.runPython("import shutil, os; shutil.rmtree('/work', ignore_errors=True); os.makedirs('/work', exist_ok=True)");
    if (data.zip.byteLength > 22) py.unpackArchive(data.zip, 'zip', { extractDir: '/work' });
    const before = snapshot('/work');
    const cwd = '/work' + (data.cwd === '/' ? '' : data.cwd);
    py.FS.mkdirTree(cwd); py.FS.chdir(cwd);
    py.globals.get('_reset')();

    const load = src => py.loadPackagesFromImports(src, { messageCallback: t => send({ type: 'status', text: t }), errorCallback: t => send({ type: 'err', text: t }) });
    const [a0, ...rest] = data.args;
    let code = 0;
    if (a0 === '--version' || a0 === '-V') send({ type: 'out', text: 'Python ' + py.runPython('import sys; sys.version.split()[0]') + ' (Pyodide)' });
    else if (a0 === '-c') { const src = rest[0] ?? ''; await load(src); code = py.globals.get('run_code')(src, JSON.stringify(rest.slice(1))); }
    else {
      const f = a0.startsWith('/') ? '/work' + a0 : a0;
      if (!py.FS.analyzePath(f).exists) { send({ type: 'err', text: `python3: kan bestand '${a0}' niet openen: bestand bestaat niet` }); code = 2; }
      else { await load(py.FS.readFile(f, { encoding: 'utf8' })); code = py.globals.get('run_file')(f, JSON.stringify(rest)); }
    }
    failed = code !== 0;

    const after = snapshot('/work');
    for (const [p, s] of after) if (before.get(p) !== s) changed.push({ path: p, data: py.FS.readFile('/work/' + p) });
    for (const p of before.keys()) if (!after.has(p)) deleted.push(p);
  } catch (e) {
    send({ type: 'err', text: 'python3: ' + (e.message || e) });
  }
  send({ type: 'done', failed, changed, deleted });
};