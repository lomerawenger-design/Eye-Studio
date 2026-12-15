const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { readGgufMetadata } = require('./gguf-meta');
const { McpManager } = require('./mcp-manager');

const PORT = 47291;
const ENGINE_PORT = 47292;
const HOST = '127.0.0.1';

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const GENERATED_DIR = path.join(DATA_DIR, 'generated');
const WORKSPACE_DIR = path.join(DATA_DIR, 'workspace');
const ENGINE_DIR = path.join(__dirname, 'engine');
const LOCAL_MODELS_DIR = path.join(__dirname, 'models');
const LLAMA_SERVER_EXE = path.join(ENGINE_DIR, 'llama-server.exe');
const CHATS_FILE = path.join(DATA_DIR, 'chats.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const LEGACY_LMS_MODELS_DIR = path.join(os.homedir(), '.lmstudio', 'models');
const LEGACY_LMS_PRESETS_DIR = path.join(os.homedir(), '.lmstudio', 'config-presets');
const DEFAULT_TG_DIR = path.join(__dirname, 'tg-scripts');
const FALLBACK_TG_DIR = path.join(__dirname, 'tg-scripts');

for (const d of [DATA_DIR, GENERATED_DIR, WORKSPACE_DIR, LOCAL_MODELS_DIR, FALLBACK_TG_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

function resolveWorkspaceFile(relName) {
  const clean = String(relName || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return null;
  const target = path.resolve(WORKSPACE_DIR, clean);
  const root = path.resolve(WORKSPACE_DIR);
  const prefix = root.endsWith(path.sep) ? root.toLowerCase() : (root + path.sep).toLowerCase();
  if (!target.toLowerCase().startsWith(prefix)) return null;
  return target;
}

function findPythonExe() {
  const candidates = [
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python314', 'python.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python313', 'python.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe'),
    'python'
  ];
  for (const c of candidates) {
    if (c === 'python' || fs.existsSync(c)) return c;
  }
  return 'python';
}

function runPipInstall({ packages, command } = {}) {
  return new Promise((resolve) => {
    const SAFE_FLAGS = new Set(['-U', '--upgrade', '--pre', '--no-cache-dir', '--user']);
    const PKG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\-\[\],<>=!~]*$/;
    let rawTokens = [];

    if (Array.isArray(packages) && packages.length > 0) {
      rawTokens = packages.map((x) => String(x || '').trim()).filter(Boolean);
    } else if (typeof command === 'string' && command.trim()) {
      const m = command.match(/(?:python3?|py)?\s*(?:-m\s+)?pip3?\s+install\s+([^\r\n;&|`$]+)/i);
      const tail = (m ? m[1] : command).trim();
      rawTokens = tail.split(/\s+/).map((x) => x.replace(/^["']|["']$/g, '')).filter(Boolean);
    }

    const safeArgs = [];
    const pkgNames = [];
    for (const tok of rawTokens) {
      if (SAFE_FLAGS.has(tok)) {
        safeArgs.push(tok);
      } else if (PKG_RE.test(tok) && !tok.startsWith('-')) {
        safeArgs.push(tok);
        pkgNames.push(tok);
      }
    }

    if (pkgNames.length === 0) {
      return resolve({ ok: false, exit_code: 1, stdout: '', stderr: 'Не найдено корректных имён пакетов для pip install', packages: [] });
    }

    const py = findPythonExe();
    const t0 = Date.now();
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' };
    const proc = spawn(py, ['-m', 'pip', 'install', ...safeArgs], { env, windowsHide: true, shell: false });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (rc) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: rc === 0,
        exit_code: rc ?? -1,
        packages: pkgNames,
        pythonExe: py,
        stdout: stdout.slice(-8000),
        stderr: stderr.slice(-8000),
        duration_ms: Date.now() - t0
      });
    };

    const timer = setTimeout(() => {
      try {
        execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => finish(-1));
      } catch {
        try { proc.kill('SIGKILL'); } catch {}
        finish(-1);
      }
    }, 180000);

    proc.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    proc.on('error', (err) => { stderr += String(err.message || err); finish(1); });
    proc.on('close', (codeClose) => finish(codeClose));
  });
}

function runWorkspaceScript(filePath, { timeoutMs = 15000, stdinText = '', openInCmd = false } = {}) {
  return new Promise((resolve) => {
    const ext = path.extname(filePath).toLowerCase();
    const cwd = path.dirname(filePath);
    const t0 = Date.now();

    if (openInCmd && (ext === '.py' || ext === '.bat' || ext === '.cmd' || ext === '.exe')) {
      let cmdLine = '';
      if (ext === '.py') {
        const py = findPythonExe();
        cmdLine = `"${py}" -u "${filePath}"`;
      } else {
        cmdLine = `"${filePath}"`;
      }
      const child = spawn('cmd.exe', ['/c', 'start', '""', 'cmd', '/k', cmdLine], {
        cwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      });
      child.unref();
      return resolve({ ok: true, exit_code: 0, stdout: 'Открыто в окне CMD.', stderr: '', duration_ms: Date.now() - t0 });
    }

    if (ext === '.exe') {
      const child = spawn(filePath, [], { cwd, detached: true, stdio: 'ignore', windowsHide: false });
      child.unref();
      return resolve({ ok: true, exit_code: 0, stdout: `Запущен ${path.basename(filePath)}`, stderr: '', duration_ms: Date.now() - t0 });
    }

    let cmd = '';
    let args = [];
    if (ext === '.py') {
      cmd = findPythonExe();
      args = ['-u', filePath];
    } else if (ext === '.bat' || ext === '.cmd') {
      cmd = 'cmd.exe';
      args = ['/d', '/c', filePath];
    } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      cmd = process.execPath;
      args = [filePath];
    } else {
      return resolve({ ok: false, exit_code: 1, stdout: '', stderr: `Запуск для ${ext} не поддерживается`, duration_ms: 0 });
    }

    const code = fs.readFileSync(filePath, 'utf8');
    const isGui = ext === '.py' && /\b(tkinter|pygame|turtle|PyQt|PySide|customtkinter|gradio|flask|fastapi|uvicorn|http\.server|mainloop\s*\()/i.test(code);
    const effTimeout = isGui ? Math.min(timeoutMs, 4500) : Math.max(2000, Math.min(timeoutMs, 30000));

    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    const proc = spawn(cmd, args, { cwd, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (rc) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const dur = Date.now() - t0;
      if (isGui && timedOut && !stderr.trim()) {
        return resolve({
          ok: true,
          exit_code: 0,
          stdout: stdout.slice(0, 8000),
          stderr: '',
          note: `GUI/серверный скрипт запустился без ошибок (проверен ${(effTimeout / 1000).toFixed(1)}с и закрыт).`,
          gui_detected: true,
          duration_ms: dur
        });
      }
      if (timedOut && !stderr.trim()) {
        stderr = `Таймаут выполнения (${(effTimeout / 1000).toFixed(0)}с) — процесс закрыт.`;
      }
      resolve({
        ok: rc === 0 && !timedOut,
        exit_code: rc ?? -1,
        stdout: stdout.slice(0, 8000),
        stderr: stderr.slice(0, 8000),
        timed_out: timedOut,
        gui_detected: isGui,
        duration_ms: dur
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => finish(-1));
      } catch {
        try { proc.kill('SIGKILL'); } catch {}
        finish(-1);
      }
    }, effTimeout);

    proc.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    proc.on('error', (err) => { stderr += String(err.message || err); finish(1); });
    proc.on('close', (codeClose) => finish(codeClose));

    if (stdinText && proc.stdin.writable) {
      proc.stdin.write(String(stdinText));
    }
    try { proc.stdin.end(); } catch {}
  });
}

function getGeneratedStats() {
  let count = 0;
  let bytes = 0;
  try {
    if (fs.existsSync(GENERATED_DIR)) {
      const entries = fs.readdirSync(GENERATED_DIR, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        try {
          const st = fs.statSync(path.join(GENERATED_DIR, e.name));
          count++;
          bytes += st.size;
        } catch {}
      }
    }
  } catch {}
  return {
    count,
    bytes,
    sizeMB: Number((bytes / (1024 * 1024)).toFixed(2)),
    dir: GENERATED_DIR
  };
}

function clearGeneratedFiles() {
  let deletedCount = 0;
  let freedBytes = 0;
  if (fs.existsSync(GENERATED_DIR)) {
    const entries = fs.readdirSync(GENERATED_DIR, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile()) continue;
      const full = path.join(GENERATED_DIR, e.name);
      try {
        const st = fs.statSync(full);
        fs.unlinkSync(full);
        deletedCount++;
        freedBytes += st.size;
      } catch {}
    }
  }
  return {
    deletedCount,
    freedBytes,
    freedMB: Number((freedBytes / (1024 * 1024)).toFixed(2)),
    remaining: getGeneratedStats()
  };
}

function deleteGeneratedFile(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) return { ok: false, error: 'Не указан путь к файлу' };
  const resolved = path.resolve(clean);
  const genRoot = path.resolve(GENERATED_DIR);
  const prefix = genRoot.endsWith(path.sep) ? genRoot.toLowerCase() : (genRoot + path.sep).toLowerCase();
  if (!resolved.toLowerCase().startsWith(prefix)) {
    return { ok: false, error: 'Удаление разрешено только внутри папки генераций' };
  }
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: 'Файл уже удалён или не найден', remaining: getGeneratedStats() };
  }
  const size = fs.statSync(resolved).size;
  fs.unlinkSync(resolved);
  return {
    ok: true,
    deleted: path.basename(resolved),
    freedMB: Number((size / (1024 * 1024)).toFixed(2)),
    remaining: getGeneratedStats()
  };
}

// === User MCP Servers Manager (reads ~/.lmstudio/mcp.json + local backup data/mcp.json) ===
const mcpManager = new McpManager(DATA_DIR);
mcpManager.connectAll().catch(() => {});

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);

function proxyExternalImage(rawUrl, res, redirects = 3) {
  let u;
  try { u = new URL(rawUrl); } catch { res.writeHead(400); return res.end('Bad URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') { res.writeHead(400); return res.end('Bad protocol'); }
  const mod = u.protocol === 'https:' ? https : http;
  const req = mod.request(
    u,
    {
      method: 'GET',
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      }
    },
    (imgRes) => {
      if (imgRes.statusCode >= 300 && imgRes.statusCode < 400 && imgRes.headers.location && redirects > 0) {
        const next = new URL(imgRes.headers.location, u).toString();
        imgRes.resume();
        return proxyExternalImage(next, res, redirects - 1);
      }
      const ct = imgRes.headers['content-type'] || 'application/octet-stream';
      if (imgRes.statusCode !== 200 || (!ct.startsWith('image/') && !ALLOWED_IMAGE_EXTS.has(path.extname(u.pathname).toLowerCase()))) {
        imgRes.resume();
        res.writeHead(404);
        return res.end('Not an image');
      }
      res.writeHead(200, {
        'Content-Type': ct.startsWith('image/') ? ct : (MIME_TYPES[path.extname(u.pathname).toLowerCase()] || 'image/png'),
        'Cache-Control': 'public, max-age=3600'
      });
      imgRes.pipe(res);
    }
  );
  req.on('timeout', () => { req.destroy(); if (!res.headersSent) { res.writeHead(504); res.end('Timeout'); } });
  req.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end('Fetch error'); } });
  req.end();
}

// === Config (model dirs, API server config, TG scripts dirs) ===
function loadConfig() {
  const defaultDirs = [LOCAL_MODELS_DIR];
  if (fs.existsSync(LEGACY_LMS_MODELS_DIR)) defaultDirs.push(LEGACY_LMS_MODELS_DIR);
  const defaultTgDirs = [];
  if (fs.existsSync(DEFAULT_TG_DIR)) defaultTgDirs.push(DEFAULT_TG_DIR);
  else defaultTgDirs.push(FALLBACK_TG_DIR);

  const defaults = {
    modelDirs: defaultDirs,
    tgDirs: defaultTgDirs,
    apiServer: {
      port: 1234,
      host: '127.0.0.1',
      cors: true,
      jitLoad: true
    }
  };

  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      return {
        modelDirs: Array.isArray(cfg.modelDirs) && cfg.modelDirs.length > 0 ? cfg.modelDirs : defaults.modelDirs,
        tgDirs: Array.isArray(cfg.tgDirs) && cfg.tgDirs.length > 0 ? cfg.tgDirs : defaults.tgDirs,
        apiServer: { ...defaults.apiServer, ...(cfg.apiServer || {}) }
      };
    }
  } catch {}
  return defaults;
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

// === Embedded llama-server state ===
const engine = {
  proc: null,
  status: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
  model: null,
  loadConfig: null,
  error: '',
  logs: [],
  startedAt: 0,
  loadProgress: 0,
  loadStage: '',
  offloadedLayers: 0,
  totalLayers: 0,
  lastLogLine: ''
};

function pushEngineLog(line) {
  const clean = String(line || '').trim();
  if (!clean) return;
  engine.logs.push(clean);
  if (engine.logs.length > 150) engine.logs.shift();
  engine.lastLogLine = clean;

  // Parse real-time loading stages & GPU layer offload from llama-server stderr
  if (engine.status === 'loading') {
    const offMatch = clean.match(/offloaded\s+(\d+)\s*\/\s*(\d+)\s+layers\s+to\s+GPU/i);
    if (offMatch) {
      engine.offloadedLayers = Number(offMatch[1]);
      engine.totalLayers = Number(offMatch[2]);
      engine.loadStage = `Слои в GPU: ${engine.offloadedLayers}/${engine.totalLayers}`;
      engine.loadProgress = Math.max(engine.loadProgress, 58);
      return;
    }
    if (/loading model tensors|llama_model_load_from_file|load_tensors/i.test(clean)) {
      engine.loadStage = 'Загрузка тензоров модели...';
      engine.loadProgress = Math.max(engine.loadProgress, 32);
    } else if (/CUDA|ggml_cuda|RTX/i.test(clean) && engine.loadProgress < 25) {
      engine.loadStage = 'Инициализация CUDA на GPU...';
      engine.loadProgress = Math.max(engine.loadProgress, 18);
    } else if (/kv_cache|KV buffer|llama_context:\s+constructing|graph_reserve/i.test(clean)) {
      engine.loadStage = `Выделение KV-кэша (${engine.loadConfig?.context_length || ''} ctx)...`;
      engine.loadProgress = Math.max(engine.loadProgress, 80);
    } else if (/mmproj|mtmd|clip_model_load/i.test(clean)) {
      engine.loadStage = 'Загрузка Vision-проектора (mmproj)...';
      engine.loadProgress = Math.max(engine.loadProgress, 90);
    } else if (/server is listening|HTTP server listening|all slots are idle/i.test(clean)) {
      engine.loadStage = 'Модель готова!';
      engine.loadProgress = 98;
    } else if (engine.loadProgress < 75) {
      // Smoothly advance subtle tick during long weight reads
      engine.loadProgress = Math.min(72, engine.loadProgress + 1.5);
    }
  }
}

// === Public OpenAI-Compatible Local API Server (LM Studio drop-in replacement) ===
const apiSrv = {
  server: null,
  running: false,
  port: 1234,
  host: '127.0.0.1',
  cors: true,
  jitLoad: true,
  startedAt: 0,
  requestCount: 0,
  logs: []
};

function pushApiLog(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  apiSrv.logs.push({ ts, level, msg: String(msg) });
  if (apiSrv.logs.length > 200) apiSrv.logs.shift();
}

// === Telegram Python Script Runner ===
// Map<scriptPathLower, { path, name, dir, proc, status, pid, startedAt, exitCode, logs[] }>
const tgProcs = new Map();

function pushTgLog(entry, stream, chunk) {
  const lines = chunk.toString('utf8').split(/\r?\n/);
  const ts = new Date().toTimeString().slice(0, 8);
  for (const line of lines) {
    if (!line.trim()) continue;
    entry.logs.push({ ts, stream, text: line });
    if (entry.logs.length > 250) entry.logs.shift();
  }
}

function scanTgScripts() {
  const cfg = loadConfig();
  const scripts = [];
  const seen = new Set();

  for (const dir of cfg.tgDirs) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.py')) continue;
      if (ent.name.startsWith('__')) continue;
      const full = path.join(dir, ent.name);
      const key = full.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const state = tgProcs.get(key);
      scripts.push({
        id: full,
        name: ent.name,
        folder: path.basename(dir),
        dir,
        status: state ? state.status : 'stopped', // 'running' | 'stopped' | 'error'
        pid: state && state.status === 'running' ? state.pid : null,
        startedAt: state && state.status === 'running' ? state.startedAt : 0,
        exitCode: state ? state.exitCode : null,
        logCount: state ? state.logs.length : 0
      });
    }
  }
  scripts.sort((a, b) => a.name.localeCompare(b.name));
  return scripts;
}

function startTgScript(scriptPath) {
  const full = path.resolve(scriptPath);
  if (!fs.existsSync(full) || !full.toLowerCase().endsWith('.py')) {
    throw new Error('Python-скрипт не найден: ' + scriptPath);
  }
  const key = full.toLowerCase();
  const existing = tgProcs.get(key);
  if (existing && existing.status === 'running' && existing.proc) {
    return { ok: true, alreadyRunning: true, pid: existing.pid };
  }

  const cwd = path.dirname(full);
  // Prefer local venv python if present next to script, else system python
  const venvPy = path.join(cwd, '.venv', 'Scripts', 'python.exe');
  const venvPy2 = path.join(cwd, 'venv', 'Scripts', 'python.exe');
  const pythonExe = fs.existsSync(venvPy) ? venvPy : fs.existsSync(venvPy2) ? venvPy2 : 'python.exe';

  const entry = {
    path: full,
    name: path.basename(full),
    dir: cwd,
    proc: null,
    status: 'running',
    pid: null,
    startedAt: Date.now(),
    exitCode: null,
    logs: []
  };

  pushTgLog(entry, 'sys', Buffer.from(`Запуск: ${pythonExe} "${entry.name}" (cwd: ${cwd})`));

  const child = spawn(pythonExe, ['-u', full], {
    cwd,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  entry.proc = child;
  entry.pid = child.pid;
  tgProcs.set(key, entry);

  child.stdout.on('data', (c) => pushTgLog(entry, 'out', c));
  child.stderr.on('data', (c) => pushTgLog(entry, 'err', c));
  child.on('error', (err) => {
    entry.status = 'error';
    entry.proc = null;
    pushTgLog(entry, 'err', Buffer.from(`Ошибка запуска: ${err.message}`));
  });
  child.on('exit', (code, signal) => {
    if (entry.proc === child) {
      entry.proc = null;
      entry.exitCode = code;
      const wasStopped = entry._manualStop;
      entry.status = wasStopped || code === 0 ? 'stopped' : 'error';
      pushTgLog(entry, 'sys', Buffer.from(wasStopped ? 'Скрипт остановлен пользователем.' : `Завершён (код ${code ?? signal})`));
    }
  });

  return { ok: true, pid: child.pid };
}

function stopTgScript(scriptPath) {
  return new Promise((resolve) => {
    const key = path.resolve(scriptPath).toLowerCase();
    const entry = tgProcs.get(key);
    if (!entry || !entry.proc) {
      if (entry) entry.status = 'stopped';
      return resolve({ ok: true });
    }
    entry._manualStop = true;
    const pid = entry.proc.pid;
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
        entry.status = 'stopped';
        entry.proc = null;
        resolve({ ok: true });
      });
    } catch {
      try { entry.proc.kill('SIGTERM'); } catch {}
      entry.status = 'stopped';
      entry.proc = null;
      resolve({ ok: true });
    }
  });
}

async function stopAllTgScripts() {
  for (const [, entry] of tgProcs) {
    if (entry.proc) await stopTgScript(entry.path);
  }
}

// === Helpers ===
function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// === Recursive GGUF Model Scanner ===
function detectQuantization(filename) {
  const m = filename.match(/(UD-)?(IQ[1-4]_[A-Z0-9_]+|Q[2-8]_[A-Z0-9_]+|MXFP4|FP16|BF16|F16|F32)/i);
  return m ? m[0].toUpperCase() : 'GGUF';
}

// Cached GGUF header metadata by path+mtime+size so scans stay instant (<1ms)
const ggufMetaCache = new Map();
function getCachedGgufMeta(filePath, size, mtimeMs) {
  const key = `${filePath.toLowerCase()}|${size}|${mtimeMs}`;
  if (ggufMetaCache.has(key)) return ggufMetaCache.get(key);
  let info = null;
  try {
    info = readGgufMetadata(filePath);
  } catch {}
  ggufMetaCache.set(key, info);
  return info;
}

// === Smart Automatic Optimal Profile Engine (tailored to live GPU VRAM + GGUF metadata) ===
function computeOptimalProfile(model, gpuInfo) {
  const totalVramGB = gpuInfo && gpuInfo.vramTotalMB ? gpuInfo.vramTotalMB / 1024 : 12.0;
  // Keep ~1.3 GB VRAM headroom for Windows DWM / desktop / display
  const usableVramGB = Math.max(4.0, totalVramGB - 1.3);
  const arch = (model.arch || '').toLowerCase();
  const idLower = (model.id || '').toLowerCase();
  const sizeGB = model.sizeGB || 4;
  const mmprojGB = model.vision ? 0.35 : 0;
  const totalModelGB = sizeGB + mmprojGB;
  const maxCtx = model.max_context_length || 32768;
  const blocks = model.block_count || 0;
  const cpuThreads = Math.min(8, Math.max(4, Math.floor(os.cpus().length / 2)));

  // Defaults
  let context_length = Math.min(maxCtx, 32768);
  let gpu_layers = 'all';
  let kv_cache = 'q8_0';
  let flash_attn = true;
  let threads = cpuThreads;
  let batch_size = 2048;
  let ubatch_size = 512;
  let temperature = 0.7;
  let top_p = 0.95;
  let top_k = 40;
  let repeat_penalty = 1.05;
  let label = '';

  // Architecture-tuned sampling defaults
  if (/qwen3\.6|qwen35/.test(arch) || /qwen3\.6/.test(idLower)) {
    temperature = 0.6;
    top_p = 0.95;
    top_k = 20;
    repeat_penalty = 1.05;
  } else if (/qwen/.test(arch) || /qwen/.test(idLower)) {
    temperature = 0.7;
    top_p = 0.95;
    top_k = 20;
    repeat_penalty = 1.05;
  } else if (/gemma/.test(arch) || /gemma/.test(idLower)) {
    temperature = 0.7;
    top_p = 0.95;
    top_k = 64;
    repeat_penalty = 1.05;
  } else if (/gpt-oss/.test(arch) || /gpt-oss/.test(idLower)) {
    temperature = 0.7;
    top_p = 0.95;
    top_k = 40;
    repeat_penalty = 1.05;
  } else if (/deepseek/.test(arch) || /deepseek/.test(idLower)) {
    temperature = 0.6;
    top_p = 0.95;
    top_k = 40;
    repeat_penalty = 1.05;
  }

  // Exact VRAM budget calculation for GPU layers & context window
  if (totalModelGB <= usableVramGB * 0.56) {
    // Fits easily 100% in VRAM with spacious 32K context
    gpu_layers = 'all';
    context_length = Math.min(maxCtx, 32768);
    kv_cache = 'q8_0';
    label = `100% GPU · ${Math.round(context_length / 1024)}K · q8_0`;
  } else if (totalModelGB <= usableVramGB * 0.76) {
    // Fits 100% in VRAM (e.g. 12B Q4_K_M on a 12GB GPU)
    gpu_layers = 'all';
    context_length = Math.min(maxCtx, totalModelGB <= usableVramGB * 0.69 ? 32768 : 16384);
    kv_cache = 'q8_0';
    label = `100% GPU · ${Math.round(context_length / 1024)}K · q8_0`;
  } else {
    // Partial GPU offload (e.g. 20B MXFP4 or 35B MoE on a 12GB GPU)
    // Reserve ~2.1 GB for 32K q8_0 KV cache + compute graph
    const kvAndComputeReserveGB = 2.15;
    const budgetForWeightsGB = Math.max(2.0, usableVramGB - kvAndComputeReserveGB);
    const ratio = Math.max(0.25, Math.min(0.82, budgetForWeightsGB / totalModelGB));
    if (blocks > 0) {
      const ngl = Math.max(1, Math.min(blocks - 1, Math.round(blocks * ratio)));
      gpu_layers = String(ngl);
      label = `${ngl}/${blocks} GPU · ${Math.round(context_length / 1024)}K · q8_0`;
    } else {
      gpu_layers = 'auto';
      label = `Авто GPU · ${Math.round(context_length / 1024)}K · q8_0`;
    }
    context_length = Math.min(maxCtx, 32768);
    kv_cache = 'q8_0';
  }

  if (model.vision) label += ' · Vision';

  return {
    label,
    context_length,
    gpu_layers,
    kv_cache,
    flash_attn,
    threads,
    batch_size,
    ubatch_size,
    temperature,
    top_p,
    top_k,
    repeat_penalty
  };
}

function scanGgufModels(gpuInfo = null) {
  const cfg = loadConfig();
  const seenPaths = new Set();
  const rawFiles = [];

  function walk(dir, depth = 0) {
    if (depth > 6 || !fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.gguf')) {
        const key = full.toLowerCase();
        if (seenPaths.has(key)) continue;
        seenPaths.add(key);
        try {
          const st = fs.statSync(full);
          rawFiles.push({ path: full, dir, name: ent.name, size: st.size, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
  }

  for (const dir of cfg.modelDirs) walk(dir, 0);

  const mmprojByDir = new Map();
  for (const f of rawFiles) {
    if (/mmproj/i.test(f.name)) mmprojByDir.set(f.dir.toLowerCase(), f.path);
  }

  const models = [];
  for (const f of rawFiles) {
    const lower = f.name.toLowerCase();
    if (lower.includes('mmproj')) continue;
    if (lower.includes('embed')) continue;
    if (/-\d{5}-of-\d{5}\.gguf$/i.test(f.name) && !/-00001-of-\d{5}\.gguf$/i.test(f.name)) continue;

    let totalBytes = f.size;
    const splitMatch = f.name.match(/^(.*)-00001-of-(\d{5})\.gguf$/i);
    if (splitMatch) {
      const prefix = splitMatch[1].toLowerCase();
      totalBytes = rawFiles
        .filter((x) => x.dir === f.dir && x.name.toLowerCase().startsWith(prefix) && !x.name.toLowerCase().includes('mmproj'))
        .reduce((acc, x) => acc + x.size, 0);
    }

    const mmprojPath = mmprojByDir.get(f.dir.toLowerCase()) || null;
    const cleanId = f.name.replace(/-00001-of-\d{5}\.gguf$/i, '').replace(/\.gguf$/i, '');
    const meta = getCachedGgufMeta(f.path, f.size, f.mtimeMs);
    const caps = {
      tools: !!(meta && meta.capabilities && meta.capabilities.tools),
      thinking: !!(meta && meta.capabilities && meta.capabilities.thinking),
      vision: !!mmprojPath,
      visionNeedsMmproj: !mmprojPath && !!(meta && meta.capabilities && meta.capabilities.vision)
    };

    const modelObj = {
      id: cleanId,
      name: cleanId,
      fileName: f.name,
      path: f.path,
      mmprojPath,
      vision: caps.vision,
      arch: (meta && meta.arch) || '',
      sizeLabel: (meta && meta.sizeLabel) || '',
      max_context_length: (meta && meta.maxContextLength) || 0,
      block_count: (meta && meta.blockCount) || 0,
      capabilities: caps,
      sizeGB: Number((totalBytes / (1024 ** 3)).toFixed(2)),
      quantization: detectQuantization(f.name),
      state:
        engine.model && engine.model.path === f.path && engine.status === 'ready'
          ? 'loaded'
          : engine.model && engine.model.path === f.path && engine.status === 'loading'
            ? 'loading'
            : 'not-loaded',
      loaded_context_length:
        engine.model && engine.model.path === f.path && engine.loadConfig ? engine.loadConfig.context_length : 0
    };
    modelObj.recommended = computeOptimalProfile(modelObj, gpuInfo);
    models.push(modelObj);
  }

  models.sort((a, b) => a.sizeGB - b.sizeGB);
  return models;
}

// === Engine Lifecycle ===
function probeEngineSlots() {
  return new Promise((resolve) => {
    if (engine.status !== 'ready' || !engine.proc) return resolve(null);
    const req = http.request(
      { hostname: HOST, port: ENGINE_PORT, path: '/slots', method: 'GET', timeout: 1000 },
      (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          try {
            const arr = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const s = Array.isArray(arr) ? arr[0] : arr;
            if (!s) return resolve(null);
            const nt = Array.isArray(s.next_token) ? s.next_token[0] : s.next_token;
            resolve({
              is_processing: !!s.is_processing,
              id_task: s.id_task ?? null,
              n_ctx: s.n_ctx || 0,
              n_prompt_tokens: s.n_prompt_tokens || 0,
              n_prompt_tokens_processed: s.n_prompt_tokens_processed || 0,
              n_decoded: nt ? (nt.n_decoded || 0) : 0
            });
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

function getLatestEngineTps() {
  for (let i = engine.logs.length - 1; i >= 0; i--) {
    const line = engine.logs[i];
    const m1 = line.match(/tg_3s\s*=\s*([\d.]+)\s*t\/s/i) || line.match(/tg\s*=\s*([\d.]+)\s*t\/s/i);
    if (m1) return Number(m1[1]);
    const m2 = line.match(/eval time\s*=.*?([\d.]+)\s*tokens per second/i);
    if (m2) return Number(m2[1]);
  }
  return 0;
}

function probeEngineHealth() {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: HOST, port: ENGINE_PORT, path: '/health', method: 'GET', timeout: 1200 },
      (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => resolve({ status: resp.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: '' }); });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.end();
  });
}

async function stopEngine() {
  const proc = engine.proc;
  engine.proc = null;
  engine.status = 'idle';
  engine.model = null;
  engine.loadConfig = null;
  engine.error = '';
  engine.loadProgress = 0;
  engine.loadStage = '';
  engine.offloadedLayers = 0;
  engine.totalLayers = 0;
  engine.lastLogLine = '';

  if (proc && !proc.killed) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      proc.once('exit', finish);
      try {
        execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => finish());
      } catch {
        try { proc.kill('SIGKILL'); } catch {}
        finish();
      }
      setTimeout(finish, 2000);
    });
  }

  // Also ensure no orphaned llama-server.exe is still holding ENGINE_PORT
  const stale = await probeEngineHealth();
  if (stale.status !== 0) {
    await new Promise((resolve) => {
      execFile('taskkill', ['/IM', 'llama-server.exe', '/F'], { windowsHide: true }, () => resolve());
    });
  }

  // Wait briefly until port is fully released and VRAM freed
  for (let i = 0; i < 12; i++) {
    const h = await probeEngineHealth();
    if (h.status === 0) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  // Invalidate GPU cache so VRAM meter updates immediately after unload!
  gpuCache.ts = 0;
}

async function loadModelInEngine(modelObj, opts = {}) {
  if (!fs.existsSync(LLAMA_SERVER_EXE)) {
    throw new Error('Движок llama-server.exe не найден в папке engine/');
  }

  await stopEngine();

  const contextLength = Math.max(1024, Math.min(262144, Number(opts.context_length) || 16384));
  const gpuLayersRaw = opts.gpu_layers !== undefined && opts.gpu_layers !== '' ? String(opts.gpu_layers).trim() : 'auto';
  const kvCache = ['f16', 'q8_0', 'q4_0'].includes(opts.kv_cache) ? opts.kv_cache : 'q8_0';
  const flashAttn = opts.flash_attn !== false;
  const threads = Math.max(1, Math.min(32, Number(opts.threads) || Math.min(8, Math.max(4, Math.floor(os.cpus().length / 2)))));

  let nglValue = 'auto';
  if (gpuLayersRaw === 'all' || gpuLayersRaw === 'max') nglValue = '999';
  else if (gpuLayersRaw === 'auto') nglValue = 'auto';
  else {
    const num = Number(gpuLayersRaw);
    if (!Number.isNaN(num)) {
      nglValue = num > 0 && num <= 1 ? String(Math.max(1, Math.round(num * 40))) : String(Math.max(0, Math.round(num)));
    }
  }

  const args = [
    '-m', modelObj.path,
    '--alias', modelObj.id,
    '--host', HOST,
    '--port', String(ENGINE_PORT),
    '-c', String(contextLength),
    '-ngl', nglValue,
    '-np', '1',
    '-t', String(threads),
    '--jinja'
  ];

  if (flashAttn) args.push('-fa', 'on');
  if (kvCache !== 'f16') args.push('--cache-type-k', kvCache, '--cache-type-v', kvCache);
  if (opts.batch_size && Number(opts.batch_size) >= 128) args.push('-b', String(Math.round(Number(opts.batch_size))));
  if (opts.ubatch_size && Number(opts.ubatch_size) >= 64) args.push('-ub', String(Math.round(Number(opts.ubatch_size))));
  if (modelObj.mmprojPath && fs.existsSync(modelObj.mmprojPath)) args.push('--mmproj', modelObj.mmprojPath);

  engine.status = 'loading';
  engine.model = modelObj;
  engine.loadConfig = { context_length: contextLength, gpu_layers: nglValue, kv_cache: kvCache, flash_attn: flashAttn, threads };
  engine.error = '';
  engine.logs = [];
  engine.startedAt = Date.now();
  engine.loadProgress = 8;
  engine.loadStage = 'Запуск CUDA-движка...';
  engine.offloadedLayers = 0;
  engine.totalLayers = modelObj.block_count || 0;
  engine.lastLogLine = '';

  pushEngineLog(`Starting llama-server: ${args.join(' ')}`);
  pushApiLog('info', `Загрузка модели ${modelObj.id} (${contextLength} ctx, -ngl ${nglValue}, KV ${kvCache})...`);

  const child = spawn(LLAMA_SERVER_EXE, args, {
    cwd: ENGINE_DIR,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  engine.proc = child;

  child.stdout.on('data', (chunk) => chunk.toString('utf8').split(/\r?\n/).forEach(pushEngineLog));
  child.stderr.on('data', (chunk) => chunk.toString('utf8').split(/\r?\n/).forEach(pushEngineLog));
  child.on('exit', (code, signal) => {
    if (engine.proc === child) {
      engine.proc = null;
      if (engine.status === 'loading' || engine.status === 'ready') {
        engine.status = 'error';
        engine.loadProgress = 0;
        engine.loadStage = 'Ошибка загрузки';
        const tail = engine.logs.slice(-6).join(' | ');
        engine.error = `Движок остановился (код ${code ?? signal}). ${tail}`.slice(0, 320);
        pushApiLog('error', engine.error);
      }
    }
  });

  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    if (engine.proc !== child) {
      throw new Error(engine.error || 'Загрузка отменена');
    }
    const h = await probeEngineHealth();
    if (h.status === 200) {
      engine.status = 'ready';
      engine.loadProgress = 100;
      engine.loadStage = 'Готово!';
      gpuCache.ts = 0; // refresh VRAM right away
      pushApiLog('ok', `Модель ${modelObj.id} готова (${contextLength} ctx, GPU: ${engine.offloadedLayers}/${engine.totalLayers || '?'})`);
      return {
        ok: true,
        model: modelObj.id,
        context_length: contextLength,
        gpu_layers: nglValue,
        offloadedLayers: engine.offloadedLayers,
        totalLayers: engine.totalLayers,
        kv_cache: kvCache,
        vision: modelObj.vision,
        capabilities: modelObj.capabilities
      };
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  await stopEngine();
  throw new Error('Таймаут загрузки модели (180с). Попробуй уменьшить контекст или GPU layers.');
}

// === Streaming Proxy to Embedded llama-server ===
function proxyToEngine(req, res, targetPath, extraCorsHeaders = {}, onFinish = null) {
  if (engine.status !== 'ready' || !engine.proc) {
    if (onFinish) onFinish(503);
    return sendJson(
      res,
      503,
      {
        error: {
          message:
            engine.status === 'loading'
              ? 'Модель ещё загружается в память, подожди пару секунд...'
              : 'Модель не загружена. Выбери GGUF-модель и нажми «Загрузить».'
        }
      },
      extraCorsHeaders
    );
  }

  const headers = { ...req.headers };
  delete headers.host;
  delete headers.origin;
  delete headers.referer;
  delete headers['accept-encoding'];
  headers.connection = 'keep-alive';

  const proxyReq = http.request(
    {
      hostname: HOST,
      port: ENGINE_PORT,
      path: targetPath,
      method: req.method,
      headers
    },
    (proxyRes) => {
      const outHeaders = { ...proxyRes.headers, ...extraCorsHeaders };
      outHeaders['Cache-Control'] = 'no-cache';
      outHeaders['X-Accel-Buffering'] = 'no';
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      proxyRes.on('data', (chunk) => {
        if (!res.writableEnded) res.write(chunk);
      });
      proxyRes.on('end', () => {
        if (!res.writableEnded) res.end();
        if (onFinish) onFinish(proxyRes.statusCode || 200);
      });
      proxyRes.on('error', () => {
        if (!res.writableEnded) res.end();
        if (onFinish) onFinish(502);
      });
    }
  );

  proxyReq.setTimeout(0);

  proxyReq.on('error', (err) => {
    if (onFinish) onFinish(502);
    if (res.writableEnded) return;
    if (!res.headersSent) {
      sendJson(res, 502, { error: { message: `Встроенный движок не ответил (${err.message})` } }, extraCorsHeaders);
    } else {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded && !proxyReq.destroyed) proxyReq.destroy();
  });

  req.pipe(proxyReq);
}

// === Start / Stop Public OpenAI API Server (port 1234 default) ===
function startPublicApiServer(opts = {}) {
  return new Promise(async (resolve, reject) => {
    if (apiSrv.running && apiSrv.server) {
      await stopPublicApiServer();
    }

    const cfg = loadConfig();
    const port = Math.max(1024, Math.min(65535, Number(opts.port || cfg.apiServer.port || 1234)));
    const host = opts.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
    const cors = opts.cors !== undefined ? !!opts.cors : cfg.apiServer.cors !== false;
    const jitLoad = opts.jitLoad !== undefined ? !!opts.jitLoad : cfg.apiServer.jitLoad !== false;

    cfg.apiServer = { port, host, cors, jitLoad };
    saveConfig(cfg);

    const srv = http.createServer(async (req, res) => {
      const t0 = Date.now();
      const corsHeaders = cors
        ? {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization'
          }
        : {};

      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders);
        return res.end();
      }

      apiSrv.requestCount++;
      const urlObj = new URL(req.url, `http://127.0.0.1:${port}`);
      const p = urlObj.pathname;

      if (p === '/health' || p === '/') {
        return sendJson(res, 200, { ok: true, server: 'Eye Studio API', loadedModel: engine.model ? engine.model.id : null }, corsHeaders);
      }

      // OpenAI /v1/models and LM Studio /api/v0/models (loaded model ALWAYS first!)
      if ((p === '/v1/models' || p === '/api/v0/models') && req.method === 'GET') {
        const models = scanGgufModels();
        models.sort((a, b) => {
          if (a.state === 'loaded' && b.state !== 'loaded') return -1;
          if (b.state === 'loaded' && a.state !== 'loaded') return 1;
          return a.sizeGB - b.sizeGB;
        });
        pushApiLog('req', `GET ${p} -> 200 (${models.length} моделей)`);
        const data = models.map((m) => ({
          id: m.id,
          object: 'model',
          owned_by: 'eye-studio',
          type: m.vision ? 'vlm' : 'llm',
          quantization: m.quantization,
          state: m.state,
          loaded_context_length: m.loaded_context_length
        }));
        return sendJson(res, 200, { object: 'list', data }, corsHeaders);
      }

      // Chat completions / completions -> proxy to embedded llama-server (with optional JIT auto-load)
      if (p.startsWith('/v1/')) {
        if (engine.status !== 'ready' && jitLoad) {
          const gpu = await getGpuStats();
          const models = scanGgufModels(gpu);
          if (models.length > 0) {
            const target = models[0];
            pushApiLog('info', `JIT автозагрузка ${target.id} (${target.recommended?.label || 'авто'}) по запросу ${req.method} ${p}...`);
            try {
              await loadModelInEngine(target, target.recommended || { context_length: 16384, gpu_layers: 'auto', kv_cache: 'q8_0', flash_attn: true });
            } catch (e) {
              pushApiLog('error', `JIT ошибка: ${e.message}`);
            }
          }
        }
        pushApiLog('req', `${req.method} ${p} (модель: ${engine.model ? engine.model.id : 'нет'})`);
        return proxyToEngine(req, res, p + urlObj.search, corsHeaders, (code) => {
          const sec = ((Date.now() - t0) / 1000).toFixed(2);
          pushApiLog(code >= 400 ? 'error' : 'ok', `${req.method} ${p} -> ${code} (${sec}с)`);
        });
      }

      sendJson(res, 404, { error: { message: `Unknown endpoint: ${p}` } }, corsHeaders);
    });

    srv.once('error', (err) => {
      pushApiLog('error', `Не удалось запустить сервер на ${host}:${port}: ${err.message}`);
      reject(err);
    });

    srv.listen(port, host, () => {
      apiSrv.server = srv;
      apiSrv.running = true;
      apiSrv.port = port;
      apiSrv.host = host;
      apiSrv.cors = cors;
      apiSrv.jitLoad = jitLoad;
      apiSrv.startedAt = Date.now();
      pushApiLog('ok', `API-сервер запущен на http://${host}:${port}/v1 (CORS: ${cors ? 'вкл' : 'выкл'})`);
      resolve({ ok: true, host, port, cors, jitLoad });
    });
  });
}

function stopPublicApiServer() {
  return new Promise((resolve) => {
    if (!apiSrv.server) {
      apiSrv.running = false;
      return resolve({ ok: true });
    }
    const srv = apiSrv.server;
    apiSrv.server = null;
    apiSrv.running = false;
    srv.close(() => {
      pushApiLog('info', 'API-сервер остановлен');
      resolve({ ok: true });
    });
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
  });
}

// === Live NVIDIA GPU Telemetry ===
let gpuCache = { ts: 0, data: null };
function getGpuStats() {
  return new Promise((resolve) => {
    if (Date.now() - gpuCache.ts < 2500 && gpuCache.data) return resolve(gpuCache.data);
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu', '--format=csv,noheader,nounits'],
      { timeout: 2000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve(gpuCache.data);
        const parts = stdout.trim().split('\n')[0].split(',').map((s) => s.trim());
        if (parts.length >= 5) {
          const data = {
            name: parts[0].replace(/^NVIDIA GeForce\s+/i, ''),
            vramUsedMB: Number(parts[1]) || 0,
            vramTotalMB: Number(parts[2]) || 0,
            utilPct: Number(parts[3]) || 0,
            tempC: Number(parts[4]) || 0
          };
          gpuCache = { ts: Date.now(), data };
          return resolve(data);
        }
        resolve(gpuCache.data);
      }
    );
  });
}

// === Presets (user presets only, cleanly loaded from config-presets) ===
function loadPresets() {
  const results = [];

  if (fs.existsSync(LEGACY_LMS_PRESETS_DIR)) {
    const files = fs.readdirSync(LEGACY_LMS_PRESETS_DIR).filter((f) => f.endsWith('.preset.json'));
    for (const file of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(LEGACY_LMS_PRESETS_DIR, file), 'utf8'));
        const opFields = (raw.operation && raw.operation.fields) || [];
        const loadFields = (raw.load && raw.load.fields) || [];
        const getField = (arr, key) => { const f = arr.find((item) => item.key === key); return f ? f.value : undefined; };
        const topP = getField(opFields, 'llm.prediction.topPSampling');
        const repeatPenalty = getField(opFields, 'llm.prediction.repeatPenalty');
        const offload = getField(loadFields, 'llm.load.llama.acceleration.offloadRatio');
        results.push({
          id: raw.identifier || file,
          name: raw.name || file.replace('.preset.json', ''),
          temperature: getField(opFields, 'llm.prediction.temperature'),
          top_p: topP && typeof topP === 'object' ? (topP.checked ? topP.value : undefined) : topP,
          top_k: getField(opFields, 'llm.prediction.topKSampling'),
          repeat_penalty: repeatPenalty && typeof repeatPenalty === 'object' ? (repeatPenalty.checked ? repeatPenalty.value : undefined) : repeatPenalty,
          system_prompt: getField(opFields, 'llm.prediction.systemPrompt') || '',
          context_length: getField(loadFields, 'llm.load.contextLength'),
          gpu_layers: offload !== undefined ? String(offload) : 'auto',
          kv_cache: 'q8_0'
        });
      } catch {}
    }
  }
  return results;
}

// === Model Store / Marketplace (Hugging Face GGUF Search + Streaming Downloader) ===
const storeDownloads = new Map(); // id -> task state

function fetchJsonHttps(rawUrl, timeoutMs = 12000, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const u = new URL(rawUrl);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        headers: {
          'User-Agent': 'EyeStudio/2.0 (GGUF Model Store)',
          Accept: 'application/json'
        },
        timeout: timeoutMs
      },
      (resp) => {
        if ([301, 302, 303, 307, 308].includes(resp.statusCode) && resp.headers.location && redirectsLeft > 0) {
          resp.resume();
          const nextUrl = new URL(resp.headers.location, rawUrl).toString();
          return fetchJsonHttps(nextUrl, timeoutMs, redirectsLeft - 1).then(resolve, reject);
        }
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (resp.statusCode < 200 || resp.statusCode >= 300) {
            return reject(new Error(`Hugging Face HTTP ${resp.statusCode}: ${text.slice(0, 180)}`));
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error('Некорректный JSON от Hugging Face'));
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); reject(new Error('Таймаут запроса к Hugging Face')); });
    req.on('error', reject);
  });
}

function inferStoreBadges(repoId, tags = []) {
  const s = `${repoId} ${(tags || []).join(' ')}`.toLowerCase();
  const vision =
    /\b(vl|vision|llava|pixtral|minicpm-v|internvl|smolvlm|molmo|qwen2\.5-vl|qwen3-vl|gemma[-_.]?3[-_.]?(4|12|27)b|gemma[-_.]?4)\b/i.test(s) ||
    (tags || []).includes('image-text-to-text');
  const thinking = /\b(r1|qwq|qwen3|qwen4|thinking|reason|deepseek-r1|gpt-oss|o1|o3)\b/i.test(s);
  const coding = /\b(coder|code|devstral|codestral|starcoder|qwen2\.5-coder|qwen3-coder)\b/i.test(s);
  const tools = /\b(instruct|qwen|llama|mistral|gemma|hermes|gpt-oss|phi|deepseek|command)\b/i.test(s);
  return { vision, thinking, coding, tools };
}

function extractParamLabel(repoId) {
  const m = String(repoId || '').match(/(?:^|[-_/.])(\d+(?:\.\d+)?[bBmM])(?:[-_/.]|$)/);
  return m ? m[1].toUpperCase() : '';
}

function computeGpuFit(sizeGB, gpu) {
  const vramGB = gpu && gpu.vramTotalMB ? gpu.vramTotalMB / 1024 : 0;
  if (!vramGB) return { level: 'unknown', label: `${sizeGB} ГБ` };
  if (sizeGB <= vramGB * 0.78) return { level: 'full', label: '100% GPU' };
  if (sizeGB <= vramGB * 1.38) return { level: 'partial', label: 'Гибрид GPU+RAM' };
  return { level: 'ram', label: 'В основном RAM' };
}

function normalizeHfItem(item, installedLowerNames) {
  const id = item.id || item.modelId || '';
  const [author = '', ...rest] = id.split('/');
  const name = rest.join('/') || id;
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const badges = inferStoreBadges(id, tags);
  const cleanNeedle = name.toLowerCase().replace(/-?gguf$/i, '');
  const installed = installedLowerNames.some((ln) => ln.includes(cleanNeedle) || cleanNeedle.includes(ln.replace(/\.gguf$/i, '').split('-q')[0]));
  return {
    id,
    author,
    name,
    paramLabel: extractParamLabel(name),
    downloads: Number(item.downloads || 0),
    likes: Number(item.likes || 0),
    lastModified: item.lastModified || '',
    pipelineTag: item.pipeline_tag || '',
    badges,
    installed,
    url: `https://huggingface.co/${id}`
  };
}

async function searchHfStoreModels({ q, category, sort, limit, localModels, gpu }) {
  const installedLowerNames = (localModels || []).map((m) => String(m.fileName || m.id || '').toLowerCase());
  const sortKey = ['downloads', 'likes', 'lastModified'].includes(sort) ? sort : 'downloads';

  let queries = [];
  if (q) {
    queries = [`https://huggingface.co/api/models?search=${encodeURIComponent(q)}&filter=gguf&sort=${encodeURIComponent(sortKey)}&direction=-1&limit=${limit}`];
  } else if (category === 'coding') {
    queries = [
      `https://huggingface.co/api/models?search=coder&filter=gguf&sort=${sortKey}&direction=-1&limit=16`,
      `https://huggingface.co/api/models?search=Qwen3-Coder&filter=gguf&sort=downloads&direction=-1&limit=10`,
      `https://huggingface.co/api/models?search=Devstral&filter=gguf&sort=downloads&direction=-1&limit=8`
    ];
  } else if (category === 'vision') {
    queries = [
      `https://huggingface.co/api/models?search=VL&filter=gguf&sort=${sortKey}&direction=-1&limit=14`,
      `https://huggingface.co/api/models?search=gemma-3&filter=gguf&sort=downloads&direction=-1&limit=10`,
      `https://huggingface.co/api/models?search=gemma-4&filter=gguf&sort=downloads&direction=-1&limit=10`
    ];
  } else if (category === 'thinking') {
    queries = [
      `https://huggingface.co/api/models?search=Qwen3&filter=gguf&sort=${sortKey}&direction=-1&limit=14`,
      `https://huggingface.co/api/models?search=DeepSeek-R1&filter=gguf&sort=downloads&direction=-1&limit=12`,
      `https://huggingface.co/api/models?search=gpt-oss&filter=gguf&sort=downloads&direction=-1&limit=8`
    ];
  } else if (category === 'small') {
    queries = [
      `https://huggingface.co/api/models?search=4B&filter=gguf&sort=${sortKey}&direction=-1&limit=12`,
      `https://huggingface.co/api/models?search=3B&filter=gguf&sort=${sortKey}&direction=-1&limit=12`,
      `https://huggingface.co/api/models?search=1.5B&filter=gguf&sort=${sortKey}&direction=-1&limit=8`
    ];
  } else {
    // Featured / All top GGUF models
    queries = [
      `https://huggingface.co/api/models?filter=gguf&sort=${sortKey}&direction=-1&limit=32`
    ];
  }

  const settled = await Promise.allSettled(queries.map((u) => fetchJsonHttps(u, 12000)));
  const seen = new Set();
  let items = [];
  for (const r of settled) {
    if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue;
    for (const raw of r.value) {
      const id = raw && (raw.id || raw.modelId);
      if (!id || seen.has(id)) continue;
      // Skip non-LLM audio/embedding/whisper repos in general browse unless user explicitly searched
      if (!q && /\b(whisper|embed|bge|nomic-embed|rerank|audio\.cpp|tts|bark|kokoro|flux|sdxl|sd3|stable-diffusion|yolo)\b/i.test(id)) {
        continue;
      }
      seen.add(id);
      items.push(normalizeHfItem(raw, installedLowerNames));
    }
  }

  // Fallback search without strict gguf tag filter if user typed a specific model name
  if (q && items.length < 4) {
    try {
      const fb = await fetchJsonHttps(
        `https://huggingface.co/api/models?search=${encodeURIComponent(q + ' gguf')}&sort=${sortKey}&direction=-1&limit=${limit}`,
        12000
      );
      if (Array.isArray(fb)) {
        for (const raw of fb) {
          const id = raw && (raw.id || raw.modelId);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          items.push(normalizeHfItem(raw, installedLowerNames));
        }
      }
    } catch {}
  }

  // Sort combined items
  if (sortKey === 'likes') items.sort((a, b) => b.likes - a.likes);
  else if (sortKey === 'lastModified') items.sort((a, b) => String(b.lastModified).localeCompare(String(a.lastModified)));
  else items.sort((a, b) => b.downloads - a.downloads);

  return {
    items: items.slice(0, limit),
    gpu: gpu ? { name: gpu.name, vramTotalMB: gpu.vramTotalMB, vramUsedMB: gpu.vramUsedMB } : null,
    modelsDir: LOCAL_MODELS_DIR
  };
}

async function getHfRepoGgufFiles(repo, localModels, gpu) {
  const rootEntries = await fetchJsonHttps(`https://huggingface.co/api/models/${repo}/tree/main`, 14000);
  if (!Array.isArray(rootEntries)) throw new Error('Неожиданный ответ Hugging Face tree API');

  let allFiles = rootEntries.filter((e) => e && e.type === 'file');
  // Check up to 6 subdirectories if repo organizes quants into subfolders (e.g. unsloth split quants)
  const subDirs = rootEntries
    .filter((e) => e && e.type === 'directory' && !e.path.startsWith('.'))
    .slice(0, 6);
  if (subDirs.length > 0 && allFiles.filter((f) => /\.gguf$/i.test(f.path)).length < 4) {
    const subRes = await Promise.allSettled(
      subDirs.map((d) => fetchJsonHttps(`https://huggingface.co/api/models/${repo}/tree/main/${encodeURIComponent(d.path)}`, 10000))
    );
    for (const sr of subRes) {
      if (sr.status === 'fulfilled' && Array.isArray(sr.value)) {
        allFiles = allFiles.concat(sr.value.filter((e) => e && e.type === 'file'));
      }
    }
  }

  const ggufEntries = allFiles.filter((f) => /\.gguf$/i.test(f.path));
  const localFileNames = new Set((localModels || []).map((m) => String(m.fileName || '').toLowerCase()));

  const mmprojFiles = ggufEntries
    .filter((f) => /mmproj/i.test(f.path))
    .map((f) => {
      const sizeBytes = Number(f.size || (f.lfs && f.lfs.size) || 0);
      const base = path.basename(f.path);
      return {
        path: f.path,
        filename: base,
        sizeBytes,
        sizeGB: Number((sizeBytes / (1024 ** 3)).toFixed(2)),
        installed: localFileNames.has(base.toLowerCase())
      };
    })
    .sort((a, b) => {
      const score = (x) => (/bf16|f16/i.test(x.filename) ? 0 : /q8/i.test(x.filename) ? 1 : 2);
      return score(a) - score(b) || a.sizeBytes - b.sizeBytes;
    });

  // Group split GGUF shards (e.g. model-Q4_K_M-00001-of-00003.gguf)
  const rawModels = ggufEntries.filter((f) => !/mmproj/i.test(f.path));
  const shardGroups = new Map();
  const singleFiles = [];
  for (const f of rawModels) {
    const m = f.path.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i);
    if (m) {
      const key = m[1];
      if (!shardGroups.has(key)) shardGroups.set(key, []);
      shardGroups.get(key).push({ entry: f, partNum: Number(m[2]), totalParts: Number(m[3]) });
    } else {
      singleFiles.push(f);
    }
  }

  const variants = [];
  for (const f of singleFiles) {
    const sizeBytes = Number(f.size || (f.lfs && f.lfs.size) || 0);
    const sizeGB = Number((sizeBytes / (1024 ** 3)).toFixed(2));
    const base = path.basename(f.path);
    const quant = detectQuantization(base);
    variants.push({
      path: f.path,
      filename: base,
      parts: [f.path],
      partCount: 1,
      quant,
      sizeBytes,
      sizeGB,
      gpuFit: computeGpuFit(sizeGB, gpu),
      installed: localFileNames.has(base.toLowerCase())
    });
  }

  for (const [, arr] of shardGroups) {
    arr.sort((a, b) => a.partNum - b.partNum);
    const first = arr[0].entry;
    const totalBytes = arr.reduce((sum, x) => sum + Number(x.entry.size || (x.entry.lfs && x.entry.lfs.size) || 0), 0);
    const sizeGB = Number((totalBytes / (1024 ** 3)).toFixed(2));
    const base = path.basename(first.path);
    const quant = detectQuantization(base);
    variants.push({
      path: first.path,
      filename: base,
      parts: arr.map((x) => x.entry.path),
      partCount: arr.length,
      quant,
      sizeBytes: totalBytes,
      sizeGB,
      gpuFit: computeGpuFit(sizeGB, gpu),
      installed: localFileNames.has(base.toLowerCase())
    });
  }

  variants.sort((a, b) => a.sizeBytes - b.sizeBytes);

  // Pick one recommended quant (prefer Q4_K_M / UD-Q4_K_XL / IQ4_XS that fits GPU best)
  const vramGB = gpu && gpu.vramTotalMB ? gpu.vramTotalMB / 1024 : 12;
  let recIdx = variants.findIndex((v) => /^Q4_K_M$/i.test(v.quant) && v.sizeGB <= vramGB * 1.15);
  if (recIdx === -1) recIdx = variants.findIndex((v) => /Q4_K_M|UD-Q4_K_XL|IQ4_XS/i.test(v.filename));
  if (recIdx === -1) recIdx = variants.findIndex((v) => v.sizeGB <= vramGB * 0.85);
  if (recIdx !== -1) variants[recIdx].recommended = true;

  return {
    repo,
    url: `https://huggingface.co/${repo}`,
    variants,
    mmprojFiles,
    gpu: gpu ? { name: gpu.name, vramTotalMB: gpu.vramTotalMB, vramUsedMB: gpu.vramUsedMB } : null,
    modelsDir: LOCAL_MODELS_DIR
  };
}

function getStoreDownloadsSnapshot() {
  const list = [];
  for (const [, task] of storeDownloads) {
    list.push({
      id: task.id,
      repo: task.repo,
      filename: task.filename,
      currentFile: task.currentFile,
      totalFiles: task.queue.length,
      completedFiles: task.completedFiles,
      status: task.status,
      downloadedBytes: task.downloadedBytes,
      totalBytes: task.totalBytes,
      percent: task.totalBytes > 0 ? Math.min(100, Number(((task.downloadedBytes / task.totalBytes) * 100).toFixed(1))) : 0,
      speedMBs: task.speedMBs,
      etaSec: task.etaSec,
      destPath: task.destPath,
      error: task.error || '',
      startedAt: task.startedAt
    });
  }
  return list.sort((a, b) => b.startedAt - a.startedAt);
}

function downloadSingleFileStream(url, destFile, task, baseOffsetBytes, redirectsLeft = 6) {
  return new Promise((resolve, reject) => {
    if (task.cancelled) return reject(new Error('Отменено пользователем'));
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const partFile = destFile + '.part';
    fs.mkdirSync(path.dirname(destFile), { recursive: true });

    const req = mod.get(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        headers: { 'User-Agent': 'EyeStudio/2.0 (GGUF Downloader)' }
      },
      (resp) => {
        if ([301, 302, 303, 307, 308].includes(resp.statusCode) && resp.headers.location && redirectsLeft > 0) {
          resp.resume();
          const nextUrl = new URL(resp.headers.location, url).toString();
          return downloadSingleFileStream(nextUrl, destFile, task, baseOffsetBytes, redirectsLeft - 1).then(resolve, reject);
        }
        if (resp.statusCode < 200 || resp.statusCode >= 300) {
          resp.resume();
          return reject(new Error(`HTTP ${resp.statusCode} при скачивании ${path.basename(destFile)}`));
        }

        const contentLen = Number(resp.headers['content-length'] || 0);
        if (contentLen > 0 && task.totalBytes < baseOffsetBytes + contentLen) {
          task.totalBytes = baseOffsetBytes + contentLen;
        }

        const ws = fs.createWriteStream(partFile);
        task.activeStream = ws;
        let fileGot = 0;
        let lastTs = Date.now();
        let lastBytes = task.downloadedBytes;

        resp.on('data', (chunk) => {
          if (task.cancelled) {
            req.destroy();
            ws.destroy();
            return;
          }
          fileGot += chunk.length;
          task.downloadedBytes = baseOffsetBytes + fileGot;
          const now = Date.now();
          if (now - lastTs >= 500) {
            const dt = (now - lastTs) / 1000;
            const dBytes = task.downloadedBytes - lastBytes;
            const spd = dBytes / (1024 * 1024) / Math.max(0.1, dt);
            task.speedMBs = Number(spd.toFixed(1));
            const rem = Math.max(0, task.totalBytes - task.downloadedBytes);
            task.etaSec = spd > 0.05 ? Math.round(rem / (spd * 1024 * 1024)) : 0;
            lastTs = now;
            lastBytes = task.downloadedBytes;
          }
        });

        resp.pipe(ws);

        ws.on('finish', () => {
          ws.close(() => {
            task.activeStream = null;
            if (task.cancelled) {
              try { fs.unlinkSync(partFile); } catch {}
              return reject(new Error('Отменено пользователем'));
            }
            try {
              if (fs.existsSync(destFile)) fs.unlinkSync(destFile);
              fs.renameSync(partFile, destFile);
              resolve(fileGot);
            } catch (err) {
              reject(err);
            }
          });
        });

        const onErr = (err) => {
          task.activeStream = null;
          try { ws.destroy(); } catch {}
          try { if (fs.existsSync(partFile)) fs.unlinkSync(partFile); } catch {}
          reject(err);
        };
        resp.on('error', onErr);
        ws.on('error', onErr);
      }
    );

    task.activeReq = req;
    req.on('error', (err) => {
      if (task.cancelled) return reject(new Error('Отменено пользователем'));
      reject(err);
    });
  });
}

function startStoreDownload({ repo, filename, parts, mmprojPath, totalBytes }) {
  const cleanRepo = String(repo || '').trim();
  if (!cleanRepo || !/^[\w.-]+\/[\w.-]+$/.test(cleanRepo)) {
    return { ok: false, error: 'Некорректный repo' };
  }
  const partList = Array.isArray(parts) && parts.length > 0 ? parts.map((p) => String(p).trim()).filter(Boolean) : [String(filename || '').trim()].filter(Boolean);
  if (partList.length === 0) return { ok: false, error: 'Не указан файл для скачивания' };

  const queue = [...partList];
  if (mmprojPath && String(mmprojPath).trim()) {
    queue.push(String(mmprojPath).trim());
  }

  const primaryBase = path.basename(partList[0]);
  const taskId = `${cleanRepo}::${primaryBase}`;
  const existing = storeDownloads.get(taskId);
  if (existing && existing.status === 'downloading') {
    return { ok: true, id: taskId, alreadyDownloading: true };
  }

  const [author, repoName] = cleanRepo.split('/');
  const safeDir = path.join(LOCAL_MODELS_DIR, author.replace(/[^\w.-]/g, '_'), repoName.replace(/[^\w.-]/g, '_'));
  const mainDest = path.join(safeDir, primaryBase);

  const task = {
    id: taskId,
    repo: cleanRepo,
    filename: primaryBase,
    currentFile: primaryBase,
    queue,
    completedFiles: 0,
    status: 'downloading',
    downloadedBytes: 0,
    totalBytes: Number(totalBytes || 0),
    speedMBs: 0,
    etaSec: 0,
    destPath: mainDest,
    error: '',
    cancelled: false,
    activeReq: null,
    activeStream: null,
    startedAt: Date.now()
  };
  storeDownloads.set(taskId, task);

  // Run sequential streaming download in background
  (async () => {
    let offset = 0;
    try {
      for (const relFile of queue) {
        if (task.cancelled) throw new Error('Отменено пользователем');
        const base = path.basename(relFile);
        task.currentFile = base;
        const dest = path.join(safeDir, base);
        const encodedRel = relFile.split('/').map(encodeURIComponent).join('/');
        const url = `https://huggingface.co/${cleanRepo}/resolve/main/${encodedRel}?download=true`;
        const got = await downloadSingleFileStream(url, dest, task, offset);
        offset += got;
        task.completedFiles++;
      }
      task.status = 'done';
      task.speedMBs = 0;
      task.etaSec = 0;
      if (task.totalBytes < task.downloadedBytes) task.totalBytes = task.downloadedBytes;
    } catch (err) {
      if (task.cancelled) {
        task.status = 'cancelled';
        task.error = '';
      } else {
        task.status = 'error';
        task.error = err.message || String(err);
      }
      task.speedMBs = 0;
      task.etaSec = 0;
    } finally {
      task.activeReq = null;
      task.activeStream = null;
    }
  })();

  return { ok: true, id: taskId, destPath: mainDest };
}

function cancelStoreDownload(id) {
  const task = storeDownloads.get(String(id || ''));
  if (!task) return { ok: false, error: 'Загрузка не найдена' };
  task.cancelled = true;
  task.status = 'cancelled';
  try { if (task.activeReq) task.activeReq.destroy(); } catch {}
  try { if (task.activeStream) task.activeStream.destroy(); } catch {}
  // Clean up any partial .part file
  try {
    const dir = path.dirname(task.destPath);
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.part')) {
          try { fs.unlinkSync(path.join(dir, f)); } catch {}
        }
      }
    }
  } catch {}
  return { ok: true, id: task.id };
}

function deleteLocalModelFile(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) return { ok: false, error: 'Не указан путь' };
  const resolved = path.resolve(clean);
  if (!/\.gguf$/i.test(resolved)) return { ok: false, error: 'Можно удалять только .gguf файлы' };
  if (engine.model && engine.model.path && path.resolve(engine.model.path).toLowerCase() === resolved.toLowerCase()) {
    return { ok: false, error: 'Сначала выгрузи эту модель из памяти GPU' };
  }
  const cfg = loadConfig();
  const allowedRoots = [LOCAL_MODELS_DIR, ...(cfg.modelDirs || [])].map((d) => {
    const r = path.resolve(d).toLowerCase();
    return r.endsWith(path.sep) ? r : r + path.sep;
  });
  if (!allowedRoots.some((root) => resolved.toLowerCase().startsWith(root))) {
    return { ok: false, error: 'Файл находится вне папок моделей' };
  }
  if (!fs.existsSync(resolved)) return { ok: false, error: 'Файл не найден' };
  const size = fs.statSync(resolved).size;
  fs.unlinkSync(resolved);
  return { ok: true, deleted: path.basename(resolved), freedGB: Number((size / (1024 ** 3)).toFixed(2)) };
}

// === Main Eye Studio UI HTTP Server ===
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = urlObj.pathname;

  // 1. Proxy /llm/* (and /lm/*) to embedded llama-server
  if (pathname.startsWith('/llm/')) return proxyToEngine(req, res, pathname.slice(4) + urlObj.search);
  if (pathname.startsWith('/lm/')) return proxyToEngine(req, res, pathname.slice(3) + urlObj.search);

  // 2. Full Status
  if (pathname === '/api/status' && req.method === 'GET') {
    const gpu = await getGpuStats();
    const models = scanGgufModels(gpu);
    const cfg = loadConfig();
    return sendJson(res, 200, {
      standalone: true,
      engineInstalled: fs.existsSync(LLAMA_SERVER_EXE),
      engineStatus: engine.status,
      engineError: engine.error,
      loadProgress: engine.loadProgress,
      loadStage: engine.loadStage,
      offloadedLayers: engine.offloadedLayers,
      totalLayers: engine.totalLayers,
      lastLogLine: engine.lastLogLine,
      loadElapsedSec: engine.status === 'loading' && engine.startedAt ? Number(((Date.now() - engine.startedAt) / 1000).toFixed(1)) : 0,
      loadedModel: engine.model
        ? {
            id: engine.model.id,
            sizeGB: engine.model.sizeGB,
            quantization: engine.model.quantization,
            vision: engine.model.vision,
            arch: engine.model.arch,
            max_context_length: engine.model.max_context_length,
            block_count: engine.model.block_count,
            capabilities: engine.model.capabilities,
            offloadedLayers: engine.offloadedLayers,
            totalLayers: engine.totalLayers,
            ...(engine.loadConfig || {})
          }
        : null,
      models,
      gpu,
      modelDirs: cfg.modelDirs,
      tgDirs: cfg.tgDirs,
      tgScripts: scanTgScripts(),
      apiServer: {
        running: apiSrv.running,
        port: apiSrv.running ? apiSrv.port : cfg.apiServer.port,
        host: apiSrv.running ? apiSrv.host : cfg.apiServer.host,
        cors: apiSrv.running ? apiSrv.cors : cfg.apiServer.cors,
        jitLoad: apiSrv.running ? apiSrv.jitLoad : cfg.apiServer.jitLoad,
        requestCount: apiSrv.requestCount,
        startedAt: apiSrv.startedAt
      },
      generatedStats: getGeneratedStats(),
      activeDownloads: getStoreDownloadsSnapshot()
    });
  }

  // 3. Load / Unload GGUF model (auto-applies optimal GPU profile if use_optimal or fields omitted)
  if (pathname === '/api/models/load' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const modelId = String(body.model || '').trim();
      const gpu = await getGpuStats();
      const target = scanGgufModels(gpu).find((m) => m.id === modelId || m.path === modelId);
      if (!target) return sendJson(res, 404, { ok: false, error: 'GGUF-модель не найдена на диске' });
      const opt = target.recommended || {};
      const mergedOpts = body.use_optimal
        ? { ...opt, ...body, context_length: opt.context_length, gpu_layers: opt.gpu_layers, kv_cache: opt.kv_cache, flash_attn: opt.flash_attn, threads: opt.threads, batch_size: opt.batch_size, ubatch_size: opt.ubatch_size }
        : { ...opt, ...body };
      const result = await loadModelInEngine(target, mergedOpts);
      return sendJson(res, 200, { ...result, recommended: opt });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message, logs: engine.logs.slice(-10) });
    }
  }

  if (pathname === '/api/models/unload' && req.method === 'POST') {
    await stopEngine();
    const gpu = await getGpuStats();
    return sendJson(res, 200, { ok: true, gpu });
  }

  if (pathname === '/api/models/cancel' && req.method === 'POST') {
    await stopEngine();
    pushApiLog('info', 'Загрузка модели отменена пользователем');
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/engine/progress' && req.method === 'GET') {
    return sendJson(res, 200, {
      status: engine.status,
      model: engine.model ? engine.model.id : null,
      progress: engine.loadProgress,
      stage: engine.loadStage,
      offloadedLayers: engine.offloadedLayers,
      totalLayers: engine.totalLayers,
      lastLogLine: engine.lastLogLine,
      elapsedSec: engine.startedAt ? Number(((Date.now() - engine.startedAt) / 1000).toFixed(1)) : 0,
      error: engine.error
    });
  }

  // 3b. User MCP Tools (from mcp.json: filesystem, pc-explorer, pc-worker, web-search, etc.)
  if (pathname === '/api/tools' && req.method === 'GET') {
    if (!mcpManager.initialized) {
      await mcpManager.connectAll();
    }
    return sendJson(res, 200, mcpManager.getSnapshot());
  }

  if (pathname === '/api/tools/reload' && req.method === 'POST') {
    const snap = await mcpManager.connectAll(true);
    return sendJson(res, 200, { ok: true, ...snap });
  }

  if (pathname === '/api/tools/exec' && req.method === 'POST') {
    const t0 = Date.now();
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const name = String(body.name || '').trim();
      const args = body.arguments && typeof body.arguments === 'object' ? body.arguments : {};
      const out = await mcpManager.callTool(name, args);
      return sendJson(res, 200, {
        ok: !out.isError,
        name,
        result: out.text,
        durationMs: Date.now() - t0
      });
    } catch (e) {
      return sendJson(res, 200, {
        ok: false,
        error: e.message,
        result: `Ошибка MCP: ${e.message}`,
        durationMs: Date.now() - t0
      });
    }
  }

  // 4. Public OpenAI API Server endpoints
  if (pathname === '/api/apiserver/start' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const resStart = await startPublicApiServer(body);
      return sendJson(res, 200, resStart);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/apiserver/stop' && req.method === 'POST') {
    await stopPublicApiServer();
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/apiserver/logs' && req.method === 'GET') {
    const [slot, gpu] = await Promise.all([probeEngineSlots(), getGpuStats()]);
    return sendJson(res, 200, {
      running: apiSrv.running,
      engineStatus: engine.status,
      loadedModel: engine.model
        ? {
            id: engine.model.id,
            quantization: engine.model.quantization,
            sizeGB: engine.model.sizeGB,
            context_length: engine.loadConfig ? engine.loadConfig.context_length : 0,
            kv_cache: engine.loadConfig ? engine.loadConfig.kv_cache : '',
            vision: engine.model.vision
          }
        : null,
      slot,
      liveTps: getLatestEngineTps(),
      gpu,
      logs: apiSrv.logs,
      engineLogs: engine.logs.slice(-50)
    });
  }

  if (pathname === '/api/apiserver/logs/clear' && req.method === 'POST') {
    apiSrv.logs = [];
    return sendJson(res, 200, { ok: true });
  }

  // 5. Telegram Python Scripts endpoints
  if (pathname === '/api/tg/scripts' && req.method === 'GET') {
    return sendJson(res, 200, { scripts: scanTgScripts(), tgDirs: loadConfig().tgDirs });
  }

  if (pathname === '/api/tg/run' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const r = startTgScript(body.path);
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/tg/stop' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const r = await stopTgScript(body.path);
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/tg/logs' && req.method === 'GET') {
    const p = urlObj.searchParams.get('path') || '';
    const entry = tgProcs.get(path.resolve(p).toLowerCase());
    return sendJson(res, 200, {
      status: entry ? entry.status : 'stopped',
      pid: entry ? entry.pid : null,
      logs: entry ? entry.logs : []
    });
  }

  if (pathname === '/api/tg/dirs' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const cfg = loadConfig();
      if (body.add) {
        const dir = String(body.add).trim();
        if (!fs.existsSync(dir)) return sendJson(res, 400, { ok: false, error: 'Папка не существует' });
        if (!cfg.tgDirs.includes(dir)) cfg.tgDirs.push(dir);
      }
      if (body.remove) {
        cfg.tgDirs = cfg.tgDirs.filter((d) => d !== body.remove);
      }
      saveConfig(cfg);
      return sendJson(res, 200, { ok: true, tgDirs: cfg.tgDirs, scripts: scanTgScripts() });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // 6. Model dirs
  if (pathname === '/api/model-dirs' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const cfg = loadConfig();
      if (body.add) {
        const dir = String(body.add).trim();
        if (!fs.existsSync(dir)) return sendJson(res, 400, { ok: false, error: 'Папка не существует' });
        if (!cfg.modelDirs.includes(dir)) cfg.modelDirs.push(dir);
      }
      if (body.remove) cfg.modelDirs = cfg.modelDirs.filter((d) => d !== body.remove);
      saveConfig(cfg);
      return sendJson(res, 200, { ok: true, modelDirs: cfg.modelDirs, models: scanGgufModels() });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // 7. Presets & Chats & Health
  if (pathname === '/api/presets' && req.method === 'GET') return sendJson(res, 200, { presets: loadPresets() });

  if (pathname === '/api/chats' && req.method === 'GET') {
    try {
      if (fs.existsSync(CHATS_FILE)) return sendJson(res, 200, JSON.parse(fs.readFileSync(CHATS_FILE, 'utf8')));
    } catch {}
    return sendJson(res, 200, { chats: [] });
  }

  if (pathname === '/api/chats' && req.method === 'POST') {
    try {
      const parsed = JSON.parse((await readBody(req)).toString('utf8'));
      fs.writeFileSync(CHATS_FILE, JSON.stringify(parsed, null, 2), 'utf8');
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, pid: process.pid, standalone: true, apiServerRunning: apiSrv.running });
  }

  // 7b. Serve local images (generated images, Blender renders, screenshots) & proxy external images cleanly
  if (pathname === '/api/local-image' && req.method === 'GET') {
    const rawPath = urlObj.searchParams.get('path') || '';
    const resolved = path.resolve(rawPath);
    const ext = path.extname(resolved).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext) || !fs.existsSync(resolved)) {
      res.writeHead(404);
      return res.end('Image not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'image/png',
      'Cache-Control': 'no-cache'
    });
    return fs.createReadStream(resolved).pipe(res);
  }

  if (pathname === '/api/img-proxy' && req.method === 'GET') {
    const rawUrl = urlObj.searchParams.get('url') || '';
    return proxyExternalImage(rawUrl, res);
  }

  // 7c. Manage generated images on disk (stats, delete one, clear all)
  if (pathname === '/api/generated/stats' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ...getGeneratedStats() });
  }

  if (pathname === '/api/generated/clear' && req.method === 'POST') {
    try {
      const r = clearGeneratedFiles();
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/generated/delete' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const r = deleteGeneratedFile(body.path);
      return sendJson(res, r.ok ? 200 : 400, r);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // 7d. Interactive Chat Workspace Files (serve HTML/SVG previews, read, save, run .py/.js cleanly)
  if (pathname.startsWith('/api/workspace/file/') && req.method === 'GET') {
    const rel = decodeURIComponent(pathname.slice('/api/workspace/file/'.length));
    const target = resolveWorkspaceFile(rel);
    if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      res.writeHead(404);
      return res.end('Workspace file not found');
    }
    const ext = path.extname(target).toLowerCase();
    const mime = MIME_TYPES[ext] || (ext === '.py' || ext === '.txt' || ext === '.md' ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    const headers = { 'Content-Type': mime, 'Cache-Control': 'no-cache' };
    if (urlObj.searchParams.get('download') === '1') {
      headers['Content-Disposition'] = `attachment; filename="${path.basename(target).replace(/"/g, '')}"`;
    }
    res.writeHead(200, headers);
    return fs.createReadStream(target).pipe(res);
  }

  if (pathname === '/api/workspace/read' && req.method === 'GET') {
    const rel = urlObj.searchParams.get('file') || '';
    const target = resolveWorkspaceFile(rel);
    if (!target || !fs.existsSync(target)) return sendJson(res, 404, { ok: false, error: 'Файл не найден' });
    const content = fs.readFileSync(target, 'utf8');
    return sendJson(res, 200, { ok: true, filename: rel, content, size_bytes: Buffer.byteLength(content, 'utf8') });
  }

  if (pathname === '/api/workspace/save' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const target = resolveWorkspaceFile(body.filename || '');
      if (!target) return sendJson(res, 400, { ok: false, error: 'Неверное имя файла' });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(body.content ?? ''), 'utf8');
      const rel = path.relative(WORKSPACE_DIR, target).replace(/\\/g, '/');
      return sendJson(res, 200, { ok: true, filename: rel, local_path: target, preview_url: `/api/workspace/file/${rel}` });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/workspace/run' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const target = resolveWorkspaceFile(body.filename || '');
      if (!target || !fs.existsSync(target)) return sendJson(res, 404, { ok: false, error: 'Файл не найден' });
      const r = await runWorkspaceScript(target, {
        timeoutMs: Number(body.timeoutMs) || 15000,
        stdinText: body.stdinText || '',
        openInCmd: !!body.openInCmd
      });
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/workspace/reveal' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const target = resolveWorkspaceFile(body.filename || '');
      if (!target || !fs.existsSync(target)) return sendJson(res, 404, { ok: false, error: 'Файл не найден' });
      const child = spawn('explorer.exe', [`/select,${target}`], { detached: true, stdio: 'ignore' });
      child.unref();
      return sendJson(res, 200, { ok: true, path: target });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/python/pip-install' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const r = await runPipInstall({ packages: body.packages, command: body.command });
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // 7e. Model Store / Marketplace (Hugging Face GGUF Search, Quant Inspector & Streaming Downloader)
  if (pathname === '/api/store/search' && req.method === 'GET') {
    try {
      const q = (urlObj.searchParams.get('q') || '').trim();
      const category = (urlObj.searchParams.get('category') || 'featured').trim().toLowerCase();
      const sort = (urlObj.searchParams.get('sort') || 'downloads').trim();
      const limit = Math.max(6, Math.min(40, Number(urlObj.searchParams.get('limit') || 24)));
      const gpu = await getGpuStats();
      const localModels = scanGgufModels(gpu);
      const data = await searchHfStoreModels({ q, category, sort, limit, localModels, gpu });
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message || 'Ошибка поиска на Hugging Face' });
    }
  }

  if (pathname === '/api/store/files' && req.method === 'GET') {
    try {
      const repo = (urlObj.searchParams.get('repo') || '').trim();
      if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
        return sendJson(res, 400, { ok: false, error: 'Некорректное имя репозитория Hugging Face' });
      }
      const gpu = await getGpuStats();
      const localModels = scanGgufModels(gpu);
      const data = await getHfRepoGgufFiles(repo, localModels, gpu);
      return sendJson(res, 200, { ok: true, ...data });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message || 'Не удалось получить список GGUF файлов' });
    }
  }

  if (pathname === '/api/store/download' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const r = startStoreDownload(body);
      return sendJson(res, r.ok ? 200 : 400, r);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/store/downloads' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, downloads: getStoreDownloadsSnapshot() });
  }

  if (pathname === '/api/store/download/cancel' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const r = cancelStoreDownload(body.id);
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/store/delete' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const r = deleteLocalModelFile(body.path);
      return sendJson(res, r.ok ? 200 : 400, r);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // 8. Static files
  const relPath = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath, (err, content) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(content);
  });
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, async () => {
    await stopPublicApiServer();
    await stopAllTgScripts();
    await mcpManager.shutdown();
    await stopEngine();
    process.exit(0);
  });
}

server.listen(PORT, HOST, () => {
  console.log(`Eye Studio Standalone running at http://${HOST}:${PORT}`);
});
