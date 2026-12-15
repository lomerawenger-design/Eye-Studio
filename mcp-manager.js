const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');

const LMS_MCP_FILE = path.join(os.homedir(), '.lmstudio', 'mcp.json');

class McpServerConnection {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.proc = null;
    this.status = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'error'
    this.error = '';
    this.tools = [];
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.stderrLines = [];
  }

  async connect(timeoutMs = 20000) {
    if (this.status === 'connected' && this.proc) return this.tools;
    await this.disconnect();

    this.status = 'connecting';
    this.error = '';
    this.tools = [];
    this.buf = '';
    this.stderrLines = [];

    const cmd = this.config.command;
    const args = Array.isArray(this.config.args) ? this.config.args : [];
    const env = { ...process.env, PYTHONUTF8: '1', ...(this.config.env || {}) };
    const isBatch = /\.(cmd|bat)$/i.test(cmd);

    return new Promise((resolve, reject) => {
      let settled = false;
      const doneOk = (tools) => {
        if (!settled) { settled = true; clearTimeout(timer); resolve(tools); }
      };
      const doneErr = (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.status = 'error';
          this.error = err.message || String(err);
          reject(err);
        }
      };

      const timer = setTimeout(() => {
        doneErr(new Error(`Таймаут подключения MCP "${this.name}" (${timeoutMs / 1000}с)`));
      }, timeoutMs);

      try {
        const child = isBatch
          ? spawn('cmd.exe', ['/c', cmd, ...args], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
          : spawn(cmd, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

        this.proc = child;

        child.stdout.on('data', (chunk) => this._onStdout(chunk));
        child.stderr.on('data', (chunk) => {
          const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
          for (const l of lines) {
            this.stderrLines.push(l);
            if (this.stderrLines.length > 40) this.stderrLines.shift();
          }
        });

        child.on('error', (err) => doneErr(err));
        child.on('exit', (code) => {
          if (this.proc === child) {
            this.proc = null;
            for (const [, p] of this.pending) p.reject(new Error(`MCP "${this.name}" завершился (код ${code})`));
            this.pending.clear();
            if (this.status === 'connecting') {
              const tail = this.stderrLines.slice(-3).join(' | ');
              doneErr(new Error(`Процесс завершился с кодом ${code}${tail ? ': ' + tail : ''}`));
            } else if (this.status === 'connected') {
              this.status = 'disconnected';
            }
          }
        });

        // Perform MCP JSON-RPC 2.0 handshake
        this._request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'eye-studio', version: '1.0.0' }
        }, timeoutMs)
          .then(() => {
            this._notify('notifications/initialized', {});
            return this._request('tools/list', {}, timeoutMs);
          })
          .then((res) => {
            this.tools = Array.isArray(res && res.tools) ? res.tools : [];
            this.status = 'connected';
            this.error = '';
            doneOk(this.tools);
          })
          .catch((err) => doneErr(err));
      } catch (err) {
        doneErr(err);
      }
    });
  }

  _onStdout(chunk) {
    this.buf += chunk.toString('utf8');
    // Support both newline-delimited JSON-RPC and Content-Length framing
    while (this.buf.length > 0) {
      if (this.buf.startsWith('Content-Length:')) {
        const sep = this.buf.indexOf('\r\n\r\n');
        if (sep === -1) break;
        const header = this.buf.slice(0, sep);
        const m = header.match(/Content-Length:\s*(\d+)/i);
        const len = m ? Number(m[1]) : 0;
        const total = sep + 4 + len;
        if (Buffer.byteLength(this.buf, 'utf8') < total) break;
        const jsonStr = this.buf.slice(sep + 4, sep + 4 + len);
        this.buf = this.buf.slice(sep + 4 + len);
        this._handleJsonLine(jsonStr);
        continue;
      }

      const nl = this.buf.indexOf('\n');
      if (nl === -1) break;
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this._handleJsonLine(line);
    }
  }

  _handleJsonLine(line) {
    if (!line.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        p.resolve(msg.result);
      }
    }
  }

  _writeMsg(obj) {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error(`MCP "${this.name}" не подключён`);
    }
    this.proc.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
  }

  _notify(method, params) {
    try {
      this._writeMsg({ jsonrpc: '2.0', method, params });
    } catch {}
  }

  _request(method, params, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Таймаут вызова ${method} на MCP "${this.name}"`));
        }
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });

      try {
        this._writeMsg({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async callTool(toolName, args) {
    if (this.status !== 'connected' || !this.proc) {
      await this.connect();
    }
    const res = await this._request('tools/call', { name: toolName, arguments: args || {} }, 240000);
    // Flatten MCP content array into clean text/JSON
    if (res && Array.isArray(res.content)) {
      const texts = res.content.map((c) => {
        if (c.type === 'text') return c.text;
        return JSON.stringify(c);
      });
      return {
        isError: !!res.isError,
        text: texts.join('\n')
      };
    }
    return { isError: false, text: JSON.stringify(res) };
  }

  disconnect() {
    return new Promise((resolve) => {
      const proc = this.proc;
      this.proc = null;
      this.status = 'disconnected';
      for (const [, p] of this.pending) p.reject(new Error('Disconnected'));
      this.pending.clear();
      if (!proc || proc.killed) return resolve();
      try {
        execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
      } catch {
        try { proc.kill('SIGKILL'); } catch {}
        resolve();
      }
    });
  }
}

class McpManager {
  constructor(dataDir) {
    this.localMcpFile = path.join(dataDir, 'mcp.json');
    this.servers = new Map();
    this.toolIndex = new Map(); // openaiFunctionName -> { serverName, mcpToolName, schema }
    this.initialized = false;
  }

  ensureMcpConfig() {
    // Prefer syncing fresh copy from ~/.lmstudio/mcp.json if local copy doesn't exist yet
    if (!fs.existsSync(this.localMcpFile) && fs.existsSync(LMS_MCP_FILE)) {
      try {
        fs.copyFileSync(LMS_MCP_FILE, this.localMcpFile);
      } catch {}
    }
    // Always read ~/.lmstudio/mcp.json if present (so user's existing LM Studio MCP config stays in sync!), fallback to data/mcp.json
    const sourcePath = fs.existsSync(LMS_MCP_FILE) ? LMS_MCP_FILE : this.localMcpFile;
    if (!fs.existsSync(sourcePath)) return { mcpServers: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(sourcePath, 'utf8').replace(/^\uFEFF/, ''));
      // Keep local backup copy in sync so uninstalling LM Studio never loses user's MCP config
      if (sourcePath === LMS_MCP_FILE) {
        try { fs.writeFileSync(this.localMcpFile, JSON.stringify(parsed, null, 2), 'utf8'); } catch {}
      }
      return parsed;
    } catch {
      return { mcpServers: {} };
    }
  }

  _rebuildToolIndex() {
    this.toolIndex.clear();
    const usedNames = new Map();
    // First pass: check for collisions across servers
    for (const [srvName, conn] of this.servers) {
      for (const t of conn.tools) {
        usedNames.set(t.name, (usedNames.get(t.name) || 0) + 1);
      }
    }
    for (const [srvName, conn] of this.servers) {
      for (const t of conn.tools) {
        const collision = (usedNames.get(t.name) || 0) > 1;
        const safeServer = srvName.replace(/[^a-zA-Z0-9_]/g, '_');
        const safeTool = t.name.replace(/[^a-zA-Z0-9_-]/g, '_');
        const openaiName = collision ? `${safeServer}__${safeTool}` : safeTool;
        const params = t.inputSchema && typeof t.inputSchema === 'object'
          ? t.inputSchema
          : { type: 'object', properties: {} };

        const schema = {
          type: 'function',
          function: {
            name: openaiName,
            description: t.description || `${srvName}: ${t.name}`,
            parameters: params
          }
        };

        this.toolIndex.set(openaiName, {
          id: `${srvName}::${t.name}`,
          openaiName,
          serverName: srvName,
          mcpToolName: t.name,
          description: t.description || '',
          schema
        });
      }
    }
  }

  async connectAll(forceReconnect = false) {
    const cfg = this.ensureMcpConfig();
    const defs = cfg.mcpServers || {};

    // Disconnect removed servers
    for (const [name, conn] of this.servers) {
      if (!defs[name]) {
        await conn.disconnect();
        this.servers.delete(name);
      }
    }

    const tasks = Object.entries(defs).map(async ([name, def]) => {
      let conn = this.servers.get(name);
      if (!conn) {
        conn = new McpServerConnection(name, def);
        this.servers.set(name, conn);
      } else {
        conn.config = def;
        if (forceReconnect) await conn.disconnect();
      }
      try {
        await conn.connect(25000);
      } catch {
        // Error recorded on conn.status / conn.error
      }
    });

    await Promise.all(tasks);
    this._rebuildToolIndex();
    this.initialized = true;
    return this.getSnapshot();
  }

  getSnapshot() {
    const serverList = [];
    for (const [name, conn] of this.servers) {
      const serverTools = [];
      for (const entry of this.toolIndex.values()) {
        if (entry.serverName === name) {
          serverTools.push({
            id: entry.id,
            name: entry.openaiName,
            mcpName: entry.mcpToolName,
            description: entry.description,
            schema: entry.schema
          });
        }
      }
      serverList.push({
        name,
        status: conn.status,
        error: conn.error,
        toolCount: serverTools.length,
        tools: serverTools
      });
    }
    return {
      source: fs.existsSync(LMS_MCP_FILE) ? LMS_MCP_FILE : this.localMcpFile,
      servers: serverList,
      totalTools: this.toolIndex.size
    };
  }

  async callTool(openaiName, args) {
    let entry = this.toolIndex.get(openaiName);
    if (!entry) {
      // Fallback: match by raw mcpToolName if model omitted server prefix
      for (const e of this.toolIndex.values()) {
        if (e.mcpToolName === openaiName) { entry = e; break; }
      }
    }
    if (!entry) {
      throw new Error(`MCP инструмент не найден: ${openaiName}`);
    }
    const conn = this.servers.get(entry.serverName);
    if (!conn) throw new Error(`MCP сервер "${entry.serverName}" не найден`);
    return await conn.callTool(entry.mcpToolName, args);
  }

  async shutdown() {
    const tasks = [];
    for (const conn of this.servers.values()) {
      tasks.push(conn.disconnect());
    }
    await Promise.all(tasks);
  }
}

module.exports = { McpManager };

// Quick standalone test if executed directly
if (require.main === module) {
  (async () => {
    const mgr = new McpManager(path.join(__dirname, 'data'));
    const snap = await mgr.connectAll();
    console.log('MCP Source:', snap.source);
    console.log('Total tools:', snap.totalTools);
    for (const s of snap.servers) {
      console.log(`- ${s.name}: [${s.status}] (${s.toolCount} tools) ${s.error || ''}`);
      if (s.tools.length) console.log('   Tools:', s.tools.map((t) => t.name).join(', '));
    }
    await mgr.shutdown();
  })();
}
