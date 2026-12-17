/*
 * 跬步地图 · 小刘本地云瓦片接入
 * 仅使用 OpenLayers 全局对象；服务基址独立于 config.js 的 API_BASE_URL。
 */
(function () {
    'use strict';

    // 服务基址优先级：localtileserver.json 中首个 xlc 服务 > 旧 data/tiles.json > 空
    const TILES_CONFIG_URL = 'data/tiles.json';
    const CATALOG_CONFIG_URL = 'data/localtileserver.json';
    const REQUEST_TIMEOUT = 3000;
    const state = {
        popup: null,
        highlight: null,
        selectionSerial: 0,
        serviceWarned: false,
        catalogBySource: {}, // 每个服务地址一份目录缓存，key 为该地址（空串表默认）
        baseUrl: '',
        basePromise: null
    };

    // 对话框当前使用的服务地址；为空走 tiles.json 默认地址
    let dialogBase = '';

    function normalizeBase(value) {
        return String(value || '').trim().replace(/\/+$/, '');
    }

    function base() {
        return state.baseUrl;
    }

    async function ensureBase() {
        if (state.basePromise) return state.basePromise;
        state.basePromise = (async () => {
            // 1) 目录 localtileserver.json 中首个 xlc 服务
            try {
                const r = await fetch(CATALOG_CONFIG_URL, { cache: 'no-store' });
                if (r.ok) {
                    const c = await r.json();
                    const svc = (c && Array.isArray(c.services) ? c.services : [])
                        .find((s) => s && s.type === 'xlc' && s.base);
                    if (svc) {
                        state.baseUrl = normalizeBase(svc.base);
                        return state.baseUrl;
                    }
                }
            } catch (e) { /* ignore */ }
            // 2) 兼容旧的 tiles.json
            try {
                const r = await fetch(TILES_CONFIG_URL, { cache: 'no-store' });
                if (r.ok) {
                    const c = await r.json();
                    state.baseUrl = normalizeBase(c && (c.base || c.url));
                    return state.baseUrl;
                }
            } catch (e) { /* ignore */ }
            state.baseUrl = '';
            warnService(new Error('未配置本地瓦片服务（localtileserver.json）'));
            return '';
        })();
        return state.basePromise;
    }

    // 由目录模块（localtileserver.js）在解析配置后调用，直接指定默认 XLC 基址
    function setBase(value) {
        state.baseUrl = normalizeBase(value);
        state.basePromise = Promise.resolve(state.baseUrl);
        return state.baseUrl;
    }

    function warnService(err) {
        if (state.serviceWarned) return;
        state.serviceWarned = true;
        console.warn('[XLC] 本地瓦片服务暂不可用，已跳过本次加载', err);
    }

    async function fetchJson(path, opts = {}) {
        const serviceBase = normalizeBase(opts.base) || (await ensureBase());
        if (!serviceBase) throw new Error('tiles.json 未配置有效地址');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), opts.timeout || REQUEST_TIMEOUT);
        try {
            const response = await fetch(`${serviceBase}${path}`, { signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } finally {
            clearTimeout(timer);
        }
    }

    // source 为空时走默认地址（tiles.json）；否则按该来源地址请求并单独缓存
    async function listLayers(source) {
        const src = normalizeBase(source);
        const key = src;
        if (!state.catalogBySource[key]) {
            state.catalogBySource[key] = fetchJson('/api/layers', { base: src }).then((data) => {
                return Array.isArray(data.layers) ? data.layers : [];
            }).catch((err) => {
                warnService(err);
                return [];
            });
        }
        return state.catalogBySource[key];
    }

    async function meta(id, source) {
        // 目录同时包含栅格与矢量；当前详情接口只支持矢量，不能单独依赖详情接口
        const src = normalizeBase(source);
        const layers = await listLayers(src);
        const summary = layers.find(item => item.id === id);
        if (!summary) return null;
        if (summary.type !== 'vector') {
            summary._base = src || (await ensureBase());
            return summary;
        }
        try {
            const detail = await fetchJson(`/api/layers/${encodeURIComponent(id)}`, { base: src });
            return Object.assign({}, summary, detail, {
                id: summary.id,
                type: summary.type,
                url: summary.url,
                extent: detail.extent || summary.extent,
                attr_fields: detail.attr_fields || summary.attr_fields,
                _base: src || (await ensureBase())
            });
        } catch (err) {
            summary._base = src || (await ensureBase());
            return summary;
        }
    }

    function tagLayer(layer, metaData, options) {
        layer.set('name', options.name || metaData.name || metaData.id);
        layer.set('xlcId', metaData.id);
        layer.set('xlcType', metaData.type);
        layer.set('xlcMeta', metaData);
        return layer;
    }

    function layerBase(metaData) {
        return normalizeBase(metaData._base) || base();
    }

    function makeRasterLayer(metaData, options = {}) {
        return tagLayer(new ol.layer.Tile({
            source: new ol.source.XYZ({
                url: `${layerBase(metaData)}${metaData.url}`,
                crossOrigin: 'anonymous',
                minZoom: metaData.minzoom ?? 6,
                maxZoom: metaData.maxzoom ?? 14,
                tileSize: 256
            }),
            visible: options.visible !== false
        }), metaData, options);
    }

    function colorWithAlpha(color, opacity) {
        try {
            const value = ol.color.asArray(color).slice();
            value[3] = opacity;
            return value;
        } catch (err) {
            return `rgba(20, 100, 255, ${opacity})`;
        }
    }

    function makeMvtStyle(styleConfig = {}) {
        return new ol.style.Style({
            fill: new ol.style.Fill({
                color: colorWithAlpha(styleConfig.fill || '#1464ff', styleConfig.fillOpacity ?? 0.2)
            }),
            stroke: new ol.style.Stroke({
                color: styleConfig.stroke || '#0b3fa8',
                width: styleConfig.strokeWidth ?? 1.5
            })
        });
    }

    function makeMvtLayer(metaData, options = {}) {
        return tagLayer(new ol.layer.VectorTile({
            source: new ol.source.VectorTile({
                format: new ol.format.MVT(),
                url: `${layerBase(metaData)}${metaData.url}`,
                minZoom: metaData.minzoom ?? 8,
                maxZoom: metaData.maxzoom ?? 16,
                tileSize: 256
            }),
            style: makeMvtStyle(options.style),
            visible: options.visible !== false
        }), metaData, options);
    }

    function makeItem(metaData, options = {}) {
        if (!metaData || !metaData.id || !metaData.url) return null;
        const layer = metaData.type === 'vector'
            ? makeMvtLayer(metaData, options)
            : makeRasterLayer(metaData, options);
        const visible = options.visible !== false;
        return {
            layer,
            name: options.name || metaData.name || metaData.id,
            visible,
            labelField: options.label_field || (metaData.type === 'vector' ? '项目名称' : ''),
            linkField: options.link_field || ''
        };
    }

    function isXlcLayer(layer) {
        return !!(layer && layer.get && layer.get('xlcId'));
    }

    function isXlcVectorLayer(layer) {
        return isXlcLayer(layer) && layer.get('xlcType') === 'vector';
    }

    // source 省略时只按 id 匹配；传入 source 时须 id 与来源地址都一致才算已加载
    function findExistingLayer(id, source) {
        const src = normalizeBase(source);
        let match = null;
        (window.dynamicLayers || []).some((entry) => {
            const layer = entry.layer;
            if (layer.get('xlcId') !== id) return false;
            if (!source) return (match = layer), true;
            const metaData = layer.get('xlcMeta') || {};
            if (normalizeBase(metaData._base) === src) return (match = layer), true;
            return false;
        });
        return match;
    }

    function refreshLayerControl() {
        if (typeof window.createLayerControl === 'function') window.createLayerControl();
    }

    async function add(idOrMeta, options = {}) {
        const metaData = typeof idOrMeta === 'string' ? await meta(idOrMeta, options.base) : idOrMeta;
        if (!metaData || !metaData.id) return null;
        const existing = findExistingLayer(metaData.id, options.base);
        if (existing) return existing;

        const item = makeItem(metaData, options);
        if (!item) return null;
        map.addLayer(item.layer);
        window.dynamicLayers.push(item);
        refreshLayerControl();
        return item.layer;
    }

    function ensurePopup() {
        if (state.popup) return state.popup;
        const element = document.createElement('div');
        element.className = 'ol-popup xlc-popup';
        element.style.display = 'none';
        const overlay = new ol.Overlay({
            element,
            positioning: 'bottom-center',
            offset: [0, -10],
            stopEvent: true
        });
        map.addOverlay(overlay);
        state.popup = overlay;
        return overlay;
    }

    function ensureHighlight() {
        if (state.highlight) return state.highlight;
        const layer = new ol.layer.Vector({
            source: new ol.source.Vector(),
            zIndex: 1000,
            style: new ol.style.Style({
                fill: new ol.style.Fill({ color: 'rgba(255, 214, 64, 0.16)' }),
                stroke: new ol.style.Stroke({ color: '#ffd640', width: 3 })
            })
        });
        layer.set('xlcHighlight', true);
        map.addLayer(layer);
        state.highlight = layer;
        return layer;
    }

    function clearSelection() {
        state.selectionSerial++;
        if (state.highlight) state.highlight.getSource().clear();
        if (state.popup) {
            state.popup.setPosition(undefined);
            state.popup.getElement().style.display = 'none';
        }
    }

    function orderedEntries(properties, attrFields) {
        const entries = [];
        const used = new Set();
        (attrFields || []).forEach((key) => {
            if (Object.prototype.hasOwnProperty.call(properties, key)) {
                entries.push([key, properties[key]]);
                used.add(key);
            }
        });
        Object.keys(properties).forEach((key) => {
            if (used.has(key) || key === 'geometry' || key.startsWith('_')) return;
            const value = properties[key];
            if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
                entries.push([key, value]);
            }
        });
        return entries;
    }

    function renderPopup(properties, metaData, coordinate) {
        const overlay = ensurePopup();
        const element = overlay.getElement();
        element.innerHTML = '';

        const container = document.createElement('div');
        container.style.cssText = 'position:relative;min-width:280px;max-width:460px;max-height:50vh;overflow:auto;padding:12px 16px 12px 12px;';

        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.textContent = '×';
        closeButton.setAttribute('aria-label', '关闭属性');
        closeButton.style.cssText = 'position:absolute;right:3px;top:2px;border:0;background:transparent;font-size:20px;cursor:pointer;color:#666;';
        closeButton.addEventListener('click', clearSelection);
        container.appendChild(closeButton);

        const title = document.createElement('div');
        title.textContent = metaData.name || metaData.id;
        title.style.cssText = 'font-weight:600;margin:0 22px 8px 0;color:#123b56;';
        container.appendChild(title);

        const table = document.createElement('table');
        table.style.cssText = 'border-collapse:collapse;width:100%;font-size:12px;line-height:1.6;';
        orderedEntries(properties, metaData.attr_fields).forEach(([key, value]) => {
            const row = document.createElement('tr');
            const nameCell = document.createElement('th');
            nameCell.textContent = key;
            nameCell.style.cssText = 'text-align:left;vertical-align:top;white-space:nowrap;padding:4px 10px 4px 0;color:#666;font-weight:500;border-bottom:1px solid #eee;';
            const valueCell = document.createElement('td');
            valueCell.textContent = value === null || value === '' ? '—' : String(value);
            valueCell.style.cssText = 'padding:4px 0;color:#222;border-bottom:1px solid #eee;word-break:break-all;';
            row.append(nameCell, valueCell);
            table.appendChild(row);
        });
        container.appendChild(table);
        element.appendChild(container);
        overlay.setPosition(coordinate);
        element.style.display = 'block';
    }

    async function verifyProperties(metaData, coordinate, clientProperties, serial) {
        try {
            const lonLat = ol.proj.toLonLat(coordinate);
            const query = new URLSearchParams({
                layer_id: metaData.id,
                lon: String(lonLat[0]),
                lat: String(lonLat[1])
            });
            const data = await fetchJson(`/api/query/point?${query.toString()}`, { base: metaData._base });
            if (serial !== state.selectionSerial) return;
            const serverProperties = data.features && data.features[0];
            if (serverProperties) {
                renderPopup(Object.assign({}, clientProperties, serverProperties), metaData, coordinate);
            }
        } catch (err) {
            // 复核失败不影响客户端已显示的 MVT 属性
        }
    }

    function handleClick(evt) {
        let hitLayer = null;
        const feature = map.forEachFeatureAtPixel(evt.pixel, (candidate, layer) => {
            hitLayer = layer;
            return candidate;
        }, {
            layerFilter: layer => isXlcVectorLayer(layer) && layer.getVisible()
        });

        if (!feature) {
            clearSelection();
            return false;
        }

        if (typeof window.closePopup === 'function') window.closePopup();
        clearSelection();
        const serial = state.selectionSerial;
        const metaData = hitLayer.get('xlcMeta');
        const properties = Object.assign({}, feature.getProperties());
        delete properties.geometry;

        const geometry = feature.getGeometry && feature.getGeometry();
        if (geometry && geometry.clone) {
            const source = ensureHighlight().getSource();
            source.clear();
            source.addFeature(new ol.Feature({ geometry: geometry.clone() }));
        }

        renderPopup(properties, metaData, evt.coordinate);
        verifyProperties(metaData, evt.coordinate, properties, serial);
        return true;
    }

    function removeAll() {
        const retained = [];
        (window.dynamicLayers || []).forEach((item) => {
            if (isXlcLayer(item.layer)) map.removeLayer(item.layer);
            else retained.push(item);
        });
        window.dynamicLayers = retained;
        clearSelection();
        if (state.highlight) {
            map.removeLayer(state.highlight);
            state.highlight = null;
        }
        refreshLayerControl();
    }

    async function addAuto(idsOrMetadata) {
        for (const item of idsOrMetadata) {
            await add(item);
        }
    }

    function fitToXlcLayers() {
        const extent = ol.extent.createEmpty();
        let hasExtent = false;
        (window.dynamicLayers || []).forEach((item) => {
            if (!isXlcLayer(item.layer)) return;
            const metaData = item.layer.get('xlcMeta');
            let layerExtent = metaData.extent_3857;
            if ((!layerExtent || layerExtent.length !== 4) && metaData.extent && metaData.extent.length === 4) {
                layerExtent = ol.proj.transformExtent(metaData.extent, 'EPSG:4326', 'EPSG:3857');
            }
            if (layerExtent && layerExtent.every(Number.isFinite)) {
                ol.extent.extend(extent, layerExtent);
                hasExtent = true;
            }
        });
        if (hasExtent) {
            map.getView().fit(extent, {
                padding: [50, 50, 50, 50],
                maxZoom: 12,
                duration: 0
            });
        }
    }

    async function initFromUrl() {
        const params = new URLSearchParams(window.location.search);
        const idsParam = params.get('xlc_layers');
        if (idsParam) {
            const ids = idsParam.split(',').map(id => id.trim()).filter(Boolean);
            await addAuto(ids);
            fitToXlcLayers();
            return;
        }
        if (params.get('xlc') === '1') {
            const layers = await listLayers();
            await addAuto(layers);
            fitToXlcLayers();
        }
    }

    // ---------- 页面内加载对话框（不刷新页面，保留当前地图状态） ----------

    function syncDialogBase() {
        const input = state.dialogBaseInput;
        dialogBase = input ? normalizeBase(input.value) : '';
    }

    function refreshCatalog() {
        delete state.catalogBySource[dialogBase];
        return listLayers(dialogBase);
    }

    function ensureDialogStyle() {
        if (document.getElementById('xlc-dialog-style')) return;
        const style = document.createElement('style');
        style.id = 'xlc-dialog-style';
        style.textContent = `
.xlc-mask{position:fixed;inset:0;background:rgba(6,20,32,.42);display:none;align-items:center;justify-content:center;z-index:100000;}
.xlc-panel{width:min(440px,92vw);max-height:82vh;display:flex;flex-direction:column;background:#fff;border-radius:10px;box-shadow:0 18px 48px rgba(0,0,0,.28);overflow:hidden;font-size:13px;color:#1c2b36;}
.xlc-head{display:flex;align-items:center;justify-content:space-between;padding:14px 16px 10px;}
.xlc-head strong{font-size:15px;}
.xlc-close{border:0;background:transparent;font-size:20px;line-height:1;color:#7a8b98;cursor:pointer;padding:0 2px;}
.xlc-sub{padding:0 16px 10px;color:#7a8b98;font-size:12px;word-break:break-all;}
.xlc-addr{padding:0 16px 10px;display:flex;gap:8px;}
.xlc-addr-input{flex:1;min-width:0;box-sizing:border-box;border:1px solid #cfdbe4;border-radius:5px;padding:6px 10px;font-size:12px;color:#1c4b6b;}
.xlc-addr-input:focus{outline:none;border-color:#1464ff;}
.xlc-list{flex:1;overflow:auto;border-top:1px solid #eef2f6;border-bottom:1px solid #eef2f6;}
.xlc-row{display:flex;gap:9px;align-items:flex-start;padding:10px 16px;border-bottom:1px solid #f3f6f9;cursor:pointer;}
.xlc-row:last-child{border-bottom:0;}
.xlc-row input{margin-top:2px;}
.xlc-row.is-loaded{opacity:.55;cursor:default;}
.xlc-name{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-weight:500;}
.xlc-tag{font-size:11px;padding:1px 6px;border-radius:9px;background:#e8f3ff;color:#1464ff;font-weight:400;}
.xlc-tag.vector{background:#eafaf1;color:#0a8a4a;}
.xlc-meta{color:#8a9aa6;font-size:11px;margin-top:2px;}
.xlc-note{color:#0a8a4a;font-size:11px;margin-top:2px;}
.xlc-msg{padding:14px 16px;color:#8a5a00;background:#fff8e6;font-size:12px;line-height:1.7;}
.xlc-msg code{display:block;margin-top:6px;font-size:11px;color:#6b4b00;word-break:break-all;background:#fff2cc;padding:6px 8px;border-radius:4px;}
.xlc-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 16px 14px;}
.xlc-locate{display:flex;align-items:center;gap:6px;color:#5a6b77;font-size:12px;}
.xlc-actions{display:flex;gap:8px;}
.xlc-btn{border:1px solid #cfdbe4;background:#fff;color:#1c4b6b;border-radius:5px;padding:6px 12px;font-size:12px;cursor:pointer;}
.xlc-btn.primary{background:#1464ff;border-color:#1464ff;color:#fff;}
.xlc-btn:disabled{opacity:.55;cursor:not-allowed;}
`;
        document.head.appendChild(style);
    }

    function ensureDialog() {
        if (state.dialogElement) return state.dialogElement;
        ensureDialogStyle();

        const mask = document.createElement('div');
        mask.className = 'xlc-mask';
        mask.setAttribute('role', 'dialog');
        mask.setAttribute('aria-modal', 'true');
        mask.setAttribute('aria-label', '加载本地瓦片');

        const panel = document.createElement('div');
        panel.className = 'xlc-panel';

        const head = document.createElement('div');
        head.className = 'xlc-head';
        const title = document.createElement('strong');
        title.textContent = '加载本地瓦片';
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'xlc-close';
        close.textContent = '×';
        close.setAttribute('aria-label', '关闭');
        head.append(title, close);

        const sub = document.createElement('div');
        sub.className = 'xlc-sub';
        sub.textContent = '正在连接本地瓦片服务…';

        const addrWrap = document.createElement('div');
        addrWrap.className = 'xlc-addr';
        const addrInput = document.createElement('input');
        addrInput.type = 'text';
        addrInput.className = 'xlc-addr-input';
        addrInput.placeholder = '服务地址（留空用 tiles.json 默认）';
        addrInput.autocomplete = 'off';
        addrWrap.appendChild(addrInput);

        const list = document.createElement('div');
        list.className = 'xlc-list';

        const message = document.createElement('div');
        message.className = 'xlc-msg';
        message.style.display = 'none';

        const foot = document.createElement('div');
        foot.className = 'xlc-foot';

        const locateLabel = document.createElement('label');
        locateLabel.className = 'xlc-locate';
        const locate = document.createElement('input');
        locate.type = 'checkbox';
        const locateText = document.createElement('span');
        locateText.textContent = '加载后定位到图层范围';
        locateLabel.append(locate, locateText);

        const actions = document.createElement('div');
        actions.className = 'xlc-actions';
        const refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'xlc-btn';
        refreshBtn.textContent = '刷新清单';
        const loadBtn = document.createElement('button');
        loadBtn.type = 'button';
        loadBtn.className = 'xlc-btn primary';
        loadBtn.textContent = '加载所选';
        actions.append(refreshBtn, loadBtn);
        foot.append(locateLabel, actions);

        panel.append(head, sub, addrWrap, list, message, foot);
        mask.appendChild(panel);
        document.body.appendChild(mask);
        state.dialogElement = mask;
        state.dialogList = list;
        state.dialogMessage = message;
        state.dialogSub = sub;
        state.dialogBaseInput = addrInput;
        state.dialogLoadBtn = loadBtn;

        const closeDialog = () => { mask.style.display = 'none'; };
        close.addEventListener('click', closeDialog);
        mask.addEventListener('click', (event) => {
            if (event.target === mask) closeDialog();
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && mask.style.display === 'flex') closeDialog();
        });

        refreshBtn.addEventListener('click', () => { refreshDialogList(); });

        loadBtn.addEventListener('click', async () => {
            const checked = Array.from(list.querySelectorAll('input[type="checkbox"]:checked:not(:disabled)'));
            const ids = checked.map(item => item.value);
            if (!ids.length) {
                message.style.display = 'block';
                message.textContent = '请先勾选要加载的图层。';
                return;
            }
            message.style.display = 'none';
            loadBtn.disabled = true;
            loadBtn.textContent = '加载中…';
            try {
                for (const id of ids) await add(id, { base: dialogBase });
                await refreshDialogList();
                if (locate.checked) fitByIds(ids);
            } finally {
                loadBtn.disabled = false;
                loadBtn.textContent = '加载所选';
            }
        });

        return mask;
    }

    function fitByIds(ids) {
        const extent = ol.extent.createEmpty();
        let hasExtent = false;
        (window.dynamicLayers || []).forEach((item) => {
            if (!ids.includes(item.layer.get('xlcId'))) return;
            const metaData = item.layer.get('xlcMeta') || {};
            let layerExtent = metaData.extent_3857;
            if ((!layerExtent || layerExtent.length !== 4) && metaData.extent && metaData.extent.length === 4) {
                layerExtent = ol.proj.transformExtent(metaData.extent, 'EPSG:4326', 'EPSG:3857');
            }
            if (layerExtent && layerExtent.every(Number.isFinite)) {
                ol.extent.extend(extent, layerExtent);
                hasExtent = true;
            }
        });
        if (hasExtent) {
            map.getView().fit(extent, { padding: [60, 60, 60, 60], maxZoom: 13, duration: 350 });
        }
    }

    function renderDialogRows(layers) {
        const list = state.dialogList;
        list.innerHTML = '';
        layers.forEach((metaData) => {
            const loaded = !!findExistingLayer(metaData.id, dialogBase);
            const row = document.createElement('label');
            row.className = loaded ? 'xlc-row is-loaded' : 'xlc-row';

            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = metaData.id;
            checkbox.disabled = loaded;

            const textBox = document.createElement('div');
            const nameLine = document.createElement('div');
            nameLine.className = 'xlc-name';
            const name = document.createElement('span');
            name.textContent = metaData.name || metaData.id;
            const tag = document.createElement('span');
            tag.className = metaData.type === 'vector' ? 'xlc-tag vector' : 'xlc-tag';
            tag.textContent = metaData.type === 'vector' ? '矢量' : '影像';
            nameLine.append(name, tag);

            const metaLine = document.createElement('div');
            metaLine.className = 'xlc-meta';
            const zoom = `${metaData.minzoom ?? '—'}–${metaData.maxzoom ?? '—'} 级`;
            const detail = metaData.type === 'vector' && metaData.features
                ? `${zoom} · ${metaData.features} 个要素`
                : zoom;
            metaLine.textContent = detail;

            textBox.append(nameLine, metaLine);
            if (loaded) {
                const note = document.createElement('div');
                note.className = 'xlc-note';
                note.textContent = '已加载';
                textBox.appendChild(note);
            }

            row.append(checkbox, textBox);
            list.appendChild(row);
        });
    }

    async function refreshDialogList() {
        syncDialogBase();
        const list = state.dialogList;
        const message = state.dialogMessage;
        const sub = state.dialogSub;
        if (!list) return;
        message.style.display = 'none';
        list.textContent = '正在读取图层清单…';
        if (sub) sub.textContent = '正在连接本地瓦片服务…';
        const layers = await refreshCatalog();
        if (!layers.length) {
            list.innerHTML = '';
            message.style.display = 'block';
            message.textContent = '未启动本地瓦片服务，请启动后点“刷新清单”。';
            if (sub) sub.textContent = '未连接本地瓦片服务';
            return;
        }
        if (sub) sub.textContent = `共 ${layers.length} 个图层可用`;
        renderDialogRows(layers);
    }

    async function openDialog(baseOverride) {
        const mask = ensureDialog();
        const input = state.dialogBaseInput;
        await ensureBase();
        const initial = normalizeBase(baseOverride);
        dialogBase = initial;
        if (input) {
            input.value = initial || '';
            input.placeholder = state.baseUrl
                ? `服务地址（留空用 ${state.baseUrl}）`
                : '服务地址（请填写）';
        }
        mask.style.display = 'flex';
        await refreshDialogList();
    }

    const dialogEntry = document.getElementById('loadXlcBtn');
    if (dialogEntry) {
        dialogEntry.addEventListener('click', () => {
            // 优先走 localtileserver.js 的服务目录面板；未加载该模块时回退旧对话框
            if (window.LOCALTILESERVER && typeof window.LOCALTILESERVER.open === 'function') {
                window.LOCALTILESERVER.open();
            } else {
                openDialog();
            }
        });
    }

    window.XLC = {
        base,
        setBase,
        listLayers,
        meta,
        makeRasterLayer,
        makeMvtLayer,
        makeItem,
        add,
        removeAll,
        addAuto,
        handleClick,
        openDialog,
        isXlcLayer
    };

    if (window.map && window.ol) {
        map.on('pointermove', (evt) => {
            if (evt.dragging) return;
            const hit = map.forEachFeatureAtPixel(evt.pixel, feature => feature, {
                layerFilter: layer => isXlcVectorLayer(layer) && layer.getVisible()
            });
            if (hit) map.getTargetElement().style.cursor = 'pointer';
        });

        Promise.resolve(window.mapConfigReady).then(initFromUrl).catch(warnService);
    }
})();
