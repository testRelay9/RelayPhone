// Phone Mirror: renderiza o site num Chromium e entrega blocos de imagem + áreas clicáveis
const http = require('http');
const { chromium, devices } = require('playwright');

const PORT = +process.env.PORT || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.TOKEN || '';
const CSS_W = 390, VIEW_H = 700, SCALE = 1.5, TILE_H = 512, MAX_H = 3072;

let browser;
const sessions = new Map();

async function session(sid) {
  let s = sessions.get(sid);
  if (!s) {
    if (sessions.size >= 1) {
      const [old, o] = [...sessions].sort((a, b) => a[1].used - b[1].used)[0];
      o.ctx?.close(); sessions.delete(old);
    }
    s = { gen: 0, tiles: [], queue: Promise.resolve() };
    sessions.set(sid, s);
    const { defaultBrowserType, ...pixel } = devices['Pixel 7'];
    s.ready = browser.newContext({ ...pixel, viewport: { width: CSS_W, height: VIEW_H },
      deviceScaleFactor: SCALE, locale: 'pt-BR' }).then(async ctx => {
      s.ctx = ctx;
      await ctx.route('**/*', r => {
        const h = new URL(r.request().url()).hostname;
        if (r.request().resourceType() === 'media') return r.abort();
        return /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)|\.internal$/.test(h) ? r.abort() : r.continue();
      });
      ctx.on('page', p => { s.page = p; });   // link que abre em nova aba
      s.page = await ctx.newPage();
    });
  }
  await s.ready;
  s.used = Date.now();
  return s;
}

const settle = async page => {
  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
};

async function snapshot(s) {
  const page = s.page;
  // força o lazy-load rolando a página
  await page.evaluate(async max => {
    for (let y = 0; y < Math.min(document.documentElement.scrollHeight, max); y += 600) {
      scrollTo(0, y); await new Promise(r => setTimeout(r, 60));
    }
    scrollTo(0, 0);
  }, MAX_H);
  await page.waitForTimeout(300);

  const info = await page.evaluate(max => {
    const H = Math.min(Math.max(document.documentElement.scrollHeight, innerHeight), max);
    const hits = [];
    let n = 0;
    document.querySelectorAll('[data-mx]').forEach(e => e.removeAttribute('data-mx'));
    for (const el of document.querySelectorAll('body *')) {
      const tag = el.tagName;
      const field = tag === 'TEXTAREA' || (tag === 'INPUT' && !/^(button|submit|checkbox|radio|hidden|image|reset|file|range|color)$/i.test(el.type)) || el.isContentEditable;
      let hit = field || /^(A|BUTTON|SELECT|SUMMARY|INPUT|LABEL)$/.test(tag) || el.onclick || /^(button|link|tab|menuitem)$/.test(el.getAttribute('role') || '');
      const st = getComputedStyle(el);
      if (!hit && st.cursor === 'pointer' && getComputedStyle(el.parentElement).cursor !== 'pointer') hit = true;
      if (!hit || st.visibility === 'hidden' || +st.opacity === 0) continue;
      const r = el.getBoundingClientRect();
      const x = Math.max(r.left, 0), y = r.top + scrollY;
      const w = Math.min(r.right, innerWidth) - x, h = r.height;
      if (w < 6 || h < 6 || y >= H || y + h <= 0) continue;
      el.setAttribute('data-mx', ++n);
      hits.push({ n, x, y, w, h, t: field ? 'input' : 'click', v: field ? String(el.value || '').slice(0, 200) : undefined });
      if (n >= 500) break;
    }
    return { height: H, hits, title: document.title };
  }, MAX_H);

  s.gen++;
  s.tiles = [];
  const tiles = [];
  for (let y = 0, i = 0; y < info.height; y += TILE_H, i++) {
    const h = Math.min(TILE_H, info.height - y);
    s.tiles.push(await page.screenshot({ type: 'jpeg', quality: 82, fullPage: true, animations: 'disabled',
      clip: { x: 0, y, width: CSS_W, height: h } }));
    tiles.push({ i, y, h });
  }
  return { gen: s.gen, url: page.url(), title: info.title, width: CSS_W, height: info.height, tiles, hits: info.hits };
}

async function act(route, body) {
  const s = await session(body.sid);
  const run = async () => {
    if (route === '/open') {
      if (!/^https?:\/\//i.test(body.url)) throw new Error('url inválida');
      await s.page.goto(body.url, { waitUntil: 'domcontentloaded', timeout: 25000 });
    } else {
      if (body.gen !== s.gen) { const e = new Error('stale'); e.code = 409; throw e; }
      const el = s.page.locator(`[data-mx="${+body.n}"]`).first();
      if (route === '/click') await el.click({ timeout: 5000 }).catch(() => el.dispatchEvent('click'));
      else {
        await el.fill(String(body.text), { timeout: 5000 });
        if (body.enter) await el.press('Enter');
      }
      await s.page.waitForTimeout(400);
    }
    await settle(s.page);
    return snapshot(s);
  };
  const p = s.queue.then(run, run);
  s.queue = p.catch(() => {});
  return p;
}

const server = http.createServer(async (req, res) => {
  const send = (code, data, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type });
    res.end(type === 'application/json' ? JSON.stringify(data) : data);
  };
  try {
    const u = new URL(req.url, 'http://x');
    if (TOKEN && req.headers['x-token'] !== TOKEN && u.searchParams.get('k') !== TOKEN) return send(401, { error: 'token' });
    if (req.method === 'GET' && u.pathname === '/ping') return send(200, { ok: true });
    if (req.method === 'GET' && u.pathname === '/tile') {
      const s = sessions.get(u.searchParams.get('sid'));
      const img = s && +u.searchParams.get('gen') === s.gen && s.tiles[+u.searchParams.get('i')];
      return img ? send(200, img, 'image/jpeg') : send(404, { error: 'sem bloco' });
    }
    if (req.method === 'POST' && ['/open', '/click', '/type'].includes(u.pathname)) {
      let raw = '';
      for await (const c of req) { raw += c; if (raw.length > 1e5) throw new Error('corpo grande'); }
      return send(200, await act(u.pathname, JSON.parse(raw)));
    }
    send(404, { error: 'rota' });
  } catch (e) { send(e.code === 409 ? 409 : 500, { error: String(e.message || e).split('\n')[0] }); }
});

setInterval(() => {
  for (const [id, s] of sessions) if (Date.now() - s.used > 20 * 60e3) { s.ctx?.close(); sessions.delete(id); }
}, 60e3).unref();

chromium.launch({ args: ['--disable-dev-shm-usage', '--disable-gpu', '--renderer-process-limit=1'] }).then(b => { browser = b; server.listen(PORT, HOST, () => console.log(`mirror em http://${HOST}:${PORT}`)); });
