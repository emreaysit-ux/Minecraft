// Everloam server: serves the game page, relays multiplayer rooms, and keeps the worlds that players choose to store here.
// Set DATA_DIR to a folder on a persistent disk, or stored worlds are lost whenever the host wipes its files.
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const page = fs.readFileSync(path.join(__dirname, 'index.html')), gz = zlib.gzipSync(page), etag = '"' + crypto.createHash('sha1').update(page).digest('hex') + '"';
// ---- shared worlds: one player runs each world and saves it here; when they leave, the next player takes over
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data'), MAXW = +process.env.MAX_WORLDS || 40, MAXB = 12e6, worlds = new Map(); fs.mkdirSync(DIR, { recursive: true });
for (const f of fs.readdirSync(DIR)) if (/^[a-z0-9]{10}\.json$/.test(f)) try { const w = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); worlds.set(w.id, Object.assign(w, { tok: null, beat: 0, code: null, k: 0 })); } catch (e) { console.error('Could not read ' + f); }
const put = (f, d) => { const t = f + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'; fs.writeFileSync(t, d); fs.renameSync(t, f); }, meta = w => put(path.join(DIR, w.id + '.json'), JSON.stringify({ id: w.id, n: w.n, m: w.m, day: w.day, bans: w.bans, at: w.at })), blob = w => path.join(DIR, w.id + '.gz');
const word = (s, n) => String(s == null ? '' : s).slice(0, n), busy = w => w.tok && Date.now() - w.beat < 20000, rate = new Map(); setInterval(() => rate.clear(), 60000).unref();
const body = (req, max) => new Promise((ok, no) => { const L = []; let n = 0; req.on('data', d => { n += d.length; if (n > max) { no(Error('That world is too big to keep here.')); req.destroy(); } else L.push(d); }); req.on('end', () => { try { ok(JSON.parse(Buffer.concat(L).toString() || '{}')); } catch (e) { no(Error('Bad request')); } }); req.on('error', no); });
async function api(req, url) {
  const [, , kind, wid] = url.split('/'), P = req.method, who = word(req.headers['x-forwarded-for'] || req.socket.remoteAddress, 80); if (kind === 'worlds' && P === 'GET') return { L: [...worlds.values()].filter(w => w.has || fs.existsSync(blob(w))).sort((a, b) => b.at - a.at).map(w => ({ id: w.id, n: w.n, m: w.m, day: w.day, k: busy(w) ? w.k : 0 })) };
  const n = (rate.get(who) || 0) + 1; rate.set(who, n); if (n > 90) throw Error('Too many requests. Wait a minute.');
  if (kind === 'worlds' && P === 'POST') { const b = await body(req, 4000); for (const [k, w] of worlds) if (!w.has && !busy(w) && !fs.existsSync(blob(w))) worlds.delete(k); if (worlds.size >= MAXW) throw Error('This server has no room for more worlds.'); const w = { id: crypto.randomBytes(5).toString('hex'), n: word(b.n, 24) || 'World', m: word(b.m, 12), day: 1, bans: [], at: Date.now(), tok: crypto.randomBytes(16).toString('hex'), beat: Date.now(), code: null, k: 1 }; worlds.set(w.id, w); return { id: w.id, tok: w.tok }; }
  const w = worlds.get(wid); if (!w) throw Error('That world is gone.');
  if (kind === 'world' && P === 'PUT') { const b = await body(req, MAXB); if (!w.tok || b.tok !== w.tok) return { lost: 1 }; if (!b.data || !b.data.w || !Array.isArray(b.data.ed) || !Array.isArray(b.data.be)) throw Error('Bad world'); put(blob(w), zlib.gzipSync(JSON.stringify(b.data))); w.has = 1; w.n = word(b.n, 24) || w.n; w.m = word(b.m, 12); w.day = +b.day || 1; w.at = w.beat = Date.now(); w.bans = (Array.isArray(b.data.w.bans) ? b.data.w.bans : []).slice(0, 200).map(q => word(q && q.id || q, 80)); meta(w); return { ok: 1 }; }
  if (P !== 'POST') throw Error('Not found'); const b = await body(req, 4000);
  if (kind === 'beat') { if (b.tok !== w.tok) return { lost: 1 }; w.beat = Date.now(); w.code = word(b.c, 12); w.k = Math.min(20, +b.k || 1); w.day = +b.day || w.day; return { ok: 1 }; }
  if (kind === 'free') { if (b.tok === w.tok) { w.tok = w.code = null; w.beat = 0; } return { ok: 1 }; }
  if (kind === 'claim') { if (w.bans.includes(word(b.by, 80))) throw Error('You are banned from that world.'); if (busy(w)) return w.code ? { role: 'guest', code: w.code } : { wait: 1 }; if (!fs.existsSync(blob(w))) throw Error('That world was never saved.'); w.tok = crypto.randomBytes(16).toString('hex'); w.beat = Date.now(); w.code = null; w.k = 1; return { role: 'host', tok: w.tok, data: JSON.parse(zlib.gunzipSync(fs.readFileSync(blob(w))).toString()) }; }
  throw Error('Not found');
}
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0]; if (url.startsWith('/api/')) { const out = (c, o) => { const s = zlib.gzipSync(JSON.stringify(o)); if (res.headersSent || res.destroyed) return; res.writeHead(c, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store' }); res.end(s); }; api(req, url).then(o => out(200, o)).catch(e => out(400, { e: word(e && e.message, 120) })); return; }
  if (url === '/health') return res.end('ok'); if (url !== '/' && url !== '/index.html') { res.writeHead(404); return res.end('Not found'); }
  const head = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag, 'X-Content-Type-Options': 'nosniff', Vary: 'Accept-Encoding' }; if (req.headers['if-none-match'] === etag) { res.writeHead(304, head); return res.end(); }
  const zip = /\bgzip\b/.test(req.headers['accept-encoding'] || ''); if (zip) head['Content-Encoding'] = 'gzip'; res.writeHead(200, head); res.end(req.method === 'HEAD' ? undefined : zip ? gz : page);
});
const rooms = new Map(); // room name -> Map(peer id -> { by, p, ws, bye })
const id = (kind, s) => crypto.createHash('sha256').update(kind + s).digest('hex').slice(0, 16), text = (s, n) => typeof s === 'string' && s.length >= 16 && s.length <= n;
const send = (ws, m) => { if (ws && ws.readyState === 1 && ws.bufferedAmount < 4e6) ws.send(typeof m === 'string' ? m : JSON.stringify(m)); };
const tell = (R, from, m) => { const s = JSON.stringify(m); for (const [k, q] of R) if (k !== from) send(q.ws, s); };
const merge = (o, p) => { if (p && typeof p === 'object') for (const k of Object.keys(p)) if (/^[a-z]{1,3}$/.test(k)) { if (p[k] === null) delete o[k]; else o[k] = p[k]; } };
function gone(name, peer) { const R = rooms.get(name), q = R && R.get(peer); if (!q) return; clearTimeout(q.bye); R.delete(peer); tell(R, peer, { t: 'out', r: name, id: peer }); if (!R.size) rooms.delete(name); }
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 24 * 1024 });
wss.on('connection', ws => {
  const mine = new Set(); let me = null, by = null, budget = 200, last = Date.now(); ws.alive = true; ws.on('pong', () => ws.alive = true); ws.on('error', () => { });
  ws.on('message', raw => {
    const now = Date.now(); budget = Math.min(200, budget + (now - last) * .06); last = now; if (--budget < 0) return; let m; try { m = JSON.parse(raw); } catch (e) { return; } if (!m || typeof m !== 'object') return;
    if (m.t === 'hi' && !me) { if (!text(m.user, 80) || !text(m.tab, 80)) return ws.close(); me = id('tab', m.tab); by = id('user', m.user); return send(ws, { t: 'me', id: me, by }); }
    if (!me || typeof m.r !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,47}$/.test(m.r)) return; const R = rooms.get(m.r);
    if (m.t === 'join') { if (mine.size >= 8 || !R && rooms.size >= 500 || R && !R.has(me) && R.size >= (m.r === 'lobby' ? 300 : 24)) return send(ws, { t: 'full', r: m.r }); const Q = R || new Map(); rooms.set(m.r, Q); const old = Q.get(me); if (old) clearTimeout(old.bye); const p = {}; merge(p, m.p); Q.set(me, { by, p, ws }); mine.add(m.r); send(ws, { t: 'in', r: m.r, L: [...Q].map(([k, q]) => ({ id: k, by: q.by, p: q.p })) }); tell(Q, me, { t: 'p', r: m.r, id: me, by, p }); }
    else if (m.t === 'p') { const q = R && R.get(me); if (!q || q.ws !== ws) return; merge(q.p, m.p); tell(R, me, { t: 'p', r: m.r, id: me, by, p: m.p }); }
    else if (m.t === 'leave') { mine.delete(m.r); gone(m.r, me); }
  });
  // a short grace period, so a phone that drops its signal for a moment stays in the world
  ws.on('close', () => { for (const r of mine) { const q = rooms.get(r) && rooms.get(r).get(me); if (q && q.ws === ws) q.bye = setTimeout(() => gone(r, me), 8000); } });
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); } }, 25000);
const port = process.env.PORT || 3000; server.listen(port, '0.0.0.0', () => console.log('Everloam is running on port ' + port));
