// 南昌麻将算分 · 在线服务（Render 版，零依赖，Node 18+）
// 启动：node server.js（Render 会通过 PORT 环境变量指定端口）
// 持久化：把状态写回已部署的 Cloudflare Worker（REMOTE_STATE_URL），
//         这样 Render 免费实例休眠/重启后，牌局分数不会丢。
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT) || 3791;
const ROOT = __dirname;
const HTML_FILE = path.join(ROOT, 'public', 'index.html');
const DATA_FILE = path.join(ROOT, 'data.json');
// 远程状态存储（Cloudflare Worker 的 /api/state），境外可直连
const REMOTE_STATE_URL = (process.env.REMOTE_STATE_URL || '').replace(/\/+$/, '');

let state = null;
let rev = 0;

const clients = new Set(); // SSE 连接

function broadcast(event, payload) {
  const msg = 'event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n';
  for (const res of clients) {
    try { res.write(msg); } catch (e) { /* 连接可能已断开 */ }
  }
}

let saveTimer = null;
function persistLocal() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(function () {
    try { fs.writeFileSync(DATA_FILE, JSON.stringify({ rev: rev, state: state })); } catch (e) { /* 无磁盘权限时忽略 */ }
  }, 200);
}

async function pushRemote() {
  if (!REMOTE_STATE_URL) return;
  try {
    const r = await fetch(REMOTE_STATE_URL + '/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: state, from: 'render-server' })
    });
    if (!r.ok) console.error('[remote] 保存失败 HTTP', r.status);
  } catch (e) {
    console.error('[remote] 保存失败:', e.message);
  }
}

async function pullRemote() {
  if (!REMOTE_STATE_URL) return;
  try {
    const r = await fetch(REMOTE_STATE_URL + '/api/state', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    if (data && data.state) {
      state = data.state;
      rev = Math.max(rev, Number(data.rev) || 0);
      console.log('[remote] 已从云端恢复牌局状态，rev=' + rev);
    }
  } catch (e) {
    console.error('[remote] 读取失败:', e.message);
  }
}

function loadLocal() {
  try {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!state && saved && saved.state) { state = saved.state; rev = Math.max(rev, Number(saved.rev) || 0); }
  } catch (e) { /* 首次启动，还没有存档 */ }
}

function sendPresence() {
  broadcast('presence', { count: clients.size });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, cb) {
  let body = '';
  let tooBig = false;
  req.on('data', function (chunk) {
    body += chunk;
    if (body.length > 2 * 1024 * 1024) { tooBig = true; req.destroy(); }
  });
  req.on('end', function () { cb(tooBig ? null : body); });
}

const server = http.createServer(function (req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  if (req.method === 'GET' && pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    fs.readFile(HTML_FILE, function (err, buf) {
      if (err) { res.writeHead(500); res.end('找不到 index.html'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    json(res, 200, { rev: rev, state: state });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/state') {
    readBody(req, async function (body) {
      if (body === null) return;
      let data;
      try { data = JSON.parse(body); } catch (e) { return json(res, 400, { ok: false }); }
      const s = data && data.state;
      const shapeOk = s && typeof s === 'object' &&
        ['settings', 'names', 'round', 'ledger'].every(function (k) { return k in s; });
      if (!shapeOk) return json(res, 400, { ok: false });
      state = s;
      rev += 1;
      persistLocal();
      const from = (typeof data.from === 'string') ? data.from : null;
      broadcast('state', { rev: rev, state: state, from: from });
      await pushRemote();
      json(res, 200, { ok: true, rev: rev });
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 2000\n\n');
    clients.add(res);
    sendPresence();
    const hb = setInterval(function () {
      try { res.write(': hb\n\n'); } catch (e) { /* ignore */ }
    }, 25000);
    req.on('close', function () {
      clearInterval(hb);
      clients.delete(res);
      sendPresence();
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

async function start() {
  loadLocal();
  await pullRemote();
  server.listen(PORT, '0.0.0.0', function () {
    console.log('南昌麻将算分 · Render 在线服务已启动，端口 ' + PORT);
    console.log('远程存储: ' + (REMOTE_STATE_URL || '未配置（仅本机内存/data.json）'));
  });
}

start();
