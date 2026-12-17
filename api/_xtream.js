// Xtream Codes backend. Files starting with _ are not exposed as routes by Vercel.
const cache = new Map();
const CAT = { tv: 'get_live_categories', movie: 'get_vod_categories', series: 'get_series_categories' };
const LIST = { tv: 'get_live_streams', movie: 'get_vod_streams', series: 'get_series' };
const KIND = { tv: 'live', movie: 'movie', series: 'series' };
const NAMES = { tv: 'My channels', movie: 'My movies', series: 'My series' };

async function api(c, action, params = {}) {
  const q = new URLSearchParams({ username: c.user, password: c.pass, ...(action && { action }), ...params });
  const key = `${c.base}?${q}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60000) return hit.data;
  const r = await fetch(`${c.base}/player_api.php?${q}`, { headers: { 'User-Agent': c.ua }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('Server HTTP ' + r.status);
  const data = await r.json();
  if (cache.size > 50) cache.clear();
  cache.set(key, { at: Date.now(), data });
  return data;
}

const item = (type, x) => ({
  id: `xt:${KIND[type]}:${type === 'series' ? x.series_id : x.stream_id}`,
  type, name: x.name,
  poster: x.stream_icon || x.cover || undefined,
  ...(type === 'tv' && { posterShape: 'square' })
});

module.exports = async (c, { resource, type, rest, send, host }) => {
  if (resource === 'manifest.json') {
    const login = await api(c);
    if (!Number(login.user_info?.auth)) throw new Error('Login failed');
    const catalogs = await Promise.all(Object.keys(CAT).map(async t => {
      const cats = await api(c, CAT[t]).catch(() => []);
      return { type: t, id: 'xtream', name: NAMES[t], extra: [{ name: 'search' }, { name: 'skip' },
        ...(cats.length ? [{ name: 'genre', options: cats.map(x => x.category_name) }] : [])] };
    }));
    return send({ id: 'community.xtream.tv', version: '1.2.0', name: 'Xtream TV',
      description: 'Your own Xtream Codes library', logo: `https://${host}/logo.png`,
      resources: ['catalog', 'meta', 'stream'], types: ['tv', 'movie', 'series'], idPrefixes: ['xt:'],
      catalogs, behaviorHints: { configurable: true } });
  }
  if (!CAT[type] || !rest.length) return send({ error: 'Not found' }, 404);

  if (resource === 'catalog') {
    const extra = new URLSearchParams((rest[1] || '').replace(/\.json$/, ''));
    let params = {};
    if (extra.get('genre')) {
      const g = (await api(c, CAT[type])).find(x => x.category_name === extra.get('genre'));
      if (!g) return send({ metas: [] });
      params = { category_id: g.category_id };
    }
    let list = await api(c, LIST[type], params);
    const term = extra.get('search')?.toLowerCase();
    if (term) list = list.filter(x => String(x.name).toLowerCase().includes(term));
    const skip = Number(extra.get('skip')) || 0;
    return send({ metas: list.slice(skip, skip + 100).map(x => item(type, x)) });
  }

  const full = decodeURIComponent(rest[0]).replace(/\.json$/, '');
  const [, , id, season, episode] = full.split(':');
  const meta = { id: `xt:${KIND[type]}:${id}`, type };
  const file = (folder, name, ext) => `${c.base}/${folder}/${encodeURIComponent(c.user)}/${encodeURIComponent(c.pass)}/${name}.${ext}`;
  const stream = (url, title) => ({ url, title, behaviorHints: {
    notWebReady: true, proxyHeaders: { request: { 'User-Agent': c.ua } } } });

  if (type === 'tv') {
    const x = (await api(c, LIST.tv)).find(x => String(x.stream_id) === id);
    if (resource === 'meta') return x ? send({ meta: item('tv', x) }) : send({ error: 'Not found' }, 404);
    return send({ streams: [stream(file('live', id, 'm3u8'), 'HLS'), stream(file('live', id, 'ts'), 'MPEG-TS')] });
  }
  if (type === 'movie') {
    const v = await api(c, 'get_vod_info', { vod_id: id });
    const info = v.info || {}, d = v.movie_data || {};
    if (resource === 'meta') return send({ meta: { ...meta, name: d.name || info.name,
      poster: info.movie_image, background: info.movie_image, description: info.plot } });
    return send({ streams: [stream(file('movie', id, d.container_extension || 'mp4'), d.name || 'Play')] });
  }
  const v = await api(c, 'get_series_info', { series_id: id });
  const info = v.info || {};
  const eps = Object.values(v.episodes || {}).flat();
  if (resource === 'meta') return send({ meta: { ...meta, name: info.name, poster: info.cover,
    background: info.cover, description: info.plot,
    videos: eps.map(e => ({ id: `${meta.id}:${e.season}:${e.episode_num}`, title: e.title || 'Episode ' + e.episode_num,
      season: Number(e.season), episode: Number(e.episode_num), released: new Date(0).toISOString() })) } });
  const e = eps.find(e => String(e.season) === season && String(e.episode_num) === episode);
  send({ streams: e ? [stream(file('series', e.id, e.container_extension || 'mp4'), e.title || 'Play')] : [] });
};
