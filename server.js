// Unit Zero multiplayer server: serves the game page and hosts rooms
// (free-for-all, or team vs team 2v2 / 4v4) over WebSocket.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const FFA_WIN = Number(process.env.WIN_KILLS || 25);
const FFA_MAX = Number(process.env.MAX_PLAYERS || 12);
// Game files live in public/, or next to server.js when uploaded flat (e.g. from a phone).
const PUBLIC = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public') : __dirname;

// Open spots on the "Ash Night" compound map, as [x, z] in metres. Team 0 starts south, team 1 north.
const SPAWNS = [[0, 38], [0, -38], [38, 0], [-38, 0], [22, 32], [-30, -30], [36, -20], [-36, 22], [10, 34], [-12, -38], [38, 38], [-40, -16]];
const TEAM_SPAWNS = [[[0, 38], [10, 34], [22, 32], [-12, 38], [-36, 22], [38, 38]], [[0, -38], [-12, -38], [-30, -30], [12, -40], [36, -20], [-40, -16]]];

// The game file is a page fragment; give it a full document with a mobile viewport.
function wrap(html) {
  if (/^\s*<!doctype/i.test(html)) return html;
  return '<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<meta name="theme-color" content="#0b0d10"><meta name="mobile-web-app-capable" content="yes">' +
    '<style>html,body{margin:0}[hidden]{display:none!important}</style></head><body>' + html + '</body></html>';
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(PUBLIC, 'index.html'), (err, buf) => {
      if (err) { res.writeHead(500); res.end('missing public/index.html'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(wrap(buf.toString('utf8')));
    });
  } else if (url === '/three.min.js' && fs.existsSync(path.join(PUBLIC, 'three.min.js'))) {
    res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'max-age=86400' });
    fs.createReadStream(path.join(PUBLIC, 'three.min.js')).pipe(res);
  } else if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, players: [...rooms.values()].reduce((n, r) => n + r.players.size, 0) }));
  } else { res.writeHead(404); res.end(); }
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
const rooms = new Map();
let nextId = 1;

const num = (v, lim) => { v = Number(v); return Number.isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0; };
function send(ws, m) { if (ws.readyState === 1) ws.send(JSON.stringify(m)); }
function all(room, m, except) { const s = JSON.stringify(m); for (const p of room.players.values()) if (p.ws !== except && p.ws.readyState === 1) p.ws.send(s); }
const pub = p => ({ id: p.id, name: p.name, p: p.p, yaw: p.yaw, alive: p.alive, team: p.team });
const board = r => [...r.players.values()].map(p => ({ id: p.id, name: p.name, k: p.k, d: p.d, team: p.team })).sort((a, b) => b.k - a.k || a.d - b.d);

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)]; if (!rooms.has(c)) return c; }
}
function makeRoom(mode, size, isPublic) {
  const code = makeCode();
  const r = { code, mode, size, isPublic, players: new Map(), ended: false, ts: [0, 0],
    max: mode === 'tdm' ? size * 2 : FFA_MAX, win: mode === 'tdm' ? ({ 1: 10, 2: 20, 4: 40 })[size] : FFA_WIN };
  rooms.set(code, r);
  return r;
}
function spawnFor(r, p) {
  const list = r.mode === 'tdm' ? TEAM_SPAWNS[p.team] : SPAWNS;
  let best = list[0], bestD = -1;
  for (const s of list) {
    let d = Infinity;
    for (const o of r.players.values()) if (o !== p && o.alive && (r.mode === 'ffa' || o.team !== p.team)) d = Math.min(d, Math.hypot(o.p[0] - s[0], o.p[2] - s[1]));
    if (d === Infinity) d = Math.random() * 100;
    if (d > bestD) { bestD = d; best = s; }
  }
  return [best[0] + (Math.random() - .5) * 2, 0, best[1] + (Math.random() - .5) * 2];
}

wss.on('connection', ws => {
  let me = null, room = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'join' && !me) {
      const mode = m.mode === 'tdm' ? 'tdm' : 'ffa';
      const size = [1, 2, 4].includes(Number(m.size)) ? Number(m.size) : 2;
      if (m.how === 'code') {
        room = rooms.get(String(m.code || '').toUpperCase());
        if (!room) { send(ws, { t: 'err', code: 'noroom' }); return; }
      } else if (m.how === 'create') {
        room = makeRoom(mode, size, false);
      } else {
        room = [...rooms.values()].find(r => r.isPublic && r.mode === mode && (mode === 'ffa' || r.size === size) && r.players.size < r.max && !r.ended) || makeRoom(mode, size, true);
      }
      if (room.players.size >= room.max) { send(ws, { t: 'err', code: 'full' }); room = null; return; }
      const name = String(m.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) || 'Soldier';
      let team = 0;
      if (room.mode === 'tdm') { const c = [0, 0]; for (const p of room.players.values()) c[p.team]++; team = c[0] <= c[1] ? 0 : 1; }
      me = { id: nextId++, ws, name, team, p: [0, 0, 0], yaw: 0, pitch: 0, c: 0, w: 'ar', hp: 100, alive: true, k: 0, d: 0, last: Date.now(), lastHit: 0 };
      me.p = spawnFor(room, me);
      room.players.set(me.id, me);
      send(ws, { t: 'welcome', id: me.id, room: room.code, mode: room.mode, size: room.size, team, win: room.win, ts: room.ts, spawn: me.p,
        players: [...room.players.values()].filter(p => p !== me).map(pub), board: board(room) });
      all(room, { t: 'join', p: pub(me) }, ws);
      return;
    }
    if (!me || !room) return;
    me.last = Date.now();
    if (m.t === 'st' && me.alive && Array.isArray(m.p)) {
      me.p = [num(m.p[0], 50), num(m.p[1], 10), num(m.p[2], 50)];
      me.yaw = num(m.yaw, 1e4); me.pitch = num(m.pitch, 2); me.c = m.c ? 1 : 0; me.w = String(m.w || 'ar').slice(0, 8);
    } else if (m.t === 'shot' && me.alive && Array.isArray(m.a) && Array.isArray(m.b)) {
      all(room, { t: 'shot', id: me.id, a: m.a.slice(0, 3).map(v => num(v, 400)), b: m.b.slice(0, 3).map(v => num(v, 400)) }, ws);
    } else if (m.t === 'hit' && me.alive && !room.ended) {
      const v = room.players.get(m.id);
      if (!v || !v.alive || v === me) return;
      if (room.mode === 'tdm' && v.team === me.team) return; // no friendly fire
      const now = Date.now();
      if (now - me.lastHit < 20) return;
      me.lastHit = now;
      v.hp -= Math.max(0, Math.min(200, Number(m.dmg) || 0));
      if (v.hp > 0) { send(v.ws, { t: 'dmg', from: me.id, fp: me.p, hp: v.hp }); return; }
      v.hp = 0; v.alive = false; v.d++; me.k++;
      if (room.mode === 'tdm') room.ts[me.team]++;
      all(room, { t: 'kill', k: me.id, v: v.id, head: !!m.head, board: board(room), ts: room.ts });
      const r = room;
      setTimeout(() => {
        if (!r.players.has(v.id) || r.ended) return;
        v.alive = true; v.hp = 100; v.p = spawnFor(r, v);
        all(r, { t: 'respawn', id: v.id, p: v.p });
      }, 3500);
      const won = room.mode === 'tdm' ? room.ts[me.team] >= room.win : me.k >= room.win;
      if (won) {
        room.ended = true;
        all(room, { t: 'end', winner: me.id, name: me.name, team: me.team, board: board(room), ts: room.ts });
        setTimeout(() => {
          if (!rooms.has(r.code)) return;
          r.ended = false; r.ts = [0, 0];
          for (const p of r.players.values()) { p.k = 0; p.d = 0; p.hp = 100; p.alive = true; p.p = spawnFor(r, p); }
          all(r, { t: 'reset', board: board(r), ps: [...r.players.values()].map(p => ({ id: p.id, p: p.p })) });
        }, 10000);
      }
    }
  });
  ws.on('close', () => {
    if (!me || !room) return;
    room.players.delete(me.id);
    all(room, { t: 'leave', id: me.id });
    if (!room.players.size) rooms.delete(room.code);
  });
  ws.on('error', () => {});
});

// World snapshots at ~15 Hz per room.
setInterval(() => {
  for (const r of rooms.values()) {
    if (!r.players.size) continue;
    all(r, { t: 'snap', ps: [...r.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, p: p.p, yaw: p.yaw, pitch: p.pitch, c: p.c, w: p.w, alive: p.alive })) });
  }
}, 66);
// Drop silent connections.
setInterval(() => { const now = Date.now(); for (const r of rooms.values()) for (const p of r.players.values()) if (now - p.last > 20000) p.ws.terminate(); }, 5000);

server.listen(PORT, () => console.log(`Unit Zero server running on http://localhost:${PORT}`));
