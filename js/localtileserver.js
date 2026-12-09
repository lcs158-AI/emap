/**
 * 跬步地图 · 本地/局域网/公网瓦片服务目录（localtileserver.json）
 *
 * 设计目标：程序内不写死任何瓦片服务地址，全部来自本机配置文件。
 * 读取顺序：fetch data/localtileserver.json -> localStorage 缓存 -> 用户选择本地文件。
 *
 * 服务类型（type）：
 *   xlc      本机小刘藏经阁“列图层”浏览（复用 window.XLC.openDialog(base)）
 *   xlc-ext  经小刘藏经阁 /api/ext 代理的局域网影像（时间序列，底图切换）
 *   xyz      通用 XYZ 瓦片（含局域网直连、公网底图），直接用 ol.source.XYZ
 */
(function () {
    'use strict';

    const CATALOG_URL = 'data/localtileserver.json';
    const EXAMPLE_URL = 'data/localtileserver.example.json';
    const LS_KEY = 'xlc.localtileserver.v1';
    const SRID = 3857;

    const state = {
        catalog: null,
        sourceLabel: '',
        panel: null,
        listEl: null,
        datesCache: {},       // base -> dates[]
        extLayer: null,
        baseHidden: null,
        extDate: {}
    };

    const EXAMPLE_TEXT = `{
  "version": 1,
  "services": [
    { "id": "xlc-local", "name": "本机·小刘藏经阁", "type": "xlc",
      "base": "http://127.0.0.1:8010", "group": "本地" },
    { "id": "ext-usage", "name": "局域网影像(时间序列)", "type": "xlc-ext",
      "base": "http://127.0.0.1:8010", "srid": 3857, "group": "局域网" },
    { "id": "lan-xyz", "name": "局域网影像直连", "type": "xyz",
      "url": "http://<lan-ip>:<port>/.../{z}/{x}/{y}?srid=3857&date=<date>",
      "minZoom": 7, "maxZoom": 20, "group": "局域网" },
    { "id": "osm", "name": "OSM 公网底图", "type": "xyz",
      "url": "https://tile.openstreetmap.org/{z}/{x}/{y}.png", "maxZoom": 19, "group": "公网" }
  ]
}`;

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
        ));
    }
    function normBase(v) { return String(v || '').trim().replace(/\/+$/, ''); }

    // ---------- 目录加载 ----------
    function parseCatalog(text) {
        const data = JSON.parse(text);
        if (!data || !Array.isArray(data.services)) throw new Error('缺少 services 数组');
        return data;
    }

    async function loadCatalog() {
        // 1) fetch 固定路径
        try {
            const r = await fetch(CATALOG_URL, { cache: 'no-store' });
            if (r.ok) {
                state.catalog = parseCatalog(await r.text());
                state.sourceLabel = CATALOG_URL;
                return state.catalog;
            }
        } catch (e) { /* ignore */ }
        // 2) localStorage 缓存
        try {
            const cached = localStorage.getItem(LS_KEY);
            if (cached) {
                state.catalog = parseCatalog(cached);
                state.sourceLabel = '本地缓存';
                return state.catalog;
            }
        } catch (e) { /* ignore */ }
        // 3) 无 → 让用户选择文件
        state.catalog = null;
        return null;
    }

    function applyCatalog(catalog, label) {
        state.catalog = catalog;
        state.sourceLabel = label || '';
        // 若目录里有 xlc 服务，设置成 XLC 默认基址，保证 map.js 既有调用可用
        const xlc = (catalog.services || []).find((s) => s && s.type === 'xlc' && s.base);
        if (xlc && window.XLC && typeof window.XLC.setBase === 'function') {
            window.XLC.setBase(normBase(xlc.base));
        }
    }

    // ---------- 地图底图切换 ----------
    function isBaseMapLayer(layer) {
        try {
            const src = layer.getSource && layer.getSource();
            const urls = src && src.getUrls ? src.getUrls() : null;
            const u = Array.isArray(urls) ? urls.join(' ') : String((src && src.getUrl && src.getUrl()) || '');
            return /tianditu\.gov\.cn|arcgisonline\.com/i.test(u);
        } catch (e) { return false; }
    }

    function hideBaseMaps() {
        if (state.baseHidden) return;
        if (!window.map) return;
        const snap = [];
        window.map.getLayers().forEach((layer) => {
            if (layer === state.extLayer) return;
            if (isBaseMapLayer(layer)) {
                snap.push({ layer, visible: layer.getVisible() });
                layer.setVisible(false);
            }
        });
        state.baseHidden = snap;
    }
    function restoreBaseMaps() {
        if (!state.baseHidden) return;
        state.baseHidden.forEach((e) => e.layer.setVisible(e.visible));
        state.baseHidden = null;
    }

    // ---------- xyz / 时间序列加载 ----------
    function addXyzLayer(service) {
        if (!window.map || !window.ol) throw new Error('地图尚未就绪');
        const url = service.url;
        if (!url) throw new Error('缺少 url');
        const layer = new ol.layer.Tile({
            source: new ol.source.XYZ({
                url: url,
                minZoom: service.minZoom || 0,
                maxZoom: service.maxZoom || 20,
                crossOrigin: 'anonymous',
                attributions: service.name || ''
            }),
            zIndex: service.zIndex != null ? service.zIndex : -1
        });
        layer.set('xlcExternal', true);
        layer.set('name', service.name || service.id || 'XYZ');
        window.map.addLayer(layer);
        const ext = service.extent;
        if (ext && ext.length === 4 && ext.every(Number.isFinite)) {
            window.map.getView().fit(ext, { padding: [40, 40, 40, 40], duration: 400 });
        }
        // 作为底图，隐藏现有底图避免被盖
        hideBaseMaps();
    }

    async function fetchJson(url) {
        const r = await fetch(url, { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }

    async function loadExtDates(base) {
        const b = normBase(base);
        if (state.datesCache[b]) return state.datesCache[b];
        const d = await fetchJson(b + '/api/ext/detail');
        const dates = (d && d.data && d.data.version_info && d.data.version_info.dates) || [];
        state.datesCache[b] = dates.slice().sort().reverse();
        return state.datesCache[b];
    }

    function boundExtent(bound) {
        try {
            const g = typeof bound === 'string' ? JSON.parse(bound) : bound;
            const ring = g && g.coordinates && g.coordinates[0];
            if (!ring || !ring.length) return null;
            let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
            for (const p of ring) {
                if (p[0] < xmin) xmin = p[0];
                if (p[1] < ymin) ymin = p[1];
                if (p[0] > xmax) xmax = p[0];
                if (p[1] > ymax) ymax = p[1];
            }
            return [xmin, ymin, xmax, ymax];
        } catch (e) { return null; }
    }

    async function applyExtDate(service, date) {
        if (!window.map || !window.ol) throw new Error('地图尚未就绪');
        const base = normBase(service.base);
        const srid = service.srid || SRID;
        const b = await fetchJson(base + '/api/ext/bound?date=' + encodeURIComponent(date) + '&srid=' + srid);
        const info = (b && b.data) || {};
        const extent = boundExtent(info.bound);
        const url = base + '/api/ext/tile/' + encodeURIComponent(date) + '/{z}/{x}/{y}.png?srid=' + srid;
        const source = new ol.source.XYZ({
            url: url,
            minZoom: info.min_zoom || 7,
            maxZoom: info.max_zoom || 20,
            crossOrigin: 'anonymous',
            attributions: service.name || ''
        });
        if (!state.extLayer) {
            state.extLayer = new ol.layer.Tile({ source: source, zIndex: -1 });
            state.extLayer.set('xlcExternal', true);
            state.extLayer.set('name', service.name || '局域网影像');
            window.map.addLayer(state.extLayer);
        } else {
            state.extLayer.setSource(source);
        }
        state.extLayer.setVisible(true);
        hideBaseMaps();
        if (extent) window.map.getView().fit(extent, { padding: [40, 40, 40, 40], maxZoom: 14, duration: 500 });
        state.extDate[service.id] = date;
        return { extent };
    }

    // ---------- 面板 UI ----------
    function ensureStyle() {
        if (document.getElementById('lts-style')) return;
        const style = document.createElement('style');
        style.id = 'lts-style';
        style.textContent = `
.lts-mask{position:fixed;inset:0;background:rgba(6,20,32,.42);display:none;align-items:center;justify-content:center;z-index:100000;}
.lts-panel{width:min(520px,94vw);max-height:84vh;display:flex;flex-direction:column;background:#fff;border-radius:10px;box-shadow:0 18px 48px rgba(0,0,0,.28);overflow:hidden;font-size:13px;color:#1c2b36;}
.lts-head{display:flex;align-items:center;justify-content:space-between;padding:14px 16px 8px;}
.lts-head strong{font-size:15px;}
.lts-head .x{border:0;background:transparent;font-size:20px;line-height:1;color:#7a8b98;cursor:pointer;}
.lts-sub{padding:0 16px 8px;color:#7a8b98;font-size:12px;word-break:break-all;}
.lts-list{flex:1;overflow:auto;border-top:1px solid #eef2f6;}
.lts-group{background:#f5f8fb;color:#5a6b77;font-size:12px;padding:6px 16px;font-weight:600;}
.lts-row{padding:10px 16px;border-bottom:1px solid #f3f6f9;}
.lts-row .top{display:flex;align-items:center;gap:8px;}
.lts-row .name{font-weight:500;flex:1;word-break:break-all;}
.lts-tag{font-size:11px;padding:1px 7px;border-radius:9px;background:#e8f3ff;color:#1464ff;}
.lts-tag.ext{background:#eafaf1;color:#0a8a4a;}
.lts-tag.xyz{background:#fff3e0;color:#b26a00;}
.lts-btn{border:1px solid #1464ff;background:#1464ff;color:#fff;border-radius:5px;padding:4px 12px;font-size:12px;cursor:pointer;}
.lts-btn.ghost{background:#fff;color:#1464ff;}
.lts-meta{color:#8a9aa6;font-size:11px;margin-top:3px;word-break:break-all;}
.lts-ext{margin-top:8px;display:none;gap:8px;align-items:center;flex-wrap:wrap;}
.lts-ext select{flex:1;min-width:120px;padding:4px 6px;border:1px solid #cfdbe4;border-radius:5px;color:#111;background:#fff;}
.lts-foot{display:flex;gap:8px;align-items:center;justify-content:space-between;padding:10px 16px;border-top:1px solid #eef2f6;flex-wrap:wrap;}
.lts-foot .l{display:flex;gap:8px;}
.lts-note{padding:10px 16px;color:#8a5a00;background:#fff8e6;font-size:12px;line-height:1.6;}
.lts-spec{padding:0;max-height:0;overflow:hidden;transition:max-height .2s;background:#0f2233;color:#cfe3f5;}
.lts-spec.open{max-height:320px;overflow:auto;padding:10px 16px;}
.lts-spec pre{margin:0;font-size:11px;line-height:1.5;white-space:pre-wrap;word-break:break-all;color:#cfe3f5;}
.lts-spec a{color:#7fd0ff;}
.lts-st{font-size:12px;color:#5a6b77;margin-left:4px;}
`;
        document.head.appendChild(style);
    }

    function ensurePanel() {
        if (state.panel) return state.panel;
        ensureStyle();
        const mask = document.createElement('div');
        mask.className = 'lts-mask';
        mask.innerHTML = `
          <div class="lts-panel" role="dialog" aria-modal="true" aria-label="加载本地瓦片">
            <div class="lts-head"><strong>📦 瓦片服务</strong><button class="x" type="button" title="关闭">×</button></div>
            <div class="lts-sub"></div>
            <div class="lts-list"></div>
            <div class="lts-spec"></div>
            <div class="lts-foot">
              <div class="l">
                <button class="lts-btn ghost" type="button" data-act="spec">格式说明</button>
                <button class="lts-btn ghost" type="button" data-act="file">选择本地配置</button>
              </div>
              <div class="l"><span class="lts-st"></span></div>
            </div>
            <input type="file" accept=".json,application/json" style="display:none">
          </div>`;
        document.body.appendChild(mask);
        state.panel = mask;
        state.listEl = mask.querySelector('.lts-list');
        state.specEl = mask.querySelector('.lts-spec');
        state.subEl = mask.querySelector('.lts-sub');
        state.stEl = mask.querySelector('.lts-st');

        const close = () => { mask.style.display = 'none'; };
        mask.querySelector('.x').addEventListener('click', close);
        mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && mask.style.display === 'flex') close(); });

        mask.querySelector('[data-act="spec"]').addEventListener('click', () => {
            const open = state.specEl.classList.toggle('open');
            if (open) renderSpec();
        });
        const fileInput = mask.querySelector('input[type=file]');
        mask.querySelector('[data-act="file"]').addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', () => handleFile(fileInput));
        return mask;
    }

    function renderSpec() {
        state.specEl.innerHTML =
            '<div style="margin-bottom:6px;color:#9fd0ff;">localtileserver.json 格式说明：services 为数组，type 支持 xlc / xlc-ext / xyz。'
            + '示例（可用“选择本地配置”载入）：</div><pre>' + esc(EXAMPLE_TEXT) + '</pre>';
    }

    function tagOf(type) {
        if (type === 'xlc-ext') return '<span class="lts-tag ext">局域网/时间序列</span>';
        if (type === 'xyz') return '<span class="lts-tag xyz">XYZ</span>';
        return '<span class="lts-tag">本机</span>';
    }

    function renderList() {
        const list = state.listEl;
        list.innerHTML = '';
        const catalog = state.catalog;
        if (!catalog || !catalog.services || !catalog.services.length) {
            const note = document.createElement('div');
            note.className = 'lts-note';
            note.innerHTML = '未找到服务配置。请把 <code>data/localtileserver.json</code> 放到本机（不提交），'
                + '或点击“选择本地配置”载入一个 JSON 文件（格式见“格式说明”）。';
            list.appendChild(note);
            return;
        }
        const groups = {};
        catalog.services.forEach((s) => {
            const g = s.group || '服务';
            (groups[g] = groups[g] || []).push(s);
        });
        Object.keys(groups).forEach((g) => {
            const gh = document.createElement('div');
            gh.className = 'lts-group';
            gh.textContent = g;
            list.appendChild(gh);
            groups[g].forEach((s) => list.appendChild(renderRow(s)));
        });
    }

    function renderRow(service) {
        const row = document.createElement('div');
        row.className = 'lts-row';
        const sub = service.type === 'xyz'
            ? (service.url || '')
            : (normBase(service.base) || '');
        row.innerHTML = `
          <div class="top">
            <span class="name">${esc(service.name || service.id || '未命名')}</span>
            ${tagOf(service.type)}
            <button class="lts-btn" type="button" data-act="load">加载</button>
          </div>
          <div class="lts-meta">${esc(sub)}</div>
          ${service.type === 'xlc-ext' ? '<div class="lts-ext"><select></select><button class="lts-btn" type="button" data-act="ext">加载影像</button></div>' : ''}
        `;
        const loadBtn = row.querySelector('[data-act="load"]');
        loadBtn.addEventListener('click', () => onLoad(service, row));

        if (service.type === 'xlc-ext') {
            const sel = row.querySelector('.lts-ext select');
            const extBtn = row.querySelector('[data-act="ext"]');
            row.querySelector('.lts-ext').style.display = 'flex';
            extBtn.addEventListener('click', async () => {
                const date = sel.value;
                if (!date) { status('请选择时相'); return; }
                try {
                    status('加载影像 ' + date + ' …');
                    await applyExtDate(service, date);
                    status('已加载时相 ' + date);
                } catch (e) {
                    status('加载失败：' + (e && e.message ? e.message : e));
                }
            });
            fillDates(service, sel);
        }
        return row;
    }

    async function fillDates(service, sel) {
        sel.innerHTML = '<option value="">加载时相…</option>';
        try {
            const dates = await loadExtDates(service.base);
            sel.innerHTML = dates.length
                ? dates.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('')
                : '<option value="">无可用时相</option>';
        } catch (e) {
            sel.innerHTML = '<option value="">时相加载失败</option>';
            status('时相获取失败：' + (e && e.message ? e.message : e));
        }
    }

    function onLoad(service, row) {
        try {
            if (service.type === 'xlc') {
                if (!window.XLC || typeof window.XLC.openDialog !== 'function') {
                    status('XLC 模块未就绪'); return;
                }
                closePanel();
                window.XLC.openDialog(service.base);
                return;
            }
            if (service.type === 'xyz') {
                status('加载 XYZ …');
                addXyzLayer(service);
                status('已加载：' + (service.name || service.id));
                return;
            }
            if (service.type === 'xlc-ext') {
                const area = row.querySelector('.lts-ext');
                if (area) area.style.display = 'flex';
                status('请选择时相后点“加载影像”');
                return;
            }
            status('未知服务类型：' + service.type);
        } catch (e) {
            status('加载失败：' + (e && e.message ? e.message : e));
        }
    }

    function status(msg) { if (state.stEl) state.stEl.textContent = msg || ''; }

    function closePanel() { if (state.panel) state.panel.style.display = 'none'; }

    async function handleFile(input) {
        const file = input.files && input.files[0];
        if (!file) return;
        try {
            const text = await file.text();
            const catalog = parseCatalog(text);
            applyCatalog(catalog, '本地文件：' + file.name);
            try { localStorage.setItem(LS_KEY, text); } catch (e) { /* ignore */ }
            renderList();
            status('已载入：' + file.name);
        } catch (e) {
            status('文件解析失败：' + (e && e.message ? e.message : e));
        }
    }

    async function open() {
        ensurePanel();
        state.panel.style.display = 'flex';
        if (!state.catalog) {
            state.subEl.textContent = '正在读取服务配置…';
            const catalog = await loadCatalog();
            if (catalog) applyCatalog(catalog, state.sourceLabel);
        }
        state.subEl.textContent = state.catalog
            ? `配置来源：${state.sourceLabel || CATALOG_URL} · ${state.catalog.services.length} 个服务`
            : '未找到配置，可“选择本地配置”载入 JSON';
        renderList();
    }

    window.LOCALTILESERVER = { open, applyExtDate, addXyzLayer };

    // 预加载目录（不阻塞）：尽早把 XLC 默认基址设置好，供 map.js 既有逻辑使用
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => { loadCatalog().then((c) => { if (c) applyCatalog(c, state.sourceLabel); }).catch(() => {}); });
    } else {
        loadCatalog().then((c) => { if (c) applyCatalog(c, state.sourceLabel); }).catch(() => {});
    }
})();
