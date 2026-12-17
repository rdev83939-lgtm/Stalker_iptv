const UA = 'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';
const xtream = require('./_xtream');
const sessions = new Map(); // warm-instance cache only

function decode(cfg) {
  const { url, mac, ua: agent, kind, user, pass } = JSON.parse(Buffer.from(cfg, 'base64url').toString());
  const isX = kind === 'xtream';
  if (isX ? !(user && pass) : !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(mac)) throw new Error(isX ? 'Missing login' : 'Bad MAC');
  const ua = String(agent || '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 300) || UA;
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol) || /^(localhost$|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/.test(u.hostname))
    throw new Error('Portal URL not allowed');
  const base = (u.origin + u.pathname).replace(/\/(c\/?)?(index\.html)?$/, '').replace(/\/+$/, '');
  if (isX) return { isX, ua, user: String(user), pass: String(pass),
    base: (u.origin + u.pathname).replace(/\/(player_api|get)\.php$/, '').replace(/\/+$/, '') };
  return { base, mac: mac.toUpperCase(), ua };
}

async function call(s, params) {
  const headers = {
    'User-Agent': s.ua,
    'X-User-Agent': 'Model: MAG250; Link: WiFi',
    Cookie: `mac=${encodeURIComponent(s.mac)}; stb_lang=en; timezone=Europe/London`,
    Referer: s.base + '/c/'
  };
  if (s.token) headers.Authorization = 'Bearer ' + s.token;
  const q = new URLSearchParams({ ...params, JsHttpRequest: '1-xml' });
  const r = await fetch(`${s.endpoint}?${q}`, { headers, signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error('Portal HTTP ' + r.status);
  return (await r.json()).js;
}

async function connect({ base, mac, ua }) {
  let last;
  for (const path of ['/portal.php', '/server/load.php', '/stalker_portal/server/load.php']) {
    const s = { base, mac, ua, endpoint: base + path, at: Date.now() };
    try {
      const h = await call(s, { type: 'stb', action: 'handshake', token: '' });
      if (!h?.token) continue;
      s.token = h.token;
      await call(s, { type: 'stb', action: 'get_profile' });
      return s;
    } catch (e) { last = e; }
  }
  throw last || new Error('Handshake failed');
}

async function session(cfg) {
  let s = sessions.get(cfg);
  if (!s || Date.now() - s.at > 10 * 60000) {
    s = await connect(decode(cfg));
    if (sessions.size > 100) sessions.clear();
    sessions.set(cfg, s);
  }
  return s;
}

async function channels(s) {
  if (!s.list) s.list = (await call(s, { type: 'itv', action: 'get_all_channels' })).data;
  return s.list;
}
async function genres(s) {
  if (!s.genres) s.genres = (await call(s, { type: 'itv', action: 'get_genres' })).filter(g => g.id !== '*');
  return s.genres;
}

const meta = (s, c) => ({
  id: 'stalker:' + c.id,
  type: 'tv',
  name: c.name,
  posterShape: 'square',
  ...(c.logo && { poster: /^https?:/.test(c.logo) ? c.logo : `${s.base}/misc/logos/320/${c.logo}` })
});

// VOD and series. There is no "get by id" call, so the Stremio id carries what we need.
const pack = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const unpack = t => JSON.parse(Buffer.from(t, 'base64url').toString());
const KIND = { movie: 'vod', series: 'series' };

async function categories(s, kind) {
  s.cats ||= {};
  s.cats[kind] ||= (await call(s, { type: kind, action: 'get_categories' })).filter(c => c.id !== '*');
  return s.cats[kind];
}

async function library(s, kind, extra) {
  const q = { type: kind, action: 'get_ordered_list', sortby: 'added', category: '*' };
  if (extra.get('genre')) {
    const g = (await categories(s, kind)).find(c => c.title === extra.get('genre'));
    if (!g) return [];
    q.category = g.id;
  }
  if (extra.get('search')) q.search = extra.get('search');
  const skip = Number(extra.get('skip')) || 0;
  const probe = await call(s, { ...q, p: 1 });
  const size = Number(probe.max_page_items) || 14;
  const first = Math.floor(skip / size) + 1;
  const last = Math.min(Math.ceil((skip + 100) / size), Math.ceil(Number(probe.total_items) / size) || 1);
  const pages = await Promise.all(Array.from({ length: Math.max(0, last - first + 1) },
    (_, i) => first + i === 1 ? probe : call(s, { ...q, p: first + i })));
  return pages.flatMap(x => x.data).slice(skip % size, skip % size + 100);
}

function preview(s, kind, v) {
  const pic = v.screenshot_uri && new URL(v.screenshot_uri, s.base + '/').href;
  const eps = Array.isArray(v.series) && v.series.length ? v.series : undefined;
  const d = { k: kind, i: String(v.id), n: v.name, p: pic, c: v.cmd, e: eps, d: v.description?.slice(0, 200), y: v.year };
  return {
    id: 'stalker:lib:' + pack(d),
    type: kind === 'series' || eps ? 'series' : 'movie',
    name: v.name, poster: pic, description: d.d, releaseInfo: v.year || undefined
  };
}

async function seasons(s, d) {
  if (d.e) return [{ number: 1, cmd: d.c, episodes: d.e }];
  const r = await call(s, { type: d.k, action: 'get_ordered_list', movie_id: d.i, season_id: 0, episode_id: 0, p: 1 });
  return r.data.map((x, i) => ({
    number: Number(String(x.name).match(/\d+/)?.[0] || i + 1),
    cmd: x.cmd, episodes: x.series || []
  }));
}

async function play(s, type, cmd, title, series) {
  const link = await call(s, { type, action: 'create_link', cmd, ...(series && { series }) });
  const url = String(link?.cmd || '').trim().split(/\s+/).pop();
  if (!/^https?:/.test(url)) return [];
  return [{ url, title, behaviorHints: { notWebReady: true, proxyHeaders: { request: { 'User-Agent': s.ua } } } }];
}

const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Stalker TV for Stremio</title>
<style>
:root{color-scheme:light dark}
body{font:17px/1.5 system-ui,sans-serif;max-width:420px;margin:0 auto;padding:32px 20px}
h1{font-size:28px;border-bottom:6px solid #e0a100;padding-bottom:8px}
fieldset{border:0;padding:0;margin:0}
input,select,button,a,textarea{box-sizing:border-box;width:100%;font:inherit;padding:12px;margin:6px 0;display:block}
button{font-weight:700;background:#e0a100;color:#000;border:0;border-radius:6px}
</style>
<img src="/logo.png" alt="Stalker TV logo" width="96" height="96">
<h1>Your channels in Stremio</h1>
<form id="f">
<label>Login type<select id="kind"><option value="stalker">Stalker (MAC)</option><option value="xtream">Xtream Codes</option></select></label>
<label>Server URL<input id="url" type="url" required placeholder="http://host:port/c/"></label>
<fieldset id="fs"><label>MAC address<input id="mac" required placeholder="00:1A:79:XX:XX:XX" pattern="([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}"></label></fieldset>
<fieldset id="fx" hidden disabled><label>Username<input id="user" required></label>
<label>Password<input id="pass" type="password" required></label></fieldset>
<label>User agent (optional)<input id="ua" maxlength="300" placeholder="Leave empty for MAG box default"></label>
<button>Create my addon link</button>
</form>
<div id="out" hidden><a id="open">Open in Stremio</a><textarea id="link" rows="4" readonly></textarea>
<p>Keep this link private. It contains your login details.</p></div>
<script>
kind.onchange=()=>{const x=kind.value==='xtream';fx.hidden=fx.disabled=!x;fs.hidden=fs.disabled=x};kind.onchange();
f.onsubmit=e=>{e.preventDefault();
const j=JSON.stringify({url:url.value.trim(),...(kind.value==='xtream'?{kind:'xtream',user:user.value.trim(),pass:pass.value}:{mac:mac.value.trim()}),ua:ua.value.trim()||undefined});
const b=btoa(String.fromCharCode(...new TextEncoder().encode(j))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const m=location.host+'/'+b+'/manifest.json';
document.getElementById('open').href='stremio://'+m;
link.value=location.protocol+'//'+m;out.hidden=false}
</script>`;

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  const send = (body, code = 200) => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
  };
  try {
    const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean);
    if (!parts.length || parts[0] === 'configure' || parts[1] === 'configure') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(PAGE);
    }
    const [cfg, resource, type, ...rest] = parts;

    const config = decode(cfg);
    if (config.isX) return await xtream(config, { resource, type, rest, send, host: req.headers.host });

    if (resource === 'manifest.json') {
      let options = [];
      const extras = o => [{ name: 'search' }, { name: 'skip' }, ...(o.length ? [{ name: 'genre', options: o }] : [])];
      const vodCatalogs = [];
      try {
        const s = await session(cfg);
        const [live, movies, shows] = await Promise.allSettled([genres(s), categories(s, 'vod'), categories(s, 'series')]);
        if (live.value) options = live.value.map(g => g.title);
        for (const [r, type, name] of [[movies, 'movie', 'My movies'], [shows, 'series', 'My series']])
          if (r.value?.length) vodCatalogs.push({ type, id: 'stalker', name, extra: extras(r.value.map(c => c.title)) });
      } catch (e) { console.error(e.message); }
      return send({
        id: 'community.stalker.tv', version: '1.1.0', name: 'Stalker TV',
        description: 'Your own Stalker portal channels',
        logo: `https://${req.headers.host}/logo.png`,
        resources: ['catalog', 'meta', 'stream'], types: ['tv', 'movie', 'series'], idPrefixes: ['stalker:'],
        catalogs: [{ type: 'tv', id: 'stalker', name: 'My channels', extra: [
          { name: 'search' }, { name: 'skip' },
          ...(options.length ? [{ name: 'genre', options }] : [])
        ] }, ...vodCatalogs],
        behaviorHints: { configurable: true }
      });
    }

    if (!['tv', 'movie', 'series'].includes(type) || !rest.length) return send({ error: 'Not found' }, 404);
    const s = await session(cfg);

    if (resource === 'catalog' && KIND[type]) {
      const extra = new URLSearchParams((rest[1] || '').replace(/\.json$/, ''));
      return send({ metas: (await library(s, KIND[type], extra)).map(v => preview(s, KIND[type], v)) });
    }
    const full = decodeURIComponent(rest[0]).replace(/\.json$/, '');
    if (full.startsWith('stalker:lib:')) {
      const [, , token, season, episode] = full.split(':');
      const d = unpack(token);
      const id = 'stalker:lib:' + token;
      const isSeries = d.k === 'series' || d.e;
      if (resource === 'meta') {
        const videos = isSeries ? (await seasons(s, d)).flatMap(x => x.episodes.map(n => ({
          id: `${id}:${x.number}:${n}`, title: 'Episode ' + n, season: x.number, episode: Number(n),
          released: new Date(0).toISOString()
        }))) : undefined;
        return send({ meta: { id, type: isSeries ? 'series' : 'movie', name: d.n, poster: d.p,
          background: d.p, description: d.d, releaseInfo: d.y || undefined, videos } });
      }
      if (resource === 'stream') {
        if (!isSeries) return send({ streams: await play(s, 'vod', d.c, d.n) });
        const x = (await seasons(s, d)).find(x => x.number === Number(season));
        return send({ streams: x ? await play(s, 'vod', x.cmd, `${d.n} S${season}E${episode}`, episode) : [] });
      }
      return send({ error: 'Not found' }, 404);
    }
    const list = await channels(s);

    if (resource === 'catalog') {
      const extra = new URLSearchParams((rest[1] || '').replace(/\.json$/, ''));
      let out = list;
      if (extra.get('genre')) {
        const g = (await genres(s)).find(x => x.title === extra.get('genre'));
        out = g ? out.filter(c => String(c.tv_genre_id) === String(g.id)) : [];
      }
      const term = extra.get('search')?.toLowerCase();
      if (term) out = out.filter(c => c.name.toLowerCase().includes(term));
      const skip = Number(extra.get('skip')) || 0;
      return send({ metas: out.slice(skip, skip + 100).map(c => meta(s, c)) });
    }

    const id = decodeURIComponent(rest[0]).replace(/\.json$/, '').replace('stalker:', '');
    const c = list.find(x => String(x.id) === id);
    if (!c) return send({ error: 'Channel not found' }, 404);
    if (resource === 'meta') return send({ meta: meta(s, c) });

    if (resource === 'stream') {
      const link = await call(s, { type: 'itv', action: 'create_link', cmd: c.cmd });
      const url = String(link?.cmd || '').trim().split(/\s+/).pop();
      if (!/^https?:/.test(url)) { sessions.delete(cfg); return send({ streams: [] }); }
      return send({ streams: [{ url, title: c.name, behaviorHints: {
        notWebReady: true, proxyHeaders: { request: { 'User-Agent': s.ua } }
      } }] });
    }
    send({ error: 'Not found' }, 404);
  } catch (e) {
    console.error(e.message);
    sessions.delete((req.url || '').split('/')[1]);
    send({ error: e.message }, 500);
  }
};
