// Unit Zero multiplayer server for Cloudflare Workers.
// The Worker serves the game page (static assets in ./public) and forwards /ws to a single
// Durable Object that hosts every room: free-for-all, or team vs team 2v2 / 4v4, joined by code.

const FFA_WIN = 25;
const FFA_MAX = 12;
// Open spots on the "Ash Night" compound map, as [x, z] in metres. Team 0 starts south, team 1 north.
const SPAWNS = [[0, 38], [0, -38], [38, 0], [-38, 0], [22, 32], [-30, -30], [36, -20], [-36, 22], [10, 34], [-12, -38], [38, 38], [-40, -16]];
const TEAM_SPAWNS = [[[0, 38], [10, 34], [22, 32], [-12, 38], [-36, 22], [38, 38]], [[0, -38], [-12, -38], [-30, -30], [12, -40], [36, -20], [-40, -16]]];

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/ws' || pathname === '/health') {
      const stub = env.GAME.get(env.GAME.idFromName('main'));
      return stub.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  },
};

const num = (v, lim) => { v = Number(v); return Number.isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0; };
const pub = p => ({ id: p.id, name: p.name, p: p.p, yaw: p.yaw, alive: p.alive, team: p.team });
const board = r => [...r.players.values()].map(p => ({ id: p.id, name: p.name, k: p.k, d: p.d, team: p.team })).sort((a, b) => b.k - a.k || a.d - b.d);

export class GameServer {
  constructor(state, env) {
    this.state = state;
    this.rooms = new Map();
    this.nextId = 1;
    this.snapTimer = null;
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') {
      let players = 0; for (const r of this.rooms.values()) players += r.players.size;
      return Response.json({ ok: true, rooms: this.rooms.size, players });
    }
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket upgrade', { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.handle(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, m) { try { ws.send(JSON.stringify(m)); } catch {} }
  all(room, m, except) { const s = JSON.stringify(m); for (const p of room.players.values()) if (p.ws !== except) { try { p.ws.send(s); } catch {} } }

  makeCode() {
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)]; if (!this.rooms.has(c)) return c; }
  }
  makeRoom(mode, size, isPublic) {
    const code = this.makeCode();
    const r = { code, mode, size, isPublic, players: new Map(), ended: false, ts: [0, 0],
      max: mode === 'tdm' ? size * 2 : FFA_MAX, win: mode === 'tdm' ? ({ 1: 10, 2: 20, 4: 40 })[size] : FFA_WIN };
    this.rooms.set(code, r);
    return r;
  }
  spawnFor(r, p) {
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

  // World snapshots at ~15 Hz, only while someone is connected so the object can sleep when idle.
  startTimers() {
    if (this.snapTimer) return;
    this.snapTimer = setInterval(() => {
      let anyone = false;
      const now = Date.now();
      for (const r of this.rooms.values()) {
        if (!r.players.size) continue;
        anyone = true;
        for (const p of r.players.values()) if (now - p.last > 20000) { try { p.ws.close(1000, 'idle'); } catch {} }
        this.all(r, { t: 'snap', ps: [...r.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, p: p.p, yaw: p.yaw, pitch: p.pitch, c: p.c, w: p.w, alive: p.alive })) });
      }
      if (!anyone) { clearInterval(this.snapTimer); this.snapTimer = null; }
    }, 66);
  }

  handle(ws) {
    let me = null, room = null;
    ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : ''); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.t === 'join' && !me) {
        const mode = m.mode === 'tdm' ? 'tdm' : 'ffa';
        const size = [1, 2, 4].includes(Number(m.size)) ? Number(m.size) : 2;
        if (m.how === 'code') {
          room = this.rooms.get(String(m.code || '').toUpperCase());
          if (!room) { this.send(ws, { t: 'err', code: 'noroom' }); return; }
        } else if (m.how === 'create') {
          room = this.makeRoom(mode, size, false);
        } else {
          room = [...this.rooms.values()].find(r => r.isPublic && r.mode === mode && (mode === 'ffa' || r.size === size) && r.players.size < r.max && !r.ended) || this.makeRoom(mode, size, true);
        }
        if (room.players.size >= room.max) { this.send(ws, { t: 'err', code: 'full' }); room = null; return; }
        const name = String(m.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) || 'Soldier';
        let team = 0;
        if (room.mode === 'tdm') { const c = [0, 0]; for (const p of room.players.values()) c[p.team]++; team = c[0] <= c[1] ? 0 : 1; }
        me = { id: this.nextId++, ws, name, team, p: [0, 0, 0], yaw: 0, pitch: 0, c: 0, w: 'ar', hp: 100, alive: true, k: 0, d: 0, last: Date.now(), lastHit: 0 };
        me.p = this.spawnFor(room, me);
        room.players.set(me.id, me);
        this.send(ws, { t: 'welcome', id: me.id, room: room.code, mode: room.mode, size: room.size, team, win: room.win, ts: room.ts, spawn: me.p,
          players: [...room.players.values()].filter(p => p !== me).map(pub), board: board(room) });
        this.all(room, { t: 'join', p: pub(me) }, ws);
        this.startTimers();
        return;
      }
      if (!me || !room) return;
      me.last = Date.now();
      if (m.t === 'st' && me.alive && Array.isArray(m.p)) {
        me.p = [num(m.p[0], 50), num(m.p[1], 10), num(m.p[2], 50)];
        me.yaw = num(m.yaw, 1e4); me.pitch = num(m.pitch, 2); me.c = m.c ? 1 : 0; me.w = String(m.w || 'ar').slice(0, 8);
      } else if (m.t === 'shot' && me.alive && Array.isArray(m.a) && Array.isArray(m.b)) {
        this.all(room, { t: 'shot', id: me.id, a: m.a.slice(0, 3).map(v => num(v, 400)), b: m.b.slice(0, 3).map(v => num(v, 400)) }, ws);
      } else if (m.t === 'hit' && me.alive && !room.ended) {
        const v = room.players.get(m.id);
        if (!v || !v.alive || v === me) return;
        if (room.mode === 'tdm' && v.team === me.team) return; // no friendly fire
        const now = Date.now();
        if (now - me.lastHit < 20) return;
        me.lastHit = now;
        v.hp -= Math.max(0, Math.min(200, Number(m.dmg) || 0));
        if (v.hp > 0) { this.send(v.ws, { t: 'dmg', from: me.id, fp: me.p, hp: v.hp }); return; }
        v.hp = 0; v.alive = false; v.d++; me.k++;
        if (room.mode === 'tdm') room.ts[me.team]++;
        this.all(room, { t: 'kill', k: me.id, v: v.id, head: !!m.head, board: board(room), ts: room.ts });
        const r = room;
        setTimeout(() => {
          if (!r.players.has(v.id) || r.ended) return;
          v.alive = true; v.hp = 100; v.p = this.spawnFor(r, v);
          this.all(r, { t: 'respawn', id: v.id, p: v.p });
        }, 3500);
        const won = room.mode === 'tdm' ? room.ts[me.team] >= room.win : me.k >= room.win;
        if (won) {
          room.ended = true;
          this.all(room, { t: 'end', winner: me.id, name: me.name, team: me.team, board: board(room), ts: room.ts });
          setTimeout(() => {
            if (!this.rooms.has(r.code)) return;
            r.ended = false; r.ts = [0, 0];
            for (const p of r.players.values()) { p.k = 0; p.d = 0; p.hp = 100; p.alive = true; p.p = this.spawnFor(r, p); }
            this.all(r, { t: 'reset', board: board(r), ps: [...r.players.values()].map(p => ({ id: p.id, p: p.p })) });
          }, 10000);
        }
      }
    });
    const leave = () => {
      if (!me || !room) return;
      room.players.delete(me.id);
      this.all(room, { t: 'leave', id: me.id });
      if (!room.players.size) this.rooms.delete(room.code);
      me = null;
    };
    ws.addEventListener('close', leave);
    ws.addEventListener('error', leave);
  }
}
