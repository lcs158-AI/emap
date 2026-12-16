/*
 * 跬步 · 深中通道桥海三维（Three.js）
 * 独立页面：桥梁 CZML + 实测海底地形 seabed_real.json + 岸线。
 * 坐标约定：以地形范围中心为原点，x 东、z 南、y 高程（米）。
 * 注意：桥梁为示意测试数据；地形垂直基准未严格换算，非工程用途。
 */
import * as THREE from '../lib/three.module.js';
import { OrbitControls } from '../lib/OrbitControls.js';

const DATA_BASE = '../global/data/';
const CZML_URL = DATA_BASE + 'shenzhong.czml';
// 线上只部署 .gz（原始大文件被 .gitignore 排除）；本地开发可回退原始文件
const SEABED_GZ = DATA_BASE + 'seabed_real.json.gz';
const SEABED_RAW = DATA_BASE + 'seabed_real.json';
const COAST_GZ = encodeURI(DATA_BASE + '内伶仃洋岸线.geojson.gz');
const COAST_RAW = encodeURI(DATA_BASE + '内伶仃洋岸线.geojson');

const dom = {
    viewport: document.getElementById('viewport'),
    labelLayer: document.getElementById('labelLayer'),
    loading: document.getElementById('loading'),
    loadingText: document.getElementById('loadingText'),
    toast: document.getElementById('toast'),
    summary: document.getElementById('summary'),
    infoBody: document.getElementById('infoBody'),
    controlPanel: document.getElementById('controlPanel')
};

let renderer;
try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
} catch (err) {
    fatal('当前浏览器无法创建 WebGL 环境');
}
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
dom.viewport.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x8ecfe8);
scene.fog = new THREE.Fog(0x8ecfe8, 18000, 65000);
const camera = new THREE.PerspectiveCamera(45, 1, 1, 200000);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.rotateSpeed = 0.65;
controls.panSpeed = 0.9;
controls.zoomSpeed = 1.0;
controls.screenSpacePanning = false;
controls.maxPolarAngle = Math.PI * 0.96;

scene.add(new THREE.HemisphereLight(0xd6f0ff, 0x10222e, 1.0));
const sun = new THREE.DirectionalLight(0xfff2d8, 2.0);
sun.position.set(-0.6, 1.4, 0.5).normalize().multiplyScalar(20000);
scene.add(sun);
const fill = new THREE.DirectionalLight(0x9fc8ff, 0.45);
fill.position.set(1, 0.6, -0.8).normalize().multiplyScalar(15000);
scene.add(fill);

const root = new THREE.Group();
scene.add(root);
const terrainGroup = new THREE.Group();
const bridgeGroup = new THREE.Group();
const coastGroup = new THREE.Group();
const waterGroup = new THREE.Group();
root.add(terrainGroup, bridgeGroup, coastGroup, waterGroup);

const bridgePickMeshes = [];
const labels = [];
let waterMesh = null;
let waterBase = null;
let terrainMesh = null;
let terrainBase = null;
let exag = 1;
const datasets = { seabed: null, czml: null, coast: null };
let bounds = null;
let bridgeCenter = new THREE.Vector3();

// 局部米制投影原点：实测地形范围中心
let LON0 = 113.7225;
let LAT0 = 22.575;
let M_LON = 111320 * Math.cos(LAT0 * Math.PI / 180);
const M_LAT = 111132;

function toScene(lon, lat, h) {
    return new THREE.Vector3((lon - LON0) * M_LON, h || 0, (LAT0 - lat) * M_LAT);
}

function propNumber(v) {
    if (v == null) return undefined;
    if (typeof v === 'number') return v;
    if (typeof v === 'object' && typeof v.number === 'number') return v.number;
    return undefined;
}

function czmlColor(material, fallback) {
    const rgba = material && material.solidColor && material.solidColor.color && material.solidColor.color.rgba;
    if (!rgba) return new THREE.Color(fallback || 0xc8ccd2);
    return new THREE.Color(rgba[0] / 255, rgba[1] / 255, rgba[2] / 255);
}

async function fetchJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
    return res.json();
}

async function fetchGzipJson(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
    const stream = res.body.pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(stream).text());
}

// 优先 .gz（体积小、已纳入版本库可部署）；失败或不支持时回退原始 JSON
async function fetchData(gzUrl, rawUrl) {
    if ('DecompressionStream' in window) {
        try {
            return await fetchGzipJson(gzUrl);
        } catch (err) {
            console.warn('gz 加载失败，回退原始文件：' + rawUrl, err);
        }
    }
    return fetchJson(rawUrl);
}

async function init() {
    try {
        dom.loadingText.textContent = '读取海底地形…';
        datasets.seabed = await fetchData(SEABED_GZ, SEABED_RAW);
        dom.loadingText.textContent = '读取深中通道模型…';
        datasets.czml = await fetchJson(CZML_URL);
        dom.loadingText.textContent = '读取岸线…';
        try {
            datasets.coast = await fetchData(COAST_GZ, COAST_RAW);
        } catch (err) {
            console.warn('岸线加载失败，已跳过', err);
        }
        rebuildAll();
        dom.loading.hidden = true;
        toast('加载完成，可点“导入数据”替换为本地文件');
    } catch (err) {
        console.error(err);
        fatal('数据加载失败：' + err.message + '（可点“导入数据”直接使用本地文件）');
    }
}

function clearGroup(group) {
    for (let i = group.children.length - 1; i >= 0; i--) {
        const obj = group.children[i];
        group.remove(obj);
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
            (Array.isArray(obj.material) ? obj.material : [obj.material]).forEach(m => m.dispose());
        }
    }
}

// 用当前 datasets 全量重建（初始加载与本地导入共用）
function rebuildAll() {
    if (datasets.seabed && datasets.seabed.meta && datasets.seabed.meta.bbox) {
        const b = datasets.seabed.meta.bbox;
        LON0 = (b[0] + b[1]) / 2;
        LAT0 = (b[2] + b[3]) / 2;
        M_LON = 111320 * Math.cos(LAT0 * Math.PI / 180);
    }
    clearGroup(terrainGroup); clearGroup(bridgeGroup);
    clearGroup(coastGroup); clearGroup(waterGroup);
    labels.forEach(l => l.el.remove());
    labels.length = 0;
    bridgePickMeshes.length = 0;
    waterMesh = null; waterBase = null;
    terrainMesh = null; terrainBase = null;

    let stats = { polygon: 0, polyline: 0, cylinder: 0, total: 0 };
    if (datasets.seabed) {
        buildTerrain(datasets.seabed);
        buildWater(datasets.seabed.meta && datasets.seabed.meta.bbox);
        computeBounds(datasets.seabed);
    }
    if (datasets.czml) stats = buildBridge(datasets.czml);
    if (datasets.coast) buildCoast(datasets.coast);
    applyVerticalExaggeration();
    fillSummary(datasets.seabed, stats);
    setView('overview');
}

function buildTerrain(seabed) {
    const positions = seabed.positions;
    const count = positions.length;
    const arr = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    let minH = Infinity, maxH = -Infinity;
    for (let i = 0; i < count; i++) {
        const h = positions[i][2];
        if (h < minH) minH = h;
        if (h > maxH) maxH = h;
    }
    const deep = new THREE.Color(0x0b3d66);
    const mid = new THREE.Color(0x2f8fa8);
    const shallow = new THREE.Color(0xc9bd8f);
    const c = new THREE.Color();
    for (let i = 0; i < count; i++) {
        const p = positions[i];
        const v = toScene(p[0], p[1], p[2]);
        arr[i * 3] = v.x; arr[i * 3 + 1] = v.y; arr[i * 3 + 2] = v.z;
        const t = (p[2] - minH) / Math.max(0.001, maxH - minH);
        if (t < 0.65) c.copy(deep).lerp(mid, t / 0.65);
        else c.copy(mid).lerp(shallow, (t - 0.65) / 0.35);
        colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b;
    }
    const idx = new Uint32Array(seabed.indices.length * 3);
    for (let i = 0; i < seabed.indices.length; i++) {
        idx[i * 3] = seabed.indices[i][0];
        idx[i * 3 + 1] = seabed.indices[i][1];
        idx[i * 3 + 2] = seabed.indices[i][2];
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 0.96, metalness: 0.0, side: THREE.DoubleSide
    }));
    terrainGroup.add(mesh);
    terrainMesh = mesh;
    terrainBase = arr.slice();
}

// 仅水下地形夸张：y<0 的顶点按 exag 拉伸，水上地形、桥梁、海面保持真实高程
function applyVerticalExaggeration() {
    if (!terrainMesh || !terrainBase) return;
    const attr = terrainMesh.geometry.attributes.position;
    const arr = attr.array;
    for (let i = 1; i < arr.length; i += 3) {
        const y = terrainBase[i];
        arr[i] = y < 0 ? y * exag : y;
    }
    attr.needsUpdate = true;
    terrainMesh.geometry.computeVertexNormals();
}

function buildBridge(czml) {
    const stats = { polygon: 0, polyline: 0, cylinder: 0, label: 0, total: 0 };
    for (const e of czml) {
        if (!e || e.id === 'document') continue;
        if (e.polygon) { addPolygon(e); stats.polygon++; }
        else if (e.polyline) { addPolyline(e); stats.polyline++; }
        else if (e.cylinder) { addCylinder(e); stats.cylinder++; }
        else if (e.label && e.position) { addLabel(e); stats.label++; }
    }
    stats.total = stats.polygon + stats.polyline + stats.cylinder;
    return stats;
}

function ringPositions(entity) {
    const p = entity.polygon.positions;
    const flat = p && p.cartographicDegrees;
    if (!flat || flat.length < 9) return null;
    return flat;
}

function addPolygon(e) {
    const flat = ringPositions(e);
    if (!flat) return;
    const pts = [];
    for (let i = 0; i < flat.length; i += 3) {
        const v = toScene(flat[i], flat[i + 1], flat[i + 2]);
        pts.push(v);
    }
    // 去掉重复闭合点
    if (pts.length > 1 && pts[0].distanceTo(pts[pts.length - 1]) < 0.001) pts.pop();
    if (pts.length < 3) return;
    const base = propNumber(e.polygon.height);
    const extruded = propNumber(e.polygon.extrudedHeight);
    // 桥面等：height/extrudedHeight 均为空，高程在每个顶点上（纵坡），必须按顶点建面，
    // 否则每段被压成各自最低点的平板，段间出现台阶/断层。
    const perVertex = base == null && extruded == null;
    const flatTop = extruded != null ? extruded : base;
    const hasBottom = base != null && extruded != null;
    const topAt = i => (perVertex ? pts[i].y : flatTop);

    const contour = pts.map(p => new THREE.Vector2(p.x, p.z));
    let faces;
    try {
        faces = THREE.ShapeUtils.triangulateShape(contour, []);
    } catch (err) {
        return;
    }
    const vertices = [];
    const push = (p, y) => { vertices.push(p.x, y, p.z); };
    for (const f of faces) {
        push(pts[f[0]], topAt(f[0])); push(pts[f[2]], topAt(f[2])); push(pts[f[1]], topAt(f[1])); // 顶面
        if (hasBottom) {
            push(pts[f[0]], base); push(pts[f[1]], base); push(pts[f[2]], base); // 底面
        }
    }
    if (hasBottom) {
        for (let i = 0; i < pts.length; i++) {
            const a = pts[i], b = pts[(i + 1) % pts.length];
            push(a, base); push(b, base); push(b, flatTop);
            push(a, base); push(b, flatTop); push(a, flatTop);
        }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        color: czmlColor(e.polygon.material), roughness: 0.85, metalness: 0.05, side: THREE.DoubleSide
    }));
    mesh.userData.name = e.name || e.id;
    bridgeGroup.add(mesh);
    bridgePickMeshes.push(mesh);

    const linePts = pts.map((p, i) => new THREE.Vector3(p.x, topAt(i) + 0.15, p.z));
    linePts.push(linePts[0].clone());
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(linePts),
        new THREE.LineBasicMaterial({ color: 0x1c2b38, transparent: true, opacity: 0.55 }));
    bridgeGroup.add(line);
}

function addPolyline(e) {
    const flat = e.polyline.positions && e.polyline.positions.cartographicDegrees;
    if (!flat || flat.length < 6) return;
    const pts = [];
    for (let i = 0; i < flat.length; i += 3) pts.push(toScene(flat[i], flat[i + 1], flat[i + 2] + 0.2));
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color: czmlColor(e.polyline.material, 0xdadada) }));
    line.userData.name = e.name || e.id;
    bridgeGroup.add(line);
}

function addCylinder(e) {
    const pos = e.position && e.position.cartographicDegrees;
    if (!pos) return;
    const c = e.cylinder;
    const geo = new THREE.CylinderGeometry(c.topRadius || 1, c.bottomRadius || 1, c.length || 1, c.slices || 16);
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        color: czmlColor(c.material), roughness: 0.8, metalness: 0.08
    }));
    mesh.position.copy(toScene(pos[0], pos[1], pos[2]));

    // Cesium：orientation 为 local->ECEF；先还原到 ENU，再转换到本场景（x东/y高/z南）
    const qArr = e.orientation && e.orientation.unitQuaternion;
    if (qArr) {
        const qEntity = new THREE.Quaternion(qArr[0], qArr[1], qArr[2], qArr[3]);
        const lon = pos[0] * Math.PI / 180, lat = pos[1] * Math.PI / 180;
        const east = new THREE.Vector3(-Math.sin(lon), Math.cos(lon), 0);
        const north = new THREE.Vector3(-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat));
        const up = new THREE.Vector3(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat));
        const m = new THREE.Matrix4().makeBasis(east, north, up);
        const qEnuInv = new THREE.Quaternion().setFromRotationMatrix(m).invert();
        const qFix = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
        const qFixInv = qFix.clone().invert();
        mesh.quaternion.copy(qFix.clone().multiply(qEnuInv).multiply(qEntity).multiply(qFixInv));
    }
    mesh.userData.name = e.name || e.id;
    bridgeGroup.add(mesh);
    bridgePickMeshes.push(mesh);
}

function addLabel(e) {
    const pos = e.position.cartographicDegrees;
    const el = document.createElement('div');
    el.className = 'czml-label';
    el.textContent = (e.label && e.label.text) || e.name || '';
    dom.labelLayer.appendChild(el);
    labels.push({ el, base: toScene(pos[0], pos[1], pos[2]) });
}

function walkLines(coords, cb) {
    if (!Array.isArray(coords)) return;
    if (coords.length >= 2 && typeof coords[0][0] === 'number') { cb(coords); return; }
    coords.forEach(c => walkLines(c, cb));
}

function buildCoast(coast) {
    const pts = [];
    coast.features.forEach(f => {
        if (!f.geometry) return;
        walkLines(f.geometry.coordinates, line => {
            for (let i = 0; i < line.length - 1; i++) {
                pts.push(toScene(line[i][0], line[i][1], 0.6));
                pts.push(toScene(line[i + 1][0], line[i + 1][1], 0.6));
            }
        });
    });
    const line = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color: 0xe6c86e, transparent: true, opacity: 0.75 }));
    coastGroup.add(line);
}

function buildWater(bbox) {
    if (!bbox) return;
    const c1 = toScene(bbox[0], bbox[2], 0);
    const c2 = toScene(bbox[1], bbox[3], 0);
    const w = Math.abs(c2.x - c1.x) * 1.04;
    const d = Math.abs(c2.z - c1.z) * 1.04;
    // 分段平面用于顶点波浪；局部 z 即世界 y（plane 旋转 -90°X）
    const geo = new THREE.PlaneGeometry(w, d, 120, 60);
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        color: 0x2f8fb8, transparent: true, opacity: 0.32, roughness: 0.25, metalness: 0.1,
        side: THREE.DoubleSide, depthWrite: false
    }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set((c1.x + c2.x) / 2, 0, (c1.z + c2.z) / 2);
    waterGroup.add(mesh);
    waterMesh = mesh;
    waterBase = geo.attributes.position.array.slice();
}

// 波浪：多组正弦叠加，缓慢起伏；透明度同步呼吸变化
function animateWater(t) {
    if (!waterMesh || !waterGroup.visible) return;
    const attr = waterMesh.geometry.attributes.position;
    const arr = attr.array;
    for (let i = 0; i < arr.length; i += 3) {
        const x = waterBase[i], y = waterBase[i + 1];
        arr[i + 2] =
            1.15 * Math.sin(x * 0.0021 + t * 1.1) +
            0.75 * Math.sin(y * 0.0034 + t * 0.9) +
            0.45 * Math.sin((x + y) * 0.0016 - t * 1.5);
    }
    attr.needsUpdate = true;
    waterMesh.geometry.computeVertexNormals();
    waterMesh.material.opacity = 0.30 + 0.06 * Math.sin(t * 0.6);
}

function computeBounds(seabed) {
    const b = seabed.meta.bbox;
    const c1 = toScene(b[0], b[2], 0);
    const c2 = toScene(b[1], b[3], 0);
    const center = new THREE.Vector3((c1.x + c2.x) / 2, 0, (c1.z + c2.z) / 2);
    const radius = Math.max(Math.abs(c2.x - c1.x), Math.abs(c2.z - c1.z)) * 0.62;
    bounds = { center, radius };
    bridgeCenter.copy(center);
}

function fillSummary(seabed, stats) {
    const rows = [
        ['桥梁实体', stats.total + '（拉伸体 ' + stats.polygon + ' / 圆柱 ' + stats.cylinder + ' / 线 ' + stats.polyline + '）'],
        ['地形顶点', seabed ? seabed.positions.length.toLocaleString() : '未加载'],
        ['地形三角面', seabed ? seabed.indices.length.toLocaleString() : '—'],
        ['地形网格', seabed && seabed.meta ? (seabed.meta.spacingM || 50) + ' m' : '—'],
        ['数据性质', '示意测试数据，非真实工程']
    ];
    dom.summary.innerHTML = rows.map(r => '<dt>' + r[0] + '</dt><dd>' + r[1] + '</dd>').join('');
}

function setView(mode) {
    if (!bounds) return;
    const c = bounds.center, r = bounds.radius;
    if (mode === 'top') {
        camera.position.set(c.x, r * 2.1, c.z + 1);
        controls.target.set(c.x, 0, c.z);
    } else if (mode === 'deck') {
        camera.position.set(c.x + r * 0.28, 900, c.z + r * 0.32);
        controls.target.set(c.x, 60, c.z);
    } else if (mode === 'low') {
        camera.position.set(c.x + r * 0.75, 1500, c.z + r * 0.85);
        controls.target.set(c.x, 0, c.z);
    } else {
        camera.position.set(c.x + r * 0.55, r * 0.85, c.z + r * 1.05);
        controls.target.set(c.x, 0, c.z);
    }
    controls.update();
}

function toast(text) {
    dom.toast.textContent = text;
    dom.toast.classList.add('show');
    setTimeout(() => dom.toast.classList.remove('show'), 2600);
}

function fatal(text) {
    if (dom.loadingText) dom.loadingText.textContent = text;
    if (dom.loading) dom.loading.hidden = false;
    throw new Error(text);
}

// 交互绑定
document.getElementById('btnReset').addEventListener('click', () => setView('overview'));
document.getElementById('btnImport').addEventListener('click', () => document.getElementById('fileInput').click());
document.getElementById('fileInput').addEventListener('change', async ev => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (!files.length) return;
    dom.loading.hidden = false;
    dom.loadingText.textContent = '读取本地文件…';
    const imported = [], skipped = [];
    for (const f of files) {
        try {
            const obj = await readLocalFile(f);
            const type = detectType(f.name, obj);
            if (!type) { skipped.push(f.name); continue; }
            datasets[type] = obj;
            imported.push({ seabed: '地形', czml: '桥梁', coast: '岸线' }[type]);
        } catch (err) {
            console.warn('文件解析失败：' + f.name, err);
            skipped.push(f.name);
        }
    }
    try {
        rebuildAll();
        toast('已导入：' + (imported.join('、') || '无') + (skipped.length ? '；跳过 ' + skipped.join('、') : ''));
    } catch (err) {
        console.error(err);
        toast('导入后渲染失败：' + err.message);
    }
    dom.loading.hidden = true;
});

async function readLocalFile(file) {
    if (/\.gz$/i.test(file.name)) {
        const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
        return JSON.parse(await new Response(stream).text());
    }
    return JSON.parse(await file.text());
}

function detectType(name, obj) {
    if (/\.czml(\.gz)?$/i.test(name) || Array.isArray(obj)) return 'czml';
    if (obj && Array.isArray(obj.positions) && Array.isArray(obj.indices)) return 'seabed';
    if (obj && obj.type === 'FeatureCollection') return 'coast';
    return null;
}
document.getElementById('btnPanel').addEventListener('click', () => dom.controlPanel.classList.toggle('collapsed'));
document.querySelectorAll('[data-view]').forEach(btn => btn.addEventListener('click', () => setView(btn.dataset.view)));
document.querySelectorAll('[data-exag]').forEach(btn => btn.addEventListener('click', () => {
    document.querySelectorAll('[data-exag]').forEach(b => b.classList.toggle('active', b === btn));
    exag = parseFloat(btn.dataset.exag);
    applyVerticalExaggeration();
}));
const layerMap = [
    ['layerTerrain', terrainGroup], ['layerBridge', bridgeGroup],
    ['layerCoast', coastGroup], ['layerWater', waterGroup]
];
layerMap.forEach(([id, group]) => {
    document.getElementById(id).addEventListener('change', ev => { group.visible = ev.target.checked; });
});
document.getElementById('layerLabels').addEventListener('change', ev => {
    labels.forEach(l => { l.el.style.display = ev.target.checked ? '' : 'none'; });
});

// 点击拾取构件名称
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let downPos = null;
renderer.domElement.addEventListener('pointerdown', ev => { downPos = [ev.clientX, ev.clientY]; });
renderer.domElement.addEventListener('pointerup', ev => {
    if (!downPos) return;
    const moved = Math.hypot(ev.clientX - downPos[0], ev.clientY - downPos[1]);
    downPos = null;
    if (moved > 5) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(bridgePickMeshes, false);
    if (hits.length) {
        dom.infoBody.classList.remove('is-empty');
        dom.infoBody.textContent = hits[0].object.userData.name || '未命名构件';
    }
});

function resize() {
    const w = dom.viewport.clientWidth, h = dom.viewport.clientHeight;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

const tmp = new THREE.Vector3();
function updateLabels() {
    const show = document.getElementById('layerLabels').checked;
    const w = dom.viewport.clientWidth, h = dom.viewport.clientHeight;
    for (const l of labels) {
        if (!show) { l.el.style.display = 'none'; continue; }
        tmp.copy(l.base);
        if (tmp.y < 0) tmp.y *= exag; // 仅水下随地形夸张，水上标注保持真实高程
        tmp.project(camera);
        if (tmp.z > 1) { l.el.style.display = 'none'; continue; }
        l.el.style.display = '';
        l.el.style.left = ((tmp.x * 0.5 + 0.5) * w) + 'px';
        l.el.style.top = ((-tmp.y * 0.5 + 0.5) * h) + 'px';
    }
}

function animate() {
    requestAnimationFrame(animate);
    controls.update();
    animateWater(performance.now() * 0.001);
    updateLabels();
    renderer.render(scene, camera);
}

init();
animate();
