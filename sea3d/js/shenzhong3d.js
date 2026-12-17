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
// 开挖剖切：沿沉管廊道下挖到 -40m 的同一套网格（顶高/拓扑与真实海床一致）
const TRENCH_GZ = DATA_BASE + 'seabed_trench.json.gz';
const TRENCH_RAW = DATA_BASE + 'seabed_trench.json';
const COAST_GZ = encodeURI(DATA_BASE + '内伶仃洋岸线.geojson.gz');
const COAST_RAW = encodeURI(DATA_BASE + '内伶仃洋岸线.geojson');
// 陆域 / 海域面数据（带 顶高/底高，按棱体拉伸）
const LAND_GZ = encodeURI(DATA_BASE + '珠江口陆域.geojson.gz');
const LAND_RAW = encodeURI(DATA_BASE + '珠江口陆域.geojson');
const SEA_GZ = encodeURI(DATA_BASE + '伶仃洋海域.geojson.gz');
const SEA_RAW = encodeURI(DATA_BASE + '伶仃洋海域.geojson');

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
const landGroup = new THREE.Group();
const bridgeGroup = new THREE.Group();
const coastGroup = new THREE.Group();
const waterGroup = new THREE.Group();
root.add(terrainGroup, landGroup, bridgeGroup, coastGroup, waterGroup);

const bridgePickMeshes = [];
const labels = [];
let waterMesh = null;
let terrainMesh = null;
let terrainBase = null;
let terrainHeights = null;
let terrainMinH = 0;
let terrainMaxH = 0;
let coastIndex = null;
let exag = 1;
// 随高程夸张一起变形的网格（陆域棱体 / 底土 / 水体侧壁等），base 为原始顶点
const exagMeshes = [];
// 底土（海床顶面以下的土体）材质：与海床顶面分离，便于独立控色
let subsoilMaterial = null;
let landMaterial = null;
let hIndex = null;

// 岸线裁切与水域侧判定参数（米）
const COAST_CELL = 250;
const WATER_VOTE_RADIUS = 150;

// 图层样式：颜色 / 透明度。dirty 为 false 时不覆盖数据自带配色（设施层 CZML 原色）
const layerStyles = {
    land: { group: landGroup, color: '#7d8b6a', opacity: 1, dirty: { color: true, opacity: true } },
    terrain: { group: terrainGroup, color: '#9b7a52', opacity: 1, dirty: { color: true, opacity: true } },
    bridge: { group: bridgeGroup, color: '#c8ccd2', opacity: 1, dirty: { color: false, opacity: false } },
    coast: { group: coastGroup, color: '#e6c86e', opacity: 0.75, dirty: { color: true, opacity: true } },
    water: { group: waterGroup, color: '#2f8fb8', opacity: 0.28, dirty: { color: true, opacity: true } }
};
const swatchIds = {
    land: 'swatchLand', terrain: 'swatchTerrain', bridge: 'swatchBridge',
    coast: 'swatchCoast', water: 'swatchWater'
};
const datasets = { seabed: null, czml: null, coast: null, land: null, sea: null, trench: null };
// 海床高程两套（真实 / 开挖剖切），拓扑一致，切换只改 y
let terrainHReal = null;
let terrainHTrench = null;
let terrainUseTrench = true;    // 默认展示开挖剖切，沉管才可见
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
        dom.loadingText.textContent = '读取陆域 / 海域…';
        try {
            datasets.land = await fetchData(LAND_GZ, LAND_RAW);
        } catch (err) {
            console.warn('陆域加载失败，已跳过', err);
        }
        try {
            datasets.sea = await fetchData(SEA_GZ, SEA_RAW);
        } catch (err) {
            console.warn('海域加载失败，已跳过', err);
        }
        try {
            datasets.trench = await fetchData(TRENCH_GZ, TRENCH_RAW);
        } catch (err) {
            console.warn('开挖剖切数据未加载（可后续点“导入数据”补充）', err);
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
    clearGroup(coastGroup); clearGroup(waterGroup); clearGroup(landGroup);
    labels.forEach(l => l.el.remove());
    labels.length = 0;
    bridgePickMeshes.length = 0;
    exagMeshes.length = 0;
    waterMesh = null;
    terrainMesh = null; terrainBase = null;
    terrainHeights = null;
    terrainHReal = null;
    terrainHTrench = null;
    subsoilMaterial = null;
    landMaterial = null;
    hIndex = null;
    coastIndex = buildCoastSegIndex(datasets.coast);

    let stats = { polygon: 0, polyline: 0, cylinder: 0, total: 0 };
    if (datasets.seabed) {
        buildTerrain(datasets.seabed);
        buildHeightIndex();
        computeBounds(datasets.seabed);
    }
    // 空间组织：陆域棱体（不透明）→ 海域棱体（水体半透明 / 底土不透明 / 海床嵌在中间）
    // 各数据集相互独立，单个失败不应中断其余图层
    let landCount = 0, seaInfo = null;
    try { landCount = buildLand(datasets.land); } catch (err) { console.warn('陆域构建失败', err); }
    try { seaInfo = buildSea(datasets.sea); } catch (err) { console.warn('海域构建失败', err); }
    if (!seaInfo) {
        try { buildWater(datasets.seabed && datasets.seabed.meta && datasets.seabed.meta.bbox); } catch (err) { console.warn('海面构建失败', err); }
    }
    if (datasets.czml) {
        try { stats = buildBridge(datasets.czml); } catch (err) { console.warn('桥梁构建失败', err); }
    }
    if (datasets.coast) {
        try { buildCoast(); } catch (err) { console.warn('岸线构建失败', err); }
    }
    applyVerticalExaggeration();
    applyDirtyLayerStyles();
    // 剖切开关与数据状态保持一致：无剖切数据（或顶点数不匹配）时显示为未勾选
    const trenchBox = document.getElementById('layerTrench');
    if (trenchBox) trenchBox.checked = !!(terrainHTrench && terrainUseTrench);
    fillSummary(datasets.seabed, stats, landCount, seaInfo);
    setView('overview');
}

function buildTerrain(seabed) {
    const src = seabed.positions;
    const posArr = [];
    const hArr = [];
    let minH = Infinity, maxH = -Infinity;
    for (let i = 0; i < src.length; i++) {
        const p = src[i];
        const v = toScene(p[0], p[1], p[2]);
        posArr.push(v.x, v.y, v.z);
        hArr.push(p[2]);
        if (p[2] < minH) minH = p[2];
        if (p[2] > maxH) maxH = p[2];
    }
    // 水域侧投票只用原始顶点（裁切新增点不参与）
    const vertexHash = coastIndex ? buildVertexHash(posArr) : null;
    const outIdx = [];
    for (const t of seabed.indices) {
        const tri = [];
        for (let k = 0; k < 3; k++) {
            const i = t[k];
            tri.push({
                x: posArr[i * 3], y: posArr[i * 3 + 1], z: posArr[i * 3 + 2], h: hArr[i]
            });
        }
        const seg = coastIndex ? findCrossingSeg(tri) : null;
        if (!seg) {
            outIdx.push(t[0], t[1], t[2]);
            continue;
        }
        // 岸线为地形硬约束：跨岸三角形沿岸线裁断，只保留水域侧
        const cx = (tri[0].x + tri[1].x + tri[2].x) / 3;
        const cz = (tri[0].z + tri[1].z + tri[2].z) / 3;
        let keep = voteWaterSide(seg, cx, cz, vertexHash);
        if (!keep) {
            // 两侧票数持平：退化为保留最深顶点所在侧（海床来自实测水深，深水即水域）
            let deepest = tri[0];
            for (let k = 1; k < 3; k++) {
                if (tri[k].h < deepest.h) deepest = tri[k];
            }
            keep = crossSign(seg.ax, seg.az, seg.bx, seg.bz, deepest.x, deepest.z);
        }
        if (!keep) continue;
        const poly = clipTriangleBySeg(tri, seg, keep);
        if (poly.length < 3 || polyArea2(poly) < 30) continue;
        for (let i = 1; i < poly.length - 1; i++) {
            const fans = [poly[0], poly[i], poly[i + 1]];
            if (polyArea2(fans) < 10) continue;
            // 复核：弯折岸段处裁切边可能仍与相邻岸线段相交，跨线子三角形直接丢弃
            if (findCrossingSeg(fans)) continue;
            for (const p of fans) {
                outIdx.push(posArr.length / 3);
                posArr.push(p.x, p.y, p.z);
                hArr.push(p.h);
            }
        }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(posArr, 3));
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array(outIdx), 1));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 0.96, metalness: 0.0, side: THREE.DoubleSide,
        transparent: layerStyles.terrain.opacity < 1, opacity: layerStyles.terrain.opacity
    }));
    terrainGroup.add(mesh);
    terrainMesh = mesh;
    registerExag(mesh);
    terrainBase = new Float32Array(posArr);
    terrainHeights = new Float32Array(hArr);
    terrainMinH = minH;
    terrainMaxH = maxH;
    // 备一份真实海床高程；剖切网格与真实海床拓扑一致，仅高程不同
    terrainHReal = new Float32Array(hArr);
    terrainHTrench = null;
    const tp = datasets.trench && datasets.trench.positions;
    if (Array.isArray(tp) && tp.length === seabed.positions.length) {
        const th = new Float32Array(hArr);
        for (let i = 0; i < tp.length; i++) th[i] = tp[i][2];
        terrainHTrench = th;
    }
    applyTerrainColor();
    if (terrainUseTrench && terrainHTrench) setTrench(true);
}

// 切换海床高程：真实海床 ↔ 开挖剖切（廊道下挖至 -40m，露出沉管）
function setTrench(on) {
    if (!terrainMesh || !terrainHReal) return false;
    if (on && !terrainHTrench) return false;
    terrainUseTrench = !!on;
    terrainHeights = terrainUseTrench ? terrainHTrench : terrainHReal;
    const attr = terrainMesh.geometry.attributes.position;
    const arr = attr.array;
    const rec = exagMeshes.find(r => r.mesh === terrainMesh);
    for (let i = 0; i < terrainHeights.length; i++) {
        arr[i * 3 + 1] = terrainHeights[i];
        if (rec) rec.base[i * 3 + 1] = terrainHeights[i];
    }
    attr.needsUpdate = true;
    terrainMinH = Infinity;
    terrainMaxH = -Infinity;
    for (let i = 0; i < terrainHeights.length; i++) {
        const h = terrainHeights[i];
        if (h < terrainMinH) terrainMinH = h;
        if (h > terrainMaxH) terrainMaxH = h;
    }
    applyTerrainColor();
    applyVerticalExaggeration();
    return true;
}

// 地形渐变：以图层所选颜色为基色，按深度重算 深→基色→浅 三段
function applyTerrainColor() {
    if (!terrainMesh || !terrainHeights) return;
    const base = new THREE.Color(layerStyles.terrain.color);
    const hsl = { h: 0, s: 0, l: 0 };
    base.getHSL(hsl);
    const deep = new THREE.Color().setHSL(hsl.h, Math.min(0.95, hsl.s * 1.15 + 0.08), Math.max(0.04, hsl.l * 0.5));
    const mid = base.clone();
    const shallow = new THREE.Color().setHSL(hsl.h, Math.max(0.05, hsl.s * 0.35), Math.min(0.95, hsl.l + 0.33));
    const colors = new Float32Array(terrainHeights.length * 3);
    const span = Math.max(0.001, terrainMaxH - terrainMinH);
    const c = new THREE.Color();
    for (let i = 0; i < terrainHeights.length; i++) {
        const t = (terrainHeights[i] - terrainMinH) / span;
        if (t < 0.65) c.copy(deep).lerp(mid, t / 0.65);
        else c.copy(mid).lerp(shallow, (t - 0.65) / 0.35);
        colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b;
    }
    const geo = terrainMesh.geometry;
    const attr = geo.getAttribute('color');
    if (attr && attr.array.length === colors.length) {
        attr.array.set(colors);
        attr.needsUpdate = true;
    } else {
        geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }
}

// ---------- 岸线索引 / 裁切工具 ----------

// 岸线折线 → 场景二维线段 + 空间哈希桶，供裁切与岸线绘制共用
function buildCoastSegIndex(coast) {
    if (!coast || !Array.isArray(coast.features)) return null;
    const segs = [];
    coast.features.forEach(f => {
        if (!f.geometry) return;
        walkLines(f.geometry.coordinates, line => {
            for (let i = 0; i < line.length - 1; i++) {
                const a = toScene(line[i][0], line[i][1], 0);
                const b = toScene(line[i + 1][0], line[i + 1][1], 0);
                if (Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.z - b.z) < 1e-6) continue;
                segs.push({ ax: a.x, az: a.z, bx: b.x, bz: b.z });
            }
        });
    });
    if (!segs.length) return null;
    const buckets = new Map();
    segs.forEach((s, i) => {
        const gx0 = Math.floor(Math.min(s.ax, s.bx) / COAST_CELL);
        const gx1 = Math.floor(Math.max(s.ax, s.bx) / COAST_CELL);
        const gz0 = Math.floor(Math.min(s.az, s.bz) / COAST_CELL);
        const gz1 = Math.floor(Math.max(s.az, s.bz) / COAST_CELL);
        for (let gx = gx0; gx <= gx1; gx++) {
            for (let gz = gz0; gz <= gz1; gz++) {
                const key = gx + '|' + gz;
                let list = buckets.get(key);
                if (!list) buckets.set(key, list = []);
                list.push(i);
            }
        }
    });
    return { segs, buckets };
}

function crossSign(ax, az, bx, bz, cx, cz) {
    const v = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
    return v > 1e-7 ? 1 : (v < -1e-7 ? -1 : 0);
}

function edgesCross(ax, az, bx, bz, cx, cz, dx, dz) {
    const o1 = crossSign(ax, az, bx, bz, cx, cz);
    const o2 = crossSign(ax, az, bx, bz, dx, dz);
    const o3 = crossSign(cx, cz, dx, dz, ax, az);
    const o4 = crossSign(cx, cz, dx, dz, bx, bz);
    return o1 * o2 < 0 && o3 * o4 < 0;
}

function distToSeg(x, z, s) {
    const abx = s.bx - s.ax, abz = s.bz - s.az;
    const den = abx * abx + abz * abz;
    let t = den > 0 ? ((x - s.ax) * abx + (z - s.az) * abz) / den : 0;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    const dx = x - (s.ax + t * abx), dz = z - (s.az + t * abz);
    return Math.sqrt(dx * dx + dz * dz);
}

function segSide(s, x, z) {
    return (s.bx - s.ax) * (z - s.az) - (s.bz - s.az) * (x - s.ax);
}

// 找出与三角形相交且离重心最近的岸线段
function findCrossingSeg(tri) {
    const minX = Math.min(tri[0].x, tri[1].x, tri[2].x);
    const maxX = Math.max(tri[0].x, tri[1].x, tri[2].x);
    const minZ = Math.min(tri[0].z, tri[1].z, tri[2].z);
    const maxZ = Math.max(tri[0].z, tri[1].z, tri[2].z);
    const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
    let hit = null, best = Infinity;
    const gx0 = Math.floor(minX / COAST_CELL), gx1 = Math.floor(maxX / COAST_CELL);
    const gz0 = Math.floor(minZ / COAST_CELL), gz1 = Math.floor(maxZ / COAST_CELL);
    for (let gx = gx0; gx <= gx1; gx++) {
        for (let gz = gz0; gz <= gz1; gz++) {
            const list = coastIndex.buckets.get(gx + '|' + gz);
            if (!list) continue;
            for (const si of list) {
                const s = coastIndex.segs[si];
                if (Math.max(s.ax, s.bx) < minX || Math.min(s.ax, s.bx) > maxX) continue;
                if (Math.max(s.az, s.bz) < minZ || Math.min(s.az, s.bz) > maxZ) continue;
                let crossed = false;
                for (let k = 0; k < 3 && !crossed; k++) {
                    const a = tri[k], b = tri[(k + 1) % 3];
                    crossed = edgesCross(a.x, a.z, b.x, b.z, s.ax, s.az, s.bx, s.bz);
                }
                if (!crossed) continue;
                const d = distToSeg(cx, cz, s);
                if (d < best) { best = d; hit = s; }
            }
        }
    }
    return hit;
}

// 地形顶点空间哈希，用于统计岸线两侧的地形支持度
function buildVertexHash(posArr) {
    const map = new Map();
    for (let i = 0; i < posArr.length; i += 3) {
        const key = Math.floor(posArr[i] / WATER_VOTE_RADIUS) + '|' + Math.floor(posArr[i + 2] / WATER_VOTE_RADIUS);
        let list = map.get(key);
        if (!list) map.set(key, list = []);
        list.push(i);
    }
    return { map, posArr };
}

// 水域侧判定：地形来自实测水深点，代表水域，取岸线两侧加权顶点更多的方向
function voteWaterSide(seg, cx, cz, hash) {
    if (!hash) return 0;
    const { map, posArr } = hash;
    let left = 0, right = 0;
    const gx0 = Math.floor((cx - WATER_VOTE_RADIUS) / WATER_VOTE_RADIUS);
    const gx1 = Math.floor((cx + WATER_VOTE_RADIUS) / WATER_VOTE_RADIUS);
    const gz0 = Math.floor((cz - WATER_VOTE_RADIUS) / WATER_VOTE_RADIUS);
    const gz1 = Math.floor((cz + WATER_VOTE_RADIUS) / WATER_VOTE_RADIUS);
    for (let gx = gx0; gx <= gx1; gx++) {
        for (let gz = gz0; gz <= gz1; gz++) {
            const list = map.get(gx + '|' + gz);
            if (!list) continue;
            for (const i of list) {
                const x = posArr[i], z = posArr[i + 2];
                const side = crossSign(seg.ax, seg.az, seg.bx, seg.bz, x, z);
                if (!side) continue;
                const d = distToSeg(x, z, seg);
                if (d > WATER_VOTE_RADIUS) continue;
                const w = 1 / Math.max(d, 8);
                if (side > 0) left += w; else right += w;
            }
        }
    }
    if (!left && !right) return 0;
    if (Math.abs(left - right) < 1e-6) return 0;
    return left > right ? 1 : -1;
}

// 用岸线半平面裁切三角形（Sutherland–Hodgman），保留 keep*side >= 0 的一侧
function clipTriangleBySeg(tri, seg, keep) {
    const out = [];
    for (let i = 0; i < tri.length; i++) {
        const a = tri[i], b = tri[(i + 1) % tri.length];
        const sa = keep * segSide(seg, a.x, a.z);
        const sb = keep * segSide(seg, b.x, b.z);
        if (sa >= 0) out.push(a);
        if ((sa > 0 && sb < 0) || (sa < 0 && sb > 0)) {
            const t = sa / (sa - sb);
            out.push({
                x: a.x + (b.x - a.x) * t,
                y: a.y + (b.y - a.y) * t,
                z: a.z + (b.z - a.z) * t,
                h: a.h + (b.h - a.h) * t
            });
        }
    }
    return out;
}

function polyArea2(poly) {
    let s = 0;
    for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        s += a.x * b.z - b.x * a.z;
    }
    return Math.abs(s) / 2;
}

// 登记需要随水下夸张变形的网格（保留原始顶点，重复调用可反复重算）
function registerExag(mesh, isLine) {
    if (!mesh || !mesh.geometry) return;
    exagMeshes.push({ mesh, base: new Float32Array(mesh.geometry.attributes.position.array), line: !!isLine });
}

// 仅水下地形夸张：y<0 的顶点按 exag 拉伸，水上地形、桥梁、海面保持真实高程
// 陆域棱体底高、海域底土顶/底、侧壁同样只缩放 y<0 部分，保证各块拼接处不脱开
function applyVerticalExaggeration() {
    for (const rec of exagMeshes) {
        const attr = rec.mesh.geometry.attributes.position;
        const arr = attr.array, base = rec.base;
        for (let i = 1; i < arr.length; i += 3) {
            const y = base[i];
            arr[i] = y < 0 ? y * exag : y;
        }
        attr.needsUpdate = true;
        if (!rec.line) rec.mesh.geometry.computeVertexNormals();
        rec.mesh.geometry.computeBoundingSphere();
    }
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

function buildCoast() {
    if (!coastIndex) return;
    const pts = [];
    for (const s of coastIndex.segs) {
        pts.push(new THREE.Vector3(s.ax, 0.6, s.az));
        pts.push(new THREE.Vector3(s.bx, 0.6, s.bz));
    }
    const line = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({
            color: layerStyles.coast.color,
            transparent: true,
            opacity: layerStyles.coast.opacity
        }));
    coastGroup.add(line);
}

// ---------- 空间组织：陆域棱体 / 海域棱体（水体 + 底土 + 海床） ----------

// 环（可含内洞）→ 拉伸棱体几何：顶面 / 底面 / 内外侧壁
function prismGeometry(rings, bottom, top) {
    const contour = [];
    const holes = [];
    rings.forEach((ring, ri) => {
        const pts = [];
        for (const p of ring) {
            const v = toScene(p[0], p[1], 0);
            const last = pts[pts.length - 1];
            if (!last || Math.abs(last.x - v.x) > 1e-4 || Math.abs(last.y - v.z) > 1e-4) {
                pts.push(new THREE.Vector2(v.x, v.z));
            }
        }
        if (pts.length > 1) {
            const a = pts[0], b = pts[pts.length - 1];
            if (Math.abs(a.x - b.x) < 1e-4 && Math.abs(a.y - b.y) < 1e-4) pts.pop();
        }
        if (pts.length < 3) return;
        if (ri === 0) contour.push(...pts); else holes.push(pts);
    });
    if (contour.length < 3) return null;
    let faces;
    try {
        faces = THREE.ShapeUtils.triangulateShape(contour, holes);
    } catch (err) {
        return null;
    }
    if (!faces.length) return null;
    // triangulateShape 返回的下标基于「外轮廓 + 各洞」拼接后的扁平顶点表
    const verts = contour.concat(...holes);
    const pos = [];
    const at = (p, y) => pos.push(p.x, y, p.y);
    for (const f of faces) { at(verts[f[0]], top); at(verts[f[2]], top); at(verts[f[1]], top); }
    for (const f of faces) { at(verts[f[0]], bottom); at(verts[f[1]], bottom); at(verts[f[2]], bottom); }
    for (const ring of [contour, ...holes]) {
        for (let i = 0; i < ring.length; i++) {
            const a = ring[i], b = ring[(i + 1) % ring.length];
            at(a, bottom); at(b, bottom); at(b, top);
            at(a, bottom); at(b, top); at(a, top);
        }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return geo;
}

// 陆域：按要素 顶高/底高 拉伸为不透明棱体
function buildLand(land) {
    if (!land || !Array.isArray(land.features)) return 0;
    landMaterial = new THREE.MeshStandardMaterial({
        color: layerStyles.land.color, roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide,
        transparent: layerStyles.land.opacity < 1, opacity: layerStyles.land.opacity
    });
    let count = 0;
    for (const f of land.features) {
        if (!f || !f.geometry) continue;
        const g = f.geometry;
        const polys = g.type === 'Polygon' ? [g.coordinates] : (g.type === 'MultiPolygon' ? g.coordinates : []);
        const props = f.properties || {};
        const top = propNumber(props['顶高']);
        const bottom = propNumber(props['底高']);
        if (top == null || bottom == null) continue;
        for (const rings of polys) {
            const geo = prismGeometry(rings, bottom, top);
            if (!geo) continue;
            const mesh = new THREE.Mesh(geo, landMaterial);
            mesh.userData.name = props.name || '';
            landGroup.add(mesh);
            registerExag(mesh);
            count++;
        }
    }
    return count;
}

// 海床高度索引：供海域侧壁按"海床嵌进海域"分层取界面高程
function buildHeightIndex() {
    hIndex = null;
    if (!terrainMesh) return;
    const pos = terrainMesh.geometry.attributes.position.array;
    const cell = 200;
    const map = new Map();
    for (let i = 0; i < pos.length; i += 3) {
        if (pos[i + 1] > 0) continue;
        const key = Math.floor(pos[i] / cell) + '|' + Math.floor(pos[i + 2] / cell);
        let list = map.get(key);
        if (!list) map.set(key, list = []);
        list.push(i);
    }
    hIndex = { cell, map, pos };
}

// 取最近实测海床高程；超出 400m 视为无实测（返回 0，即该处无底土）
function sampleSeabedH(x, z) {
    if (!hIndex) return 0;
    const { cell, map, pos } = hIndex;
    const cx = Math.floor(x / cell), cz = Math.floor(z / cell);
    let best = null, bestD = Infinity;
    for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
            const list = map.get((cx + dx) + '|' + (cz + dz));
            if (!list) continue;
            for (const i of list) {
                const d = (pos[i] - x) * (pos[i] - x) + (pos[i + 2] - z) * (pos[i + 2] - z);
                if (d < bestD) { bestD = d; best = pos[i + 1]; }
            }
        }
    }
    if (best == null || bestD > 400 * 400) return 0;
    return best;
}

// 海域：一个棱体（顶高→底高），内部按海床界面切分为
//   海床以上 = 水体（半透明，含水顶面与侧壁）
//   海床以下 = 底土（不透明，含底土侧壁与海域底面）
function buildSea(sea) {
    if (!sea || !Array.isArray(sea.features) || !sea.features.length) return null;
    const f = sea.features[0];
    const g = f && f.geometry;
    if (!g) return null;
    const polys = g.type === 'Polygon' ? [g.coordinates] : (g.type === 'MultiPolygon' ? g.coordinates : []);
    const rings = polys[0] || [];
    if (rings.length < 1) return null;
    const props = f.properties || {};
    const top = propNumber(props['顶高']);
    const bottom = propNumber(props['底高']);
    if (top == null || bottom == null) return null;

    const contours = rings.map(ring => {
        const pts = [];
        for (const p of ring) {
            const v = toScene(p[0], p[1], 0);
            const last = pts[pts.length - 1];
            if (!last || Math.abs(last.x - v.x) > 1e-4 || Math.abs(last.y - v.z) > 1e-4) {
                pts.push(new THREE.Vector2(v.x, v.z));
            }
        }
        if (pts.length > 1) {
            const a = pts[0], b = pts[pts.length - 1];
            if (Math.abs(a.x - b.x) < 1e-4 && Math.abs(a.y - b.y) < 1e-4) pts.pop();
        }
        return pts;
    }).filter(p => p.length >= 3);
    if (!contours.length) return null;
    const contour = contours[0], holes = contours.slice(1);
    let faces;
    try {
        faces = THREE.ShapeUtils.triangulateShape(contour, holes);
    } catch (err) {
        return null;
    }
    if (!faces.length) return null;

    // 三角面下标基于「外轮廓 + 各洞」拼接后的扁平顶点表
    const verts = contour.concat(...holes);

    // 水体顶面（海面，半透明）
    const topPos = [];
    faces.forEach(fa => {
        [fa[0], fa[2], fa[1]].forEach(k => topPos.push(verts[k].x, top, verts[k].y));
    });
    const waterMat = new THREE.MeshStandardMaterial({
        color: layerStyles.water.color, transparent: true, opacity: layerStyles.water.opacity,
        roughness: 0.25, metalness: 0.1, side: THREE.DoubleSide, depthWrite: false
    });
    const topGeo = new THREE.BufferGeometry();
    topGeo.setAttribute('position', new THREE.Float32BufferAttribute(topPos, 3));
    topGeo.computeVertexNormals();
    waterMesh = new THREE.Mesh(topGeo, waterMat);
    waterGroup.add(waterMesh);

    // 海域底面（底土，不透明，朝下）
    subsoilMaterial = new THREE.MeshStandardMaterial({
        color: subsoilColor(), roughness: 0.96, metalness: 0.0, side: THREE.DoubleSide,
        transparent: layerStyles.terrain.opacity < 1, opacity: layerStyles.terrain.opacity
    });
    const bottomPos = [];
    faces.forEach(fa => {
        [fa[0], fa[1], fa[2]].forEach(k => bottomPos.push(verts[k].x, bottom, verts[k].y));
    });
    const bottomGeo = new THREE.BufferGeometry();
    bottomGeo.setAttribute('position', new THREE.Float32BufferAttribute(bottomPos, 3));
    bottomGeo.computeVertexNormals();
    const bottomMesh = new THREE.Mesh(bottomGeo, subsoilMaterial);
    terrainGroup.add(bottomMesh);
    registerExag(bottomMesh);

    // 侧壁：按海床界面切分为「底土侧壁（不透明）」与「水体侧壁（半透明）」
    // 界面高程沿环逐点采样海床后做 5 点平滑：随地形起伏，但不至于被 50m 网格抽稀成锯齿
    const subPos = [], waterPos = [], edgePos = [];
    for (const ring of [contour, ...holes]) {
        const hs = smoothRingHeights(
            ring.map(p => clampHeight(sampleSeabedH(p.x, p.y), top, bottom)), 2
        );
        for (let i = 0; i < ring.length; i++) {
            const a = ring[i], b = ring[(i + 1) % ring.length];
            const ha = hs[i];
            const hb = hs[(i + 1) % ring.length];
            if (ha > bottom + 0.01 || hb > bottom + 0.01) {
                subPos.push(a.x, bottom, a.y, b.x, bottom, b.y, b.x, hb, b.y);
                subPos.push(a.x, bottom, a.y, b.x, hb, b.y, a.x, ha, a.y);
            }
            if (ha < top - 0.01 || hb < top - 0.01) {
                waterPos.push(a.x, ha, a.y, b.x, hb, b.y, b.x, top, b.y);
                waterPos.push(a.x, ha, a.y, b.x, top, b.y, a.x, top, a.y);
            }
            // 分层边线：沿界面把每个环（外轮廓 + 岛洞内壁）连成闭合折线
            edgePos.push(a.x, ha, a.y, b.x, hb, b.y);
        }
    }
    if (subPos.length) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(subPos, 3));
        geo.computeVertexNormals();
        const mesh = new THREE.Mesh(geo, subsoilMaterial);
        terrainGroup.add(mesh);
        registerExag(mesh);
    }
    if (waterPos.length) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(waterPos, 3));
        geo.computeVertexNormals();
        const mesh = new THREE.Mesh(geo, waterMat);
        waterGroup.add(mesh);
    }
    // 分层边线：水体 / 底土界面处一圈浅色细线，让两层分界清晰（随「海床 · 底土」开关显隐）
    if (edgePos.length) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(edgePos, 3));
        const line = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({
            color: 0xdfeef6, transparent: true, opacity: 0.9
        }));
        terrainGroup.add(line);
        registerExag(line, true);
    }
    return { top, bottom, rings: rings.length };
}

function clampHeight(h, top, bottom) {
    return Math.min(top, Math.max(bottom, h));
}

// 环上高程数组按半径 r 做滑动平均（首尾环绕），抑制逐点采样海床造成的锯齿
function smoothRingHeights(arr, r) {
    const n = arr.length;
    if (n < 2 * r + 1) return arr;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += arr[(i + k + n) % n];
        out[i] = sum / (2 * r + 1);
    }
    return out;
}

// 底土颜色：海床图层基色的深色版（保持"土层"观感）
function subsoilColor() {
    const c = new THREE.Color(layerStyles.terrain.color);
    const hsl = { h: 0, s: 0, l: 0 };
    c.getHSL(hsl);
    return c.setHSL(hsl.h, Math.min(0.9, hsl.s * 1.05 + 0.05), Math.max(0.05, hsl.l * 0.55));
}

function buildWater(bbox) {
    if (!bbox) return;
    const c1 = toScene(bbox[0], bbox[2], 0);
    const c2 = toScene(bbox[1], bbox[3], 0);
    const w = Math.abs(c2.x - c1.x) * 1.04;
    const d = Math.abs(c2.z - c1.z) * 1.04;
    // 静态平面海面（无波浪动画），局部 z 即世界 y（plane 旋转 -90°X）
    const geo = new THREE.PlaneGeometry(w, d);
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        color: layerStyles.water.color, transparent: true, opacity: layerStyles.water.opacity,
        roughness: 0.25, metalness: 0.1, side: THREE.DoubleSide, depthWrite: false
    }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set((c1.x + c2.x) / 2, 0, (c1.z + c2.z) / 2);
    waterGroup.add(mesh);
    waterMesh = mesh;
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

function fillSummary(seabed, stats, landCount, seaInfo) {
    const rows = [
        ['桥梁实体', stats.total + '（拉伸体 ' + stats.polygon + ' / 圆柱 ' + stats.cylinder + ' / 线 ' + stats.polyline + '）'],
        ['陆域棱体', landCount ? landCount + ' 块（不透明）' : '未加载'],
        ['海域棱体', seaInfo ? ('顶高 ' + seaInfo.top + ' m / 底高 ' + seaInfo.bottom + ' m，' + seaInfo.rings + ' 环') : '未加载'],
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

// ---------- 图层样式（颜色 / 透明度） ----------

function eachLayerMaterial(group, cb) {
    group.traverse(obj => {
        if (!obj.material) return;
        (Array.isArray(obj.material) ? obj.material : [obj.material]).forEach(cb);
    });
}

function applyLayerColor(name) {
    const s = layerStyles[name];
    if (!s) return;
    if (name === 'terrain') {
        applyTerrainColor();
        if (subsoilMaterial) subsoilMaterial.color.copy(subsoilColor());
        return;
    }
    eachLayerMaterial(s.group, m => { if (m.color) m.color.set(s.color); });
}

function applyLayerOpacity(name) {
    const s = layerStyles[name];
    if (!s) return;
    if (name === 'terrain') {
        [terrainMesh && terrainMesh.material, subsoilMaterial].forEach(mat => {
            if (!mat) return;
            mat.opacity = s.opacity;
            mat.transparent = s.opacity < 1;
            mat.needsUpdate = true;
        });
        return;
    }
    const isWater = name === 'water';
    eachLayerMaterial(s.group, m => {
        m.opacity = s.opacity;
        // 海面始终保持透明材质（水体半透明观感）
        m.transparent = isWater || s.opacity < 1;
        m.needsUpdate = true;
    });
}

function updateSwatch(name) {
    const el = document.getElementById(swatchIds[name]);
    if (el) el.style.background = layerStyles[name].color;
}

// 重建后重新套用用户改过的样式；设施层未改过则保留 CZML 原色
function applyDirtyLayerStyles() {
    Object.keys(layerStyles).forEach(name => {
        const s = layerStyles[name];
        if (s.dirty.color) { applyLayerColor(name); updateSwatch(name); }
        if (s.dirty.opacity) applyLayerOpacity(name);
    });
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
            imported.push({ seabed: '地形', trench: '开挖剖切', czml: '桥梁', coast: '岸线', land: '陆域', sea: '海域' }[type]);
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
    if (obj && Array.isArray(obj.positions) && Array.isArray(obj.indices)) {
        const trench = (obj.meta && obj.meta.trench === true) || /trench/i.test(name);
        return trench ? 'trench' : 'seabed';
    }
    if (obj && obj.type === 'FeatureCollection') {
        const feats = obj.features || [];
        // 带 顶高/底高 的面要素 → 陆域 / 海域棱体；线要素 → 岸线
        const hasHeight = feats.some(f => f && f.properties && f.properties['顶高'] != null && f.properties['底高'] != null);
        if (hasHeight) {
            const isSea = feats.some(f => f && f.properties && /海域/.test(String(f.properties.name || '')));
            return isSea ? 'sea' : 'land';
        }
        return 'coast';
    }
    return null;
}
document.getElementById('btnPanel').addEventListener('click', () => dom.controlPanel.classList.toggle('collapsed'));
document.querySelectorAll('[data-view]').forEach(btn => btn.addEventListener('click', () => setView(btn.dataset.view)));
// 高程夸张滑条：1~10× 连续可调，实时更新数值与水下地形
const exagSlider = document.getElementById('exagSlider');
const exagVal = document.getElementById('exagVal');
if (exagSlider) exagSlider.addEventListener('input', () => {
    exag = parseFloat(exagSlider.value);
    if (exagVal) exagVal.textContent = exag + '×';
    applyVerticalExaggeration();
});
const layerMap = [
    ['layerLand', landGroup], ['layerTerrain', terrainGroup], ['layerBridge', bridgeGroup],
    ['layerCoast', coastGroup], ['layerWater', waterGroup]
];
layerMap.forEach(([id, group]) => {
    document.getElementById(id).addEventListener('change', ev => { group.visible = ev.target.checked; });
});
// 开挖剖切：切换海床高程（廊道下挖至 -40m，露出沉管）
document.getElementById('layerTrench').addEventListener('change', ev => {
    const want = ev.target.checked;
    if (want && !terrainHTrench) {
        ev.target.checked = false;
        toast('未加载开挖剖切数据（seabed_trench.json.gz），请点“导入数据”');
        return;
    }
    setTrench(want);
});
document.getElementById('layerLabels').addEventListener('change', ev => {
    labels.forEach(l => { l.el.style.display = ev.target.checked ? '' : 'none'; });
});

// 图层颜色 / 透明度
const layerUi = [
    ['land', 'colorLand', 'opacityLand', 'opacityLandVal'],
    ['terrain', 'colorTerrain', 'opacityTerrain', 'opacityTerrainVal'],
    ['bridge', 'colorBridge', 'opacityBridge', 'opacityBridgeVal'],
    ['coast', 'colorCoast', 'opacityCoast', 'opacityCoastVal'],
    ['water', 'colorWater', 'opacityWater', 'opacityWaterVal']
];
layerUi.forEach(([name, colorId, opId, valId]) => {
    const style = layerStyles[name];
    const colorEl = document.getElementById(colorId);
    const opEl = document.getElementById(opId);
    const valEl = document.getElementById(valId);
    colorEl.value = style.color;
    opEl.value = String(Math.round(style.opacity * 100));
    if (valEl) valEl.textContent = opEl.value + '%';
    colorEl.addEventListener('input', () => {
        style.color = colorEl.value;
        style.dirty.color = true;
        applyLayerColor(name);
        updateSwatch(name);
    });
    opEl.addEventListener('input', () => {
        style.opacity = parseInt(opEl.value, 10) / 100;
        style.dirty.opacity = true;
        applyLayerOpacity(name);
        if (valEl) valEl.textContent = opEl.value + '%';
    });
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
    updateLabels();
    renderer.render(scene, camera);
}

init();
animate();
