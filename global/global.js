// ==================== 加载进度管理 ====================
function updateLoading(percent, text) {
    const progress = document.getElementById('loadingProgress');
    const textEl = document.getElementById('loadingText');
    const percentEl = document.getElementById('loadingPercentage');
    if (progress) progress.style.width = percent + '%';
    if (textEl && text) textEl.textContent = text;
    if (percentEl) percentEl.textContent = percent + '%';
}

function hideLoading() {
    const screen = document.getElementById('loadingScreen');
    if (screen) {
        screen.classList.add('hidden');
        // 动画结束后完全移除DOM
        setTimeout(() => {
            screen.remove();
            console.log('加载界面已移除');
        }, 600);
    }
}

function showLoadingError(message) {
    const textEl = document.getElementById('loadingText');
    const percentEl = document.getElementById('loadingPercentage');
    const spinner = document.querySelector('.loading-spinner');
    const progress = document.getElementById('loadingProgress');
    if (textEl) {
        textEl.textContent = '❌ ' + message;
        textEl.style.color = '#ff4d4f';
    }
    if (percentEl) percentEl.style.display = 'none';
    if (spinner) {
        spinner.style.borderTopColor = '#ff4d4f';
        spinner.style.animationPlayState = 'paused';
    }
    if (progress) {
        progress.style.background = '#ff4d4f';
        progress.style.width = '100%';
    }
}

// ==================== 初始化 Cesium ====================
updateLoading(10, '正在配置 Cesium...');

// 设置 Cesium Ion 默认 token
Cesium.Ion.defaultAccessToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJqdGkiOiI3NzVhMzE5My0zNWU2LTQ1ZDYtYTI2MC05N2EzOTBhNDgxYzgiLCJpZCI6NDA3MDg1LCJpYXQiOjE3NzQxMDMyNjV9.PLB9fgVKv_MZLTFwzwMOea4W2uaAT8MT1w0pYcFuRZU';

let viewer = null;
let annotationLayer = null;

// 飞行功能全局变量（提前声明，避免TDZ错误）
const flyRoutes = [];
let kmlLoading = false;
let flyState = {
    active: false,
    preFlight: false,
    paused: false,
    route: null,
    currentSegment: 0,
    segmentProgress: 0,
    startTime: 0,
    lastTime: 0,
    planeEntity: null,
    routeLineEntity: null,
    waypointEntities: [],
    rafId: null,
    totalDistance: 0,
    segmentDistances: [],
    speedMultiplier: 1,
    preFlightComplete: false,
    // —— v1.246 新增：相机平滑与视角模式 ——
    smoothHeading: 0,      // 平滑后的航向（最短路径插值，防 ±180° 猛甩）
    viewMode: 'follow',    // follow=跟随(后上方) | cockpit=驾驶舱(第一视角) | free=自由查看
    _lookAtLocked: false,  // 相机是否处于 lookAt 锁定状态
    // —— v1.247 新增：回看功能 ——
    retro: false,          // 回看开关：相机移到机头前方朝后看
    flownLineEntity: null, // 已飞轨迹高亮橙线
    _flownPrefix: [],      // 已飞轨迹前缀缓存（整点）
    _flownSegIdx: 0        // 前缀缓存对应的段索引
};

// KML路线相关变量
let kmlRoute = null;
let kmlLoadAttempted = false;
const FLIGHT_OFFSET = 200;

// ==================== 飞行平滑工具函数（v1.246） ====================
// 角度归一化到 [-π, π]
function normAngle(a) {
    while (a > Math.PI) a -= 2 * Math.PI;
    while (a < -Math.PI) a += 2 * Math.PI;
    return a;
}
// 最短路径角度插值：从 a 向 b 平滑靠近（帧率无关的指数平滑系数 alpha）
function lerpAngle(a, b, alpha) {
    return a + normAngle(b - a) * alpha;
}
// Catmull-Rom 向心参数化（centripetal, α=0.5，v1.248）
// 均匀参数化在航点间距不均时会过冲→飞行摇摆；向心参数化数学上保证不过冲、无尖点
// knots 基于水平距离（度）的累积开方，同一组 knots 供 lon/lat/height 三分量共用
function crKnots(p0, p1, p2, p3) {
    const d = (a, b) => Math.sqrt((a.lon - b.lon) * (a.lon - b.lon) + (a.lat - b.lat) * (a.lat - b.lat));
    const k1 = Math.max(1e-6, Math.sqrt(d(p0, p1)));
    const k2 = k1 + Math.max(1e-6, Math.sqrt(d(p1, p2)));
    const k3 = k2 + Math.max(1e-6, Math.sqrt(d(p2, p3)));
    return [0, k1, k2, k3];
}
// 向心 Catmull-Rom 标量分量求值：u∈[0,1] 为 p1→p2 段内归一化进度
function crEval(knots, c0, c1, c2, c3, u) {
    const t0 = knots[0], t1 = knots[1], t2 = knots[2], t3 = knots[3];
    const t = t1 + (t2 - t1) * u;
    const L = (a, b, ta, tb) => {
        const d = Math.max(1e-10, tb - ta);
        return a * ((tb - t) / d) + b * ((t - ta) / d);
    };
    const A1 = L(c0, c1, t0, t1);
    const A2 = L(c1, c2, t1, t2);
    const A3 = L(c2, c3, t2, t3);
    const B1 = L(A1, A2, t0, t2);
    const B2 = L(A2, A3, t1, t3);
    return L(B1, B2, t1, t2);
}

// 解除相机 lookAt 变换锁定（v1.248 兼容：旧版 Cesium 无 lookAtReset，统一走 lookAtTransform(IDENTITY)）
function resetCameraTransform() {
    if (typeof viewer.camera.lookAtReset === 'function') {
        viewer.camera.lookAtReset();
    } else {
        viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    }
}

function initViewer() {
    try {
        updateLoading(20, '正在创建地图视图...');

        // 创建 Viewer，直接在构造参数中设置 terrain（Cesium 1.113 正确方式）
        viewer = new Cesium.Viewer('cesiumContainer', {
            baseLayerPicker: false,
            imageryProvider: false,
            animation: false,
            timeline: false,
            infoBox: false,
            selectionIndicator: false,
            navigationHelpButton: false,
            homeButton: false,
            fullscreenButton: false,
            skyBox: false,
            skyAtmosphere: false,
            terrain: Cesium.Terrain.fromWorldTerrain({ maximumLevel: 12 })
        });

        // 禁用默认的 Cesium Ion 欢迎提示
        viewer._cesiumWidget._creditContainer.style.display = 'none';

        updateLoading(40, '正在加载影像底图...');

        // 添加天地图影像
        let imageryOk = false;
        try {
            const tdtImg = new Cesium.UrlTemplateImageryProvider({
                url: `https://t0.tianditu.gov.cn/img_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=img&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TileMatrix={z}&TileCol={x}&TileRow={y}&tk=${TIANDITU_KEY}`,
                subdomains: ['0', '1', '2', '3', '4', '5', '6', '7'],
                maximumLevel: 18,
                tilingScheme: new Cesium.WebMercatorTilingScheme()
            });
            const layer = viewer.imageryLayers.addImageryProvider(tdtImg);
            layer.show = true;
            imageryOk = true;
            console.log('✅ 天地图影像已添加');
        } catch (e1) {
            console.warn('天地图影像失败:', e1);
        }

        // 备用: Esri
        if (!imageryOk) {
            try {
                const esri = new Cesium.UrlTemplateImageryProvider({
                    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
                    maximumLevel: 19,
                    tilingScheme: new Cesium.WebMercatorTilingScheme()
                });
                const layer = viewer.imageryLayers.addImageryProvider(esri);
                layer.show = true;
                imageryOk = true;
                console.log('✅ Esri影像已添加');
            } catch (e2) {
                console.warn('Esri影像也失败:', e2);
            }
        }

        // 兜底: 网格
        if (!imageryOk) {
            console.warn('使用网格底图作为兜底');
            viewer.imageryLayers.addImageryProvider(
                new Cesium.GridImageryProvider({ cells: 16, color: Cesium.Color.fromCssColorString('#444'), backgroundColor: Cesium.Color.fromCssColorString('#0a1628') })
            );
        }

        updateLoading(60, '正在加载标注层...');

        // 添加天地图注记层
        try {
            const tdtCva = new Cesium.UrlTemplateImageryProvider({
                url: `https://t0.tianditu.gov.cn/cva_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=cva&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TileMatrix={z}&TileCol={x}&TileRow={y}&tk=${TIANDITU_KEY}`,
                subdomains: ['0', '1', '2', '3', '4', '5', '6', '7'],
                maximumLevel: 18,
                tilingScheme: new Cesium.WebMercatorTilingScheme()
            });
            annotationLayer = viewer.imageryLayers.addImageryProvider(tdtCva);
            annotationLayer.show = false;
        } catch (e) {
            console.warn('注记层失败:', e);
        }

        updateLoading(80, '正在加载功能模块...');

        // 等待渲染
        setTimeout(() => {
            updateLoading(100, '加载完成！');
            setTimeout(() => {
                hideLoading();
                postInit();
            }, 200);
        }, 100);

    } catch (error) {
        console.error('Cesium 初始化失败:', error);
        showLoadingError('地图初始化失败：' + error.message);
    }
}

// 初始化完成后的功能加载
function postInit() {
    // 加载标记点等功能
    loadPhotoPoints();
    
    // 初始化交互功能
    initInteractions();
    
    // 本地数据导入工具栏按钮（B 方案：数据不上云，用户本地选择）
    setupImportDataButton();
    
    // 定位到初始位置
    if (initCenter && initCenter.length >= 4) {
        const [lon, lat, height, pitch] = initCenter;
        flyToLocation(lon, lat, height, pitch);
    }
    
    // 内置航线：深中通道（不依赖 KML，先注册保证列表里一定有它）
    try { addShenzhongFlightRoute(); } catch (e) { console.warn('深中通道航线注册失败:', e && e.message); }

    // 加载KML路线（独立异步，不阻塞）
    initKMLRoute().catch(err => {
        console.error('KML路线加载失败:', err);
        // 失败时更新UI
        const routeList = document.getElementById('flyRouteList');
        if (routeList) {
            routeList.innerHTML = '<div class="fly-route-item" style="text-align:center;color:#ff4d4f;cursor:pointer;" id="retryLoadKML"><div class="route-name" style="font-size:12px;">❌ KML加载失败，点击重试</div></div>';
            const retryBtn = document.getElementById('retryLoadKML');
            if (retryBtn) {
                retryBtn.addEventListener('click', () => {
                    kmlLoadAttempted = false;
                    kmlRoute = null;
                    initKMLRoute().catch(console.error);
                });
            }
        }
    });
}

// 立即开始初始化
initViewer();

// 通用飞行函数：飞到 (lon, lat) 南方偏移后的位置
// 偏移距离 = (高度 / tan(俯仰角)) * offsetK
function flyToLocation(lon, lat, height, pitchDeg) {
    const pitchRad = Cesium.Math.toRadians(pitchDeg);
    const distance = (pitchRad === 0) ? 0 : height / Math.tan(pitchRad);   // 相机到地面投影点水平距离（米）
    const offsetDistance = distance * offsetK;      // 实际偏移距离（米）
    const offsetLat = offsetDistance / 111000;      // 1纬度≈111000米
    const targetLat = lat - offsetLat;
    viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(lon, targetLat, height),
        orientation: {
            heading: 0,
            pitch: -pitchRad,
            roll: 0
        },
        duration: 2
    });
}

// ==================== 加载照片点 ====================
let entities = [];
function loadPhotoPoints() {
    photoPoints.features.forEach(feature => {
        const [lon, lat] = feature.geometry.coordinates;
        const props = feature.properties;
        const entity = viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(lon, lat),
            point: {
                pixelSize: 10,
                color: Cesium.Color.RED,
                outlineColor: Cesium.Color.WHITE,
                outlineWidth: 2
            },
            label: {
                text: props.DD,
                font: '14px sans-serif',
                fillColor: Cesium.Color.WHITE,
                backgroundColor: Cesium.Color.fromCssColorString('rgba(0,0,0,0.6)'),
                style: Cesium.LabelStyle.FILL_AND_OUTLINE,
                outlineWidth: 1,
                outlineColor: Cesium.Color.BLACK,
                pixelOffset: new Cesium.Cartesian2(0, -20),
                show: false,
                horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
                verticalOrigin: Cesium.VerticalOrigin.BOTTOM
            },
            properties: props
        });
        entities.push(entity);
    });
}

// ==================== 初始化交互功能 ====================
let userLocationVisible = false;
let measureActive = false;
let points = [];
let tempEntities = [];
let totalDistance = 0;
let lastHighlighted = null;

function initInteractions() {
    const measureResultDiv = document.getElementById('measureResult');

    // 标注切换
    document.getElementById('toggleAnnotationBtn').addEventListener('click', () => {
        annotationLayer.show = !annotationLayer.show;
        document.getElementById('toggleAnnotationBtn').classList.toggle('active');
    });

    // 悬浮提示（KML 里有些实体只有 label 没有 point，必须判空）
    viewer.screenSpaceEventHandler.setInputAction(function (movement) {
        const picked = viewer.scene.pick(movement.endPosition);
        if (Cesium.defined(picked) && picked.id && picked.id.label) {
            if (lastHighlighted !== picked.id) {
                if (lastHighlighted) {
                    if (lastHighlighted.label) lastHighlighted.label.show = false;
                    if (lastHighlighted.point) lastHighlighted.point.pixelSize = 10;
                }
                picked.id.label.show = true;
                if (picked.id.point) picked.id.point.pixelSize = 12;
                lastHighlighted = picked.id;
            }
        } else {
            if (lastHighlighted) {
                if (lastHighlighted.label) lastHighlighted.label.show = false;
                if (lastHighlighted.point) lastHighlighted.point.pixelSize = 10;
                lastHighlighted = null;
            }
        }
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

    // 左键单击：统一处理照片点击和测量加点（避免事件覆盖）
    viewer.screenSpaceEventHandler.setInputAction(function (click) {
        // 优先检查是否点击了实体（照片点）
        const picked = viewer.scene.pick(click.position);
        if (Cesium.defined(picked) && picked.id && picked.id.properties) {
            const props = picked.id.properties;
            const mcVal = props.MC.getValue ? props.MC.getValue() : props.MC;
            const ddVal = props.DD.getValue ? props.DD.getValue() : props.DD;
            // 如果正在测量，先结束当前测量线段
            if (measureActive) {
                tempEntities.forEach(e => viewer.entities.remove(e));
                tempEntities = [];
                points = [];
                totalDistance = 0;
                measureResultDiv.textContent = '单击添加点，双击结束当前线段';
            }
            alert(`${ddVal}\n图片路径: /pics/${mcVal}\n(请确保图片存在)`);
            return;
        }
        // 非照片点：如果正在测量，则添加测量点
        if (!measureActive) return;
        let cartesian = viewer.scene.pickPosition(click.position);
        if (!Cesium.defined(cartesian)) {
            cartesian = viewer.camera.pickEllipsoid(click.position);
        }
        if (!Cesium.defined(cartesian)) return;
        const cartographic = Cesium.Cartographic.fromCartesian(cartesian);
        const lon = Cesium.Math.toDegrees(cartographic.longitude);
        const lat = Cesium.Math.toDegrees(cartographic.latitude);
        addMeasurePoint(cartesian, lon, lat);
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

    // 定位按钮
    document.getElementById('locateBtn').addEventListener('click', () => {
        if (userLocationVisible) {
            const existing = viewer.entities.getById('userLocation');
            if (existing) viewer.entities.remove(existing);
            userLocationVisible = false;
            document.getElementById('locateBtn').classList.remove('active');
        } else {
            if ('geolocation' in navigator) {
                navigator.geolocation.getCurrentPosition(pos => {
                    const { longitude, latitude } = pos.coords;
                    flyToLocation(longitude, latitude, 5000, 45);
                    updateUserLocation(longitude, latitude);
                    userLocationVisible = true;
                    document.getElementById('locateBtn').classList.add('active');
                }, err => alert('获取位置失败: ' + err.message));
            } else {
                alert('浏览器不支持地理定位');
            }
        }
    });

    // 深中通道三维模型
    document.getElementById('shenzhongBtn').addEventListener('click', () => {
        loadShenzhong().catch(err => console.error('深中通道加载出错:', err));
    });

    // 测量功能
    document.getElementById('measureBtn').addEventListener('click', () => {
        if (measureActive) {
            tempEntities.forEach(e => viewer.entities.remove(e));
            tempEntities = [];
            points = [];
            totalDistance = 0;
            measureResultDiv.style.display = 'none';
            document.getElementById('measureBtn').classList.remove('active');
            measureActive = false;
        } else {
            measureActive = true;
            measureResultDiv.style.display = 'block';
            measureResultDiv.textContent = '单击添加点，双击结束当前线段';
            document.getElementById('measureBtn').classList.add('active');
            tempEntities.forEach(e => viewer.entities.remove(e));
            tempEntities = [];
            points = [];
            totalDistance = 0;
        }
    });

    // 测量：双击结束
    viewer.screenSpaceEventHandler.setInputAction(function () {
        if (measureActive) {
            tempEntities.forEach(e => viewer.entities.remove(e));
            tempEntities = [];
            points = [];
            totalDistance = 0;
            measureResultDiv.textContent = '单击添加点，双击结束当前线段';
        }
    }, Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
}

// 添加测量点
function addMeasurePoint(cartesian, lon, lat) {
    const measureResultDiv = document.getElementById('measureResult');
    const pointEntity = viewer.entities.add({
        position: cartesian,
        point: {
            pixelSize: 12,
            color: Cesium.Color.ORANGE,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 1
        },
        label: {
            text: `${points.length + 1}`,
            font: '14px sans-serif',
            pixelOffset: new Cesium.Cartesian2(0, -12),
            fillColor: Cesium.Color.BLACK,
            backgroundColor: Cesium.Color.WHITE,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            outlineWidth: 1,
            outlineColor: Cesium.Color.BLACK
        }
    });
    tempEntities.push(pointEntity);

    if (points.length > 0) {
        const prev = points[points.length - 1];
        const lineEntity = viewer.entities.add({
            polyline: {
                positions: [prev.cartesian, cartesian],
                width: 3,
                material: Cesium.Color.BLUE,
                clampToGround: false
            }
        });
        tempEntities.push(lineEntity);
        const segmentLength = Cesium.Cartesian3.distance(prev.cartesian, cartesian);
        totalDistance += segmentLength;
        measureResultDiv.textContent = `总长度: ${totalDistance.toFixed(1)} 米`;
    }

    points.push({ cartesian, lon, lat });
}

// 更新用户位置点
function updateUserLocation(lon, lat) {
    const existing = viewer.entities.getById('userLocation');
    if (existing) viewer.entities.remove(existing);
    viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(lon, lat),
        point: {
            pixelSize: 14,
            color: Cesium.Color.BLUE,
            outlineColor: Cesium.Color.WHITE,
            outlineWidth: 2
        },
        id: 'userLocation'
    });
}

// ==================== 潮汐功能 ====================
function getCenterLonLat() {
    const scene = viewer.scene;
    const canvas = viewer.canvas;
    
    const centerX = canvas.width / 2;
    const centerY = canvas.height / 2;
    
    const ray = viewer.camera.getPickRay(new Cesium.Cartesian2(centerX, centerY));
    const intersection = scene.globe.pick(ray, scene);
    
    if (intersection) {
        const cartographic = Cesium.Cartographic.fromCartesian(intersection);
        return {
            lon: Cesium.Math.toDegrees(cartographic.longitude),
            lat: Cesium.Math.toDegrees(cartographic.latitude)
        };
    }
    
    const cartographic = Cesium.Cartographic.fromCartesian(viewer.camera.positionWC);
    return {
        lon: Cesium.Math.toDegrees(cartographic.longitude),
        lat: Cesium.Math.toDegrees(cartographic.latitude)
    };
}

let tideChartInstance = null;
let tidePanel = null;
let closeTideBtn = null;
let tideBtn = null;

function initTideFunctionality() {
    tidePanel = document.getElementById('tidePanel');
    closeTideBtn = document.getElementById('closeTideBtn');
    tideBtn = document.getElementById('tideBtn');

    if (closeTideBtn) {
        closeTideBtn.addEventListener('click', () => tidePanel.style.display = 'none');
    }

    if (tideBtn) {
        tideBtn.addEventListener('click', async () => {
            const center = getCenterLonLat();
            await fetchTideData(center.lon, center.lat);
        });
    }
}

async function fetchTideData(lon, lat) {
    try {
        // 确保tidePanel已初始化
        if (!tidePanel) {
            tidePanel = document.getElementById('tidePanel');
        }
        if (tidePanel) {
            tidePanel.style.display = 'block';
        }
        document.getElementById('tideCurrent').innerHTML = '查询中...';
        document.getElementById('tideLocation').innerHTML = `正在获取潮汐数据`;

        const proxyUrl = `${window.API_BASE_URL}/api/proxy/tide?lon=${lon}&lat=${lat}`;
        
        const proxyRes = await fetch(proxyUrl);
        const proxyData = await proxyRes.json();
        
        
        if (proxyRes.status !== 200) {
            throw new Error(proxyData.detail || '潮汐查询失败');
        }
        
        const poiName = proxyData.station_name || '附近海域';
        const tideData = proxyData.tide;
        let allHourly = tideData.tideHourly || [];

        allHourly.sort((a, b) => new Date(a.fxTime) - new Date(b.fxTime));
        updateTidePanel(allHourly, poiName);
        renderTideChart(allHourly);
    } catch (error) {
        console.error('潮汐查询出错:', error);
        document.getElementById('tideCurrent').innerHTML = '查询失败';
        document.getElementById('tideLocation').innerHTML = `❌ ${error.message}`;
        document.getElementById('tideDetail').innerHTML = '';
    }
}

function updateTidePanel(allHourly, locationName) {
    const now = new Date();
    let best = null, minDiff = Infinity;
    for (let item of allHourly) {
        const diff = Math.abs(new Date(item.fxTime) - now);
        if (diff < minDiff) {
            minDiff = diff;
            best = item;
        }
    }
    const height = best ? parseFloat(best.height).toFixed(1) : '--';
    const time = best ? new Date(best.fxTime).toLocaleTimeString('zh-CN', { hour: 'numeric', minute: 'numeric' }) : '';
    document.getElementById('tideLocation').innerHTML = `📍 ${locationName}`;
    document.getElementById('tideCurrent').innerHTML = `${height} 米`;
    document.getElementById('tideTime').innerHTML = `⏱️ ${time}`;
    document.getElementById('tideDetail').innerHTML = '';
}

function renderTideChart(tideHourly) {
    const canvas = document.getElementById('tideChart');
    if (!canvas) {
        console.error('找不到 tideChart canvas 元素！');
        return;
    }
    
    if (!tideHourly || tideHourly.length === 0) {
        console.warn('tideHourly 数据为空，无法绘制图表');
        return;
    }

    const now = new Date();
    let currentIndex = -1, minDiff = Infinity;
    for (let i = 0; i < tideHourly.length; i++) {
        const diff = Math.abs(new Date(tideHourly[i].fxTime) - now);
        if (diff < minDiff) {
            minDiff = diff;
            currentIndex = i;
        }
    }
    if (currentIndex === -1) currentIndex = Math.floor(tideHourly.length / 2);
    
    const start = Math.max(0, currentIndex - 6);
    const end = Math.min(tideHourly.length, currentIndex + 7);
    const sliced = tideHourly.slice(start, end);
    const labels = sliced.map(item => new Date(item.fxTime).getHours() + ':00');
    const values = sliced.map(item => parseFloat(item.height));
    const highlightIndex = currentIndex - start;

    if (tideChartInstance) {
        tideChartInstance.destroy();
    }

    // 为数据集准备数组形式的 pointRadius 和 pointBackgroundColor（Chart.js v4 推荐）
    const pointRadiusArr = values.map((_, idx) => idx === highlightIndex ? 6 : 3);
    const pointBgColorArr = values.map((_, idx) => idx === highlightIndex ? '#ff0000' : '#1890ff');

    const ctx = canvas.getContext('2d');
    tideChartInstance = new Chart(ctx, {
        type: 'line',
        data: {
            labels: labels,
            datasets: [{
                data: values,
                borderColor: '#1890ff',
                backgroundColor: 'rgba(24,144,255,0.1)',
                tension: 0.3,
                fill: true,
                pointRadius: pointRadiusArr,
                pointBackgroundColor: pointBgColorArr
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: true,
            plugins: { legend: { display: false } }
        }
    });
}

// 初始化飞行和潮汐功能（直接调用，因为脚本在页面底部加载，DOM已就绪）
initTideFunctionality();
initFlyFunctionality();

// ==================== 飞行功能 ====================

// 初始化飞行功能
function initFlyFunctionality() {
    const flyBtn = document.getElementById('flyBtn');
    const flyPanel = document.getElementById('flyPanel');
    const closeFlyBtn = document.getElementById('closeFlyBtn');
    const flyRouteList = document.getElementById('flyRouteList');
    const stopFlyBtn = document.getElementById('stopFlyBtn');
    const pauseFlyBtn = document.getElementById('pauseFlyBtn');
    const resumeFlyBtn = document.getElementById('resumeFlyBtn');
    const speedControl = document.getElementById('speedControl');

    // 渲染飞行路径列表
    renderFlyRouteList(flyRouteList);

    // 飞行按钮点击
    flyBtn.addEventListener('click', () => {
        if (flyPanel.style.display === 'none') {
            flyPanel.style.display = 'block';
        } else {
            flyPanel.style.display = 'none';
        }
    });

    // 关闭面板
    closeFlyBtn.addEventListener('click', () => {
        flyPanel.style.display = 'none';
    });

    // 停止飞行
    stopFlyBtn.addEventListener('click', () => {
        stopFlight();
    });

    // 暂停飞行
    pauseFlyBtn.addEventListener('click', () => {
        pauseFlight();
    });

    // 继续飞行
    resumeFlyBtn.addEventListener('click', () => {
        resumeFlight();
    });

    // 速度控制按钮
    const speedBtns = document.querySelectorAll('.speed-btn');
    speedBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            const speed = parseFloat(btn.dataset.speed);
            setFlySpeed(speed);
            // 更新按钮状态
            speedBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
        });
    });

    // 视角模式按钮（v1.246：跟随/驾驶舱/自由；v1.247：回看开关）
    const viewBtns = document.querySelectorAll('.view-btn');
    viewBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            setViewMode(btn.dataset.view);
            updateViewBtnActive();
        });
    });
}

// 同步视角/回看按钮高亮状态
function updateViewBtnActive() {
    document.querySelectorAll('.view-btn').forEach(b => {
        const v = b.dataset.view;
        if (v === 'retro') {
            b.classList.toggle('active', flyState.retro);
        } else {
            b.classList.toggle('active', flyState.viewMode === v);
        }
    });
}

// 切换飞行视角模式（v1.246/v1.247）
// follow=跟随（飞机后上方） | cockpit=驾驶舱第一视角 | free=自由查看 | retro=回看开关（仅跟随视角生效）
function setViewMode(mode) {
    if (mode === 'retro') {
        // 回看是跟随视角下的相机方位开关，开启时强制回跟随
        flyState.retro = !flyState.retro;
        if (flyState.retro && flyState.viewMode !== 'follow') {
            flyState.viewMode = 'follow';
        }
        return;
    }
    if (!['follow', 'cockpit', 'free'].includes(mode)) return;
    flyState.viewMode = mode;
    flyState.retro = false; // 切常规视角时取消回看

    if (mode === 'follow' && flyState.active && flyState.planeEntity && !flyState.preFlight) {
        // 立即把相机归位到飞机后上方（下一帧动画循环会持续锁定）
        const pos = flyState.planeEntity.position.getValue(Cesium.JulianDate.now());
        if (pos) {
            const route = flyState.route;
            const cameraRange = route && route.isKML ? 1500 : 600;
            const cameraPitch = Cesium.Math.toRadians(route && route.isKML ? -25 : -15);
            viewer.camera.lookAt(
                pos,
                new Cesium.HeadingPitchRange(flyState.smoothHeading, cameraPitch, cameraRange)
            );
            flyState._lookAtLocked = true;
        }
    } else if (mode !== 'follow' && flyState._lookAtLocked) {
        // 切到驾驶舱/自由：解除锁定，把相机放到飞机当前位置避免视角跳变
        if (flyState.planeEntity) {
            const pos = flyState.planeEntity.position.getValue(Cesium.JulianDate.now());
            if (pos) viewer.camera.setView({ destination: pos });
        }
        resetCameraTransform();
        flyState._lookAtLocked = false;
    }
}

// 设置飞行速度
function setFlySpeed(multiplier) {
    flyState.speedMultiplier = multiplier;
    // 状态栏由 updateFlyStatus 统一刷新（含速度/剩余距离/剩余时间）
    if (flyState.active && flyState.route) {
        updateFlyStatus();
    }
}

// 渲染飞行路径列表
function renderFlyRouteList(container) {
    container.innerHTML = '';
    
    if (flyRoutes.length === 0) {
        // 显示加载状态
        const loadingDiv = document.createElement('div');
        loadingDiv.className = 'fly-route-item';
        loadingDiv.style.textAlign = 'center';
        loadingDiv.style.color = '#999';
        loadingDiv.style.cursor = 'default';
        loadingDiv.innerHTML = `<div class="route-name" style="font-size: 12px;">⏳ 正在加载KML路线...</div>`;
        container.appendChild(loadingDiv);
        return;
    }
    
    flyRoutes.forEach(route => {
        const item = document.createElement('div');
        item.className = 'fly-route-item';
        item.innerHTML = `
            <div class="route-name">${route.name}</div>
            <div class="route-info">${route.description} | 航点: ${route.waypoints.length} | 速度: ${route.speed}m/s</div>
        `;
        item.addEventListener('click', () => {
            startFlight(route);
        });
        container.appendChild(item);
    });
}

// 启动飞行
function startFlight(route) {
    // 如果之前有飞行，先停止
    if (flyState.active || flyState.preFlight) {
        stopFlight();
    }

    flyState.route = route;
    flyState.active = true;

    // 深中通道航线：模型没加载就先加载，否则沿途只有空海面
    if ((route.id === 'shenzhong_cruise' || route.id === 'shenzhong_tunnel') && !shenzhongLoaded) {
        loadShenzhong(null).catch(e => console.warn('深中通道模型加载失败:', e && e.message));
    }

    // 隧道视角：沉管埋在海床以下，必须切到"潜水模式 + 开挖剖切"才能看见（不抢相机）
    if (route.id === 'shenzhong_tunnel') {
        let tries = 0;
        const enableTrench = () => {
            tries++;
            const btn = shenzhongPanel && shenzhongPanel.querySelector('button[data-seabed]');
            if (btn) {
                cycleShenzhongSeabed(btn, { target: 2, skipCamera: true });
                console.log('🛢 隧道视角: 已开启潜水模式 + 开挖剖切');
                return;
            }
            if (tries < 30) setTimeout(enableTrench, 300);
        };
        setTimeout(enableTrench, 300);
    }
    flyState.paused = false;
    flyState.currentSegment = 0;
    flyState.segmentProgress = 0;
    flyState.startTime = performance.now();
    flyState.lastTime = performance.now();
    flyState.speedMultiplier = 1; // 默认正常速度
    flyState.preFlightComplete = false;

    // 计算各段距离和总距离（优化：对于大量航点使用近似计算）
    flyState.segmentDistances = [];
    flyState.totalDistance = 0;
    const isKMLRoute = route.namedPoints && route.namedPoints.length > 0;
    
    if (isKMLRoute) {
        // 对于KML路线，使用近似距离计算（1度约111公里）
        for (let i = 0; i < route.waypoints.length - 1; i++) {
            const wp1 = route.waypoints[i];
            const wp2 = route.waypoints[i + 1];
            const dLon = (wp2.lon - wp1.lon) * 111000 * Math.cos((wp1.lat + wp2.lat) / 2 * Math.PI / 180);
            const dLat = (wp2.lat - wp1.lat) * 111000;
            const dist = Math.sqrt(dLon * dLon + dLat * dLat + Math.pow(wp2.height - wp1.height, 2));
            flyState.segmentDistances.push(dist);
            flyState.totalDistance += dist;
        }
    } else {
        for (let i = 0; i < route.waypoints.length - 1; i++) {
            const wp1 = route.waypoints[i];
            const wp2 = route.waypoints[i + 1];
            const dist = calculateDistance(wp1, wp2);
            flyState.segmentDistances.push(dist);
            flyState.totalDistance += dist;
        }
    }

    // 创建路径线
    createRouteLine(route);

    // 创建航点实体
    createWaypointEntities(route);

    // 创建飞机实体（起点位置）
    createPlaneEntity(route.waypoints[0]);

    // 重置视角模式为跟随 + 平滑航向同步初始切线（v1.246）
    flyState.viewMode = 'follow';
    flyState._lookAtLocked = false;
    flyState.smoothHeading = flyState._currentHeading || 0;
    flyState.retro = false;

    // 已飞轨迹橙线（v1.247 回看配套，初始仅起点）
    const startWp0 = route.waypoints[0];
    const startPos = route.isKML
        ? Cesium.Cartesian3.fromDegrees(startWp0.lon, startWp0.lat, 0)
        : Cesium.Cartesian3.fromDegrees(startWp0.lon, startWp0.lat, startWp0.height);
    flyState._flownPrefix = [startPos];
    flyState._flownSegIdx = 0;
    flyState.flownLineEntity = viewer.entities.add({
        polyline: {
            positions: [startPos],
            width: 5,
            material: Cesium.Color.ORANGE,
            clampToGround: !!route.isKML
        }
    });

    // 显示控制面板
    document.getElementById('stopFlyBtn').style.display = 'block';
    document.getElementById('pauseFlyBtn').style.display = 'block';
    document.getElementById('resumeFlyBtn').style.display = 'none';
    document.getElementById('speedControl').style.display = 'block';
    document.getElementById('viewControl').style.display = 'block';
    // 重置速度按钮状态
    document.querySelectorAll('.speed-btn').forEach(b => b.classList.remove('active'));
    document.querySelector('.speed-btn[data-speed="1"]').classList.add('active');
    // 重置视角/回看按钮状态
    updateViewBtnActive();
    document.getElementById('flyStatus').textContent = `预飞中: ${route.name}`;
    document.body.classList.add('flying');

    // 预飞阶段：从当前视角飞到起点高空（4秒过渡）
    const startWp = route.waypoints[0];
    const preFlightHeight = Math.max(startWp.height + 1000, 3000); // 起点上方1000米，至少3000米
    
    flyState.preFlight = true;
    
    // 显示第一个有名称的航点（预飞完成后显示）
    const firstNamedWp = route.waypoints.find(wp => wp.name);
    
    // 计算飞行时间提示
    const totalSeconds = flyState.totalDistance / (route.speed * flyState.speedMultiplier);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = Math.round(totalSeconds % 60);
    document.getElementById('flyStatus').textContent = 
        `🚀 飞往起点... | 路径总长: ${(flyState.totalDistance/1000).toFixed(1)}km | 预计飞行: ${minutes}分${seconds}秒`;
    
    // 平滑飞到起点高空
    viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(startWp.lon, startWp.lat + 0.02, preFlightHeight),
        orientation: {
            heading: 0,
            pitch: Cesium.Math.toRadians(-30),
            roll: 0
        },
        duration: 4, // 4秒预飞
        complete: () => {
            // 预飞完成
            flyState.preFlight = false;
            flyState.preFlightComplete = true;

            // 初始相机定位按视角模式处理（v1.246）
            if (flyState.viewMode === 'follow') {
                const planePos = Cesium.Cartesian3.fromDegrees(
                    route.waypoints[0].lon,
                    route.waypoints[0].lat,
                    route.waypoints[0].height
                );
                const cameraRange = route.isKML ? 1500 : 600;
                const cameraPitch = Cesium.Math.toRadians(route.isKML ? -25 : -15);
                viewer.camera.lookAt(
                    planePos,
                    new Cesium.HeadingPitchRange(flyState.smoothHeading, cameraPitch, cameraRange)
                );
                flyState._lookAtLocked = true;
            } else {
                // 驾驶舱/自由视角：不锁定相机，由动画循环接管
                resetCameraTransform();
                flyState._lookAtLocked = false;
            }

            // 显示第一个有名称的航点
            if (firstNamedWp) {
                showWaypointLabel(firstNamedWp.name);
            }
            
            document.getElementById('flyStatus').textContent = 
                `✈️ 飞行中: ${route.name} | 总长: ${(flyState.totalDistance/1000).toFixed(1)}km`;
        }
    });

    // 开始动画（预飞阶段也启动，飞机会显示在起点等待）
    animateFlight();
}

// 计算两个航点之间的距离（考虑地球曲率的近似计算）
function calculateDistance(wp1, wp2) {
    const pos1 = Cesium.Cartesian3.fromDegrees(wp1.lon, wp1.lat, wp1.height);
    const pos2 = Cesium.Cartesian3.fromDegrees(wp2.lon, wp2.lat, wp2.height);
    return Cesium.Cartesian3.distance(pos1, pos2);
}

// 创建路径线
function createRouteLine(route) {
    // KML路线贴地显示，其他路线按高度显示
    if (route.isKML) {
        // 贴地路径：只需要经纬度，高度设为0让Cesium贴地
        const positions = route.waypoints.map(wp =>
            Cesium.Cartesian3.fromDegrees(wp.lon, wp.lat, 0)
        );
        flyState.routeLineEntity = viewer.entities.add({
            polyline: {
                positions: positions,
                width: 4,
                material: new Cesium.PolylineGlowMaterialProperty({
                    glowPower: 0.3,
                    color: Cesium.Color.CYAN
                }),
                clampToGround: true
            }
        });
    } else {
        // 普通路线：按飞行高度显示
        const positions = route.waypoints.map(wp =>
            Cesium.Cartesian3.fromDegrees(wp.lon, wp.lat, wp.height)
        );
        flyState.routeLineEntity = viewer.entities.add({
            polyline: {
                positions: positions,
                width: 3,
                material: new Cesium.PolylineGlowMaterialProperty({
                    glowPower: 0.3,
                    color: Cesium.Color.CYAN
                }),
                clampToGround: false
            }
        });
    }
}

// 创建航点实体
function createWaypointEntities(route) {
    // 对于KML路线，waypoints数量可能很大（100+），只为命名点创建实体
    const hasNamedPoints = route.namedPoints && route.namedPoints.length > 0;
    
    if (hasNamedPoints) {
        // KML路线：命名点贴地显示
        flyState.waypointEntities = route.namedPoints.map(np => {
            return viewer.entities.add({
                id: 'named_' + np.originalName,
                position: Cesium.Cartesian3.fromDegrees(np.lon, np.lat, 0),
                point: {
                    pixelSize: 14,
                    color: Cesium.Color.YELLOW,
                    outlineColor: Cesium.Color.WHITE,
                    outlineWidth: 2,
                    heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
                    disableDepthTestDistance: Number.POSITIVE_INFINITY
                },
                label: {
                    text: np.name,
                    font: '14px sans-serif',
                    fillColor: Cesium.Color.WHITE,
                    backgroundColor: Cesium.Color.fromCssColorString('rgba(0,100,200,0.85)'),
                    style: Cesium.LabelStyle.FILL_AND_OUTLINE,
                    outlineWidth: 2,
                    outlineColor: Cesium.Color.BLACK,
                    pixelOffset: new Cesium.Cartesian2(0, -20),
                    show: false,
                    horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
                    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
                    heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
                    disableDepthTestDistance: Number.POSITIVE_INFINITY
                }
            });
        });
    } else {
        // 普通路线：为所有航点创建实体
        flyState.waypointEntities = route.waypoints.map((wp, index) => {
            return viewer.entities.add({
                position: Cesium.Cartesian3.fromDegrees(wp.lon, wp.lat, wp.height),
                point: {
                    pixelSize: 12,
                    color: Cesium.Color.YELLOW,
                    outlineColor: Cesium.Color.WHITE,
                    outlineWidth: 2,
                    heightReference: Cesium.HeightReference.NONE,
                    disableDepthTestDistance: Number.POSITIVE_INFINITY
                },
                label: {
                    text: wp.name,
                    font: '14px sans-serif',
                    fillColor: Cesium.Color.WHITE,
                    backgroundColor: Cesium.Color.fromCssColorString('rgba(0,100,200,0.8)'),
                    style: Cesium.LabelStyle.FILL_AND_OUTLINE,
                    outlineWidth: 2,
                    outlineColor: Cesium.Color.BLACK,
                    pixelOffset: new Cesium.Cartesian2(0, -25),
                    show: false,
                    horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
                    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
                    heightReference: Cesium.HeightReference.NONE,
                    disableDepthTestDistance: Number.POSITIVE_INFINITY
                }
            });
        });
    }
}

// 创建飞机实体（使用带朝向的箭头billboard）
function createPlaneEntity(waypoint) {
    const position = Cesium.Cartesian3.fromDegrees(waypoint.lon, waypoint.lat, waypoint.height);

    // 计算初始航向（使用真实地理方位角，并与路径/曲线切线保持一致）
    let heading = 0;
    if (flyState.route && flyState.route.waypoints.length > 1) {
        heading = getPathHeading(flyState.route, 0);
    }

    // 飞机箭头SVG (三角形指向上方=北方，与Cesium heading 0=北方一致)
    const planeSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">' +
        '<path d="M24 4 L36 34 L24 27 L12 34 Z" fill="#ff4444" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/>' +
        '<path d="M12 34 L36 34" stroke="#ffffff" stroke-width="2"/>' +
        '</svg>';
    
    const planeImage = 'data:image/svg+xml;base64,' + btoa(planeSvg);

    flyState.planeEntity = viewer.entities.add({
        position: position,
        billboard: {
            image: planeImage,
            width: 36,
            height: 36,
            verticalOrigin: Cesium.VerticalOrigin.CENTER,
            heightReference: Cesium.HeightReference.NONE,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            // 使用 rotation 控制朝向（弧度），Cesium heading 0=北，SVG机头朝北
            rotation: heading,
            // alignedAxis=UNIT_Z 让 billboard 在地图平面内旋转
            alignedAxis: Cesium.Cartesian3.UNIT_Z,
            sizeInMeters: false
        }
    });

    // 保存初始航向，updatePlanePosition 中通过 rotation 属性更新
    flyState._currentHeading = heading;
}

// 显示航点标签（闪烁效果）
function showWaypointLabel(name, duration = 2000) {
    const route = flyState.route;
    if (!route) return;

    let entity = null;
    let entityIndex = -1;

    // KML路线：在namedPoints中查找
    if (route.namedPoints && route.namedPoints.length > 0) {
        const npIndex = route.namedPoints.findIndex(np => np.name === name);
        if (npIndex !== -1 && flyState.waypointEntities[npIndex]) {
            entity = flyState.waypointEntities[npIndex];
            entityIndex = npIndex;
            // 标记已触发
            route.namedPoints[npIndex].triggered = true;
        }
    } else {
        // 普通路线：在waypoints中查找
        const index = route.waypoints.findIndex(wp => wp.name === name);
        if (index !== -1 && flyState.waypointEntities[index]) {
            entity = flyState.waypointEntities[index];
            entityIndex = index;
        }
    }

    if (!entity) return;

    // 显示标签
    entity.label.show = true;
    entity.label.font = 'bold 18px sans-serif';
    entity.label.fillColor = Cesium.Color.YELLOW;
    entity.label.scale = 1.5;

    // 重置标签样式
    setTimeout(() => {
        if (entity && entity.label) {
            entity.label.font = '14px sans-serif';
            entity.label.fillColor = Cesium.Color.WHITE;
            entity.label.scale = 1.0;
        }
    }, duration);

    // 节点闪烁动画 - 使用多个脉冲
    let pulseCount = 0;
    const pulseInterval = setInterval(() => {
        if (!flyState.active) {
            clearInterval(pulseInterval);
            return;
        }
        entity.point.pixelSize = 16 + pulseCount * 4;
        entity.point.color = Cesium.Color.RED;
        setTimeout(() => {
            if (entity && entity.point) {
                entity.point.pixelSize = 14;
                entity.point.color = Cesium.Color.YELLOW;
            }
        }, 150);
        pulseCount++;
        if (pulseCount >= 3) {
            clearInterval(pulseInterval);
        }
    }, 300);
}

// 飞行动画循环
function animateFlight() {
    const now = performance.now();

    // 预飞阶段或暂停状态：只刷新时钟不推进，防止恢复瞬间 deltaTime 巨大导致飞机瞬移（回闪根因）
    if (flyState.preFlight || flyState.paused) {
        flyState.lastTime = now;
        flyState.rafId = requestAnimationFrame(animateFlight);
        return;
    }

    // 非飞行状态，停止动画
    if (!flyState.active && !flyState.preFlight) {
        return;
    }

    // deltaTime 上限 0.1s：标签页切回/卡顿后不会大步跳变
    const deltaTime = Math.min((now - flyState.lastTime) / 1000, 0.1);
    flyState.lastTime = now;

    const route = flyState.route;
    const currentSpeed = route.speed * flyState.speedMultiplier; // 应用速度倍率
    const segmentDistance = flyState.segmentDistances[flyState.currentSegment];

    // 计算当前段的进度
    if (segmentDistance > 0) {
        flyState.segmentProgress += (currentSpeed * deltaTime) / segmentDistance;
    } else {
        flyState.segmentProgress = 1;
    }

    // 如果完成当前段
    if (flyState.segmentProgress >= 1) {
        flyState.segmentProgress = 1;

        // 检查下一个航点是否有命名点
        const nextIndex = flyState.currentSegment + 1;
        if (nextIndex < route.waypoints.length) {
            const nextWp = route.waypoints[nextIndex];
            if (nextWp.name) {
                showWaypointLabel(nextWp.name);
            }
        }

        // 移动到下一段
        flyState.currentSegment++;
        flyState.segmentProgress = 0;

        // 如果完成所有段
        if (flyState.currentSegment >= route.waypoints.length - 1) {
            finishFlight();
            return;
        }
    }

    // 更新飞机位置（传入 deltaTime 用于航向帧率无关平滑）
    updatePlanePosition(deltaTime);

    // 更新状态显示
    updateFlyStatus();

    flyState.rafId = requestAnimationFrame(animateFlight);
}

// 计算路径在某个全局进度位置的切线航向角
// pointMode：段内线性直飞 → 返回该段恒定方位角（稳定的关键）
// 沿线模式：向心 Catmull-Rom 数值导数，与 updatePlanePosition 完全同一条曲线
function getPathHeading(route, globalProgress) {
    const waypoints = route.waypoints;
    const n = waypoints.length;
    if (n < 2) return 0;

    const idx = Math.min(Math.floor(globalProgress), n - 2);
    const u = Math.max(0, Math.min(1, globalProgress - idx));
    const p1 = waypoints[idx];
    const p2 = waypoints[idx + 1];

    // pointMode：段内直线，方位角恒定（段间跳变由 smoothHeading 平滑过渡）
    if (route.pointMode) {
        const dLon = (p2.lon - p1.lon) * Math.cos(p1.lat * Math.PI / 180);
        const dLat = p2.lat - p1.lat;
        if (dLon === 0 && dLat === 0) return flyState.smoothHeading || 0;
        return Math.atan2(dLon, dLat);
    }

    // 沿线模式：在局部四点上做 Catmull-Rom 数值导数，保持与 updatePlanePosition 完全一致
    const p0 = waypoints[Math.max(0, idx - 1)];
    const p3 = waypoints[Math.min(n - 1, idx + 2)];
    const knots = crKnots(p0, p1, p2, p3);

    const eps = 0.02;
    const uA = Math.max(0, u - eps), uB = Math.min(1, u + eps);
    const lonA = crEval(knots, p0.lon, p1.lon, p2.lon, p3.lon, uA);
    const lonB = crEval(knots, p0.lon, p1.lon, p2.lon, p3.lon, uB);
    const latA = crEval(knots, p0.lat, p1.lat, p2.lat, p3.lat, uA);
    const latB = crEval(knots, p0.lat, p1.lat, p2.lat, p3.lat, uB);
    const dLon = (lonB - lonA) / (uB - uA);
    const dLat = (latB - latA) / (uB - uA);
    if (dLon === 0 && dLat === 0) return flyState.smoothHeading || 0;

    const curLat = crEval(knots, p0.lat, p1.lat, p2.lat, p3.lat, u);
    const east = dLon * Math.cos(curLat * Math.PI / 180);
    return Math.atan2(east, dLat);
}

// 计算路径在某个全局进度位置的俯仰角
function getPathPitch(route, globalProgress) {
    const waypoints = route.waypoints;
    const n = waypoints.length;
    if (n < 2) return 0;

    const idx = Math.min(Math.floor(globalProgress), n - 2);
    const beforeIdx = Math.max(0, idx - 1);
    const afterIdx = Math.min(n - 1, idx + 1);

    const p1 = waypoints[beforeIdx];
    const p2 = waypoints[afterIdx];
    const dLat = (p2.lat - p1.lat) * 111000;
    const dLonM = (p2.lon - p1.lon) * 111000 * Math.cos((p1.lat + p2.lat) / 2 * Math.PI / 180);
    const dH = p2.height - p1.height;
    const horiz = Math.sqrt(dLonM * dLonM + dLat * dLat);
    return Math.atan2(dH, horiz || 1);
}

// 更新飞机位置和朝向（Catmull-Rom 曲线插值 + 航向最短路径平滑 + 三视角相机）
function updatePlanePosition(deltaTime) {
    const route = flyState.route;
    const segIdx = flyState.currentSegment;
    const wp1 = route.waypoints[segIdx];
    const wp2 = route.waypoints[segIdx + 1];
    const t = flyState.segmentProgress;

    // —— 位置插值 ——
    // pointMode（按关键点飞行 v1.249）：线性插值精确过点，段间长直线航向恒定 → 最平稳
    // 沿线模式：向心 Catmull-Rom 曲线（v1.248：消除点距不均导致的过冲摇摆）
    const wp0 = route.waypoints[Math.max(0, segIdx - 1)];
    const wp3 = route.waypoints[Math.min(route.waypoints.length - 1, segIdx + 2)];
    let lon, lat, height;
    if (route.pointMode) {
        lon = wp1.lon + (wp2.lon - wp1.lon) * t;
        lat = wp1.lat + (wp2.lat - wp1.lat) * t;
        height = wp1.height + (wp2.height - wp1.height) * t;
    } else {
        const knots = crKnots(wp0, wp1, wp2, wp3);
        lon = crEval(knots, wp0.lon, wp1.lon, wp2.lon, wp3.lon, t);
        lat = crEval(knots, wp0.lat, wp1.lat, wp2.lat, wp3.lat, t);
        height = crEval(knots, wp0.height, wp1.height, wp2.height, wp3.height, t);
    }

    const newPosition = Cesium.Cartesian3.fromDegrees(lon, lat, height);
    flyState.planeEntity.position = newPosition;

    // 使用全局路径切线方向计算航向，并做无抖动平滑（避免段切换时航向突变）
    const globalProgress = segIdx + t;
    const targetHeading = getPathHeading(route, globalProgress);
    const alpha = 1 - Math.exp(-(deltaTime || 0.016) * 4);
    flyState.smoothHeading = lerpAngle(flyState.smoothHeading, targetHeading, alpha);
    const heading = flyState.smoothHeading;

    // 更新飞机朝向：使用 billboard.rotation 控制方向（弧度）
    if (flyState.planeEntity && flyState.planeEntity.billboard) {
        flyState.planeEntity.billboard.rotation = heading;
    }
    flyState._currentHeading = heading;

    flyState._currentHeading = heading;

    // —— 三视角相机 ——
    if (flyState.viewMode === 'follow') {
        // 跟随视角：飞机后上方，用平滑航向避免相机猛甩；lookAt 允许用户拖动微调角度
        let cameraRange = route.isKML ? 1500 : 600;
        let cameraPitch = Cesium.Math.toRadians(route.isKML ? -25 : -15);
        let lookHeading = heading;
        if (flyState.retro) {
            // 回看（v1.247）：相机移到机头前方，朝后看飞机与已飞橙线轨迹
            lookHeading = normAngle(heading + Math.PI);
            cameraPitch = Cesium.Math.toRadians(-12);
            cameraRange = route.isKML ? 2500 : 900;
        }
        viewer.camera.lookAt(
            newPosition,
            new Cesium.HeadingPitchRange(lookHeading, cameraPitch, cameraRange)
        );
        flyState._lookAtLocked = true;
    } else if (flyState.viewMode === 'cockpit') {
        // 驾驶舱第一视角：相机即飞机，沿机头方向前视（解除 lookAt 锁定后 setView）
        if (flyState._lookAtLocked) {
            resetCameraTransform();
            flyState._lookAtLocked = false;
        }
        viewer.camera.setView({
            destination: newPosition,
            orientation: {
                heading: heading,
                pitch: Cesium.Math.toRadians(-8),
                roll: 0
            }
        });
    } else {
        // 自由视角：不干预相机，用户自由拖动缩放查看飞行
        if (flyState._lookAtLocked) {
            resetCameraTransform();
            flyState._lookAtLocked = false;
        }
    }

    // —— 已飞轨迹橙线实时延长（v1.247 回看配套）——
    if (flyState.flownLineEntity) {
        // 段索引前进时，把整航点追加进前缀缓存（避免每帧全量重建）
        if (flyState._flownSegIdx !== segIdx) {
            for (let i = flyState._flownSegIdx + 1; i <= segIdx; i++) {
                const wp = route.waypoints[i];
                flyState._flownPrefix.push(route.isKML
                    ? Cesium.Cartesian3.fromDegrees(wp.lon, wp.lat, 0)
                    : Cesium.Cartesian3.fromDegrees(wp.lon, wp.lat, wp.height));
            }
            flyState._flownSegIdx = segIdx;
        }
        flyState.flownLineEntity.polyline.positions =
            flyState._flownPrefix.concat(newPosition);
    }
}

// 更新相机跟随（使用 trackedEntity 自动跟随，不需要每帧设置）
function updateCameraFollow() {
    // 使用 trackedEntity 时，Cesium 自动处理相机跟随
    // 这里不需要额外操作，留空以避免性能问题
    // 如果需要，可以添加平滑的视角过渡
}

// 更新飞行状态显示（v1.246：进度按距离加权 + 速度/剩余距离/剩余时间 HUD）
function updateFlyStatus() {
    const route = flyState.route;
    const segIdx = flyState.currentSegment;
    const segDists = flyState.segmentDistances;

    // 已飞距离 = 前面整段之和 + 当前段部分（按距离加权，比按段数平均准确）
    let flown = 0;
    for (let i = 0; i < segIdx && i < segDists.length; i++) flown += segDists[i];
    if (segIdx < segDists.length) flown += segDists[segIdx] * flyState.segmentProgress;
    const remainDist = Math.max(0, flyState.totalDistance - flown);
    const progressPct = flyState.totalDistance > 0 ? (flown / flyState.totalDistance * 100) : 0;

    // 当前速度与剩余时间
    const speedNow = route.speed * flyState.speedMultiplier;
    const remainSec = speedNow > 0 ? remainDist / speedNow : 0;
    const rMin = Math.floor(remainSec / 60);
    const rSec = Math.round(remainSec % 60);

    const currentWp = route.waypoints[segIdx];

    // 计算当前高度（线性插值）
    let currentHeight = 0;
    let currentGroundHeight = 0;
    if (segIdx < route.waypoints.length - 1) {
        const wp1 = route.waypoints[segIdx];
        const wp2 = route.waypoints[segIdx + 1];
        currentHeight = Math.round(wp1.height + (wp2.height - wp1.height) * flyState.segmentProgress);
        if (route.isKML && wp1.groundHeight !== undefined) {
            currentGroundHeight = Math.round(wp1.groundHeight + (wp2.groundHeight - wp1.groundHeight) * flyState.segmentProgress);
        }
    } else {
        currentHeight = Math.round(currentWp.height);
        if (route.isKML && currentWp.groundHeight !== undefined) {
            currentGroundHeight = Math.round(currentWp.groundHeight);
        }
    }

    // 查找最近的命名点
    let currentNamedPoint = '';
    if (route.namedPoints && route.namedPoints.length > 0) {
        for (const np of route.namedPoints) {
            if (segIdx >= np.segmentIndex - 2 && segIdx <= np.segmentIndex + 2) {
                currentNamedPoint = np.name;
                break;
            }
        }
    }

    // KML路线显示地形高度+飞行高度
    let heightText;
    if (route.isKML && currentGroundHeight > 0) {
        heightText = `地形:${currentGroundHeight}m 飞行:${currentHeight}m`;
    } else {
        heightText = `高度:${currentHeight}m`;
    }

    const remainText = rMin > 0 ? `${rMin}分${rSec}秒` : `${rSec}秒`;
    if (currentNamedPoint) {
        document.getElementById('flyStatus').textContent =
            `进度: ${progressPct.toFixed(0)}% | ${Math.round(speedNow * 3.6)}km/h | 剩余${(remainDist/1000).toFixed(1)}km/${remainText} | ${heightText} | 📍 ${currentNamedPoint}`;
    } else {
        document.getElementById('flyStatus').textContent =
            `进度: ${progressPct.toFixed(0)}% | ${Math.round(speedNow * 3.6)}km/h | 剩余${(remainDist/1000).toFixed(1)}km/${remainText} | ${heightText}`;
    }
}

// 暂停飞行
function pauseFlight() {
    if (!flyState.active) return;
    flyState.paused = true;
    document.getElementById('pauseFlyBtn').style.display = 'none';
    document.getElementById('resumeFlyBtn').style.display = 'block';
    document.getElementById('flyStatus').textContent += ' (已暂停)';
}

// 继续飞行
function resumeFlight() {
    if (!flyState.active || !flyState.paused) return;
    flyState.paused = false;
    flyState.lastTime = performance.now();
    document.getElementById('pauseFlyBtn').style.display = 'block';
    document.getElementById('resumeFlyBtn').style.display = 'none';
}

// 停止飞行
function stopFlight() {
    if (flyState.rafId) {
        cancelAnimationFrame(flyState.rafId);
        flyState.rafId = null;
    }

    // 取消相机跟踪
    viewer.trackedEntity = null;
    resetCameraTransform(); // 解除 lookAt 锁定（v1.248 兼容旧版 Cesium）
    flyState._lookAtLocked = false;
    if (flyState.planeEntity) {
        viewer.entities.remove(flyState.planeEntity);
        flyState.planeEntity = null;
    }
    if (flyState.routeLineEntity) {
        viewer.entities.remove(flyState.routeLineEntity);
        flyState.routeLineEntity = null;
    }
    if (flyState.flownLineEntity) {
        viewer.entities.remove(flyState.flownLineEntity);
        flyState.flownLineEntity = null;
    }
    flyState._flownPrefix = [];
    flyState._flownSegIdx = 0;
    flyState.waypointEntities.forEach(e => viewer.entities.remove(e));
    flyState.waypointEntities = [];

    // 重置状态
    flyState.active = false;
    flyState.preFlight = false;
    flyState.preFlightComplete = false;
    flyState.paused = false;
    flyState.route = null;
    flyState.currentSegment = 0;
    flyState.segmentProgress = 0;
    flyState.viewMode = 'follow';
    flyState.retro = false;

    // 隐藏控制面板
    document.getElementById('stopFlyBtn').style.display = 'none';
    document.getElementById('pauseFlyBtn').style.display = 'none';
    document.getElementById('resumeFlyBtn').style.display = 'none';
    document.getElementById('speedControl').style.display = 'none';
    document.getElementById('viewControl').style.display = 'none';
    document.getElementById('flyStatus').textContent = '';
    document.body.classList.remove('flying');
}

// 完成飞行
function finishFlight() {
    flyState.active = false;
    if (flyState.rafId) {
        cancelAnimationFrame(flyState.rafId);
        flyState.rafId = null;
    }

    // 解除相机锁定，停留在终点上空，由用户自由浏览（v1.246：不再强制拉回初始位置）
    resetCameraTransform();
    flyState._lookAtLocked = false;
    flyState.retro = false;
    document.getElementById('stopFlyBtn').style.display = 'none';
    document.getElementById('pauseFlyBtn').style.display = 'none';
    document.getElementById('resumeFlyBtn').style.display = 'none';
    document.getElementById('speedControl').style.display = 'none';
    document.getElementById('viewControl').style.display = 'none';
    const routeName = flyState.route ? flyState.route.name : '';
    document.getElementById('flyStatus').textContent =
        `✅ 飞行完成: ${routeName}（3秒后清理画面，可自由浏览）`;
    document.body.classList.remove('flying');

    // 3秒后清除实体（视角保持当前位置，不拉回初始位置）
    setTimeout(() => {
        if (flyState.planeEntity) viewer.entities.remove(flyState.planeEntity);
        if (flyState.routeLineEntity) viewer.entities.remove(flyState.routeLineEntity);
        if (flyState.flownLineEntity) viewer.entities.remove(flyState.flownLineEntity);
        flyState.waypointEntities.forEach(e => viewer.entities.remove(e));
        flyState.planeEntity = null;
        flyState.routeLineEntity = null;
        flyState.flownLineEntity = null;
        flyState._flownPrefix = [];
        flyState._flownSegIdx = 0;
        flyState.waypointEntities = [];
        flyState.route = null;
        document.getElementById('flyStatus').textContent = '';
    }, 3000);
}

// ==================== KML飞行路径解析 ====================

// 解析KML文件
async function parseKMLFile() {
    if (kmlLoadAttempted) return kmlRoute;
    kmlLoadAttempted = true;
    
    try {
        const response = await fetch('data/JILONG20260826.kml', { cache: 'no-cache' });
        if (!response.ok) throw new Error('无法加载KML文件');
        const kmlText = await response.text();
        
        const parser = new DOMParser();
        const xml = parser.parseFromString(kmlText, 'text/xml');
        
        // 解析所有 Placemark
        const allPlacemarks = xml.getElementsByTagName('Placemark');
        const pointPlacemarks = [];
        let linePlacemark = null;
        
        for (let i = 0; i < allPlacemarks.length; i++) {
            const pm = allPlacemarks[i];
            
            // 获取 Placemark 的直接子元素 name
            const nameEl = pm.children[0];
            const pmName = nameEl ? nameEl.textContent.trim() : '';
            
            // 从 ExtendedData 中获取属性
            const extData = pm.getElementsByTagName('ExtendedData')[0];
            let type = '';
            let displayName = pmName;
            
            if (extData) {
                const dataEls = extData.getElementsByTagName('Data');
                for (let j = 0; j < dataEls.length; j++) {
                    const dataEl = dataEls[j];
                    const attrName = dataEl.getAttribute('name');
                    const valueEl = dataEl.getElementsByTagName('value')[0];
                    const value = valueEl ? valueEl.textContent.trim() : '';
                    
                    if (attrName === 'type') type = value;
                    if (attrName === '名称') displayName = value;
                }
            }
            
            // 判断是点还是线
            const hasPoint = pm.getElementsByTagName('Point').length > 0;
            const hasLineString = pm.getElementsByTagName('LineString').length > 0;
            
            if (hasPoint && type === 'Point') {
                const coordsEl = pm.getElementsByTagName('coordinates')[0];
                const coords = coordsEl ? coordsEl.textContent.trim() : '';
                if (coords) {
                    const parts = coords.split(',').map(Number);
                    pointPlacemarks.push({
                        name: displayName,
                        lon: parts[0],
                        lat: parts[1],
                        originalName: pmName
                    });
                }
            } else if (hasLineString && type === 'LineString') {
                const coordsEl = pm.getElementsByTagName('coordinates')[0];
                const coordsText = coordsEl ? coordsEl.textContent.trim() : '';
                if (coordsText) {
                    const lineCoords = coordsText.split(/\s+/).map(pair => {
                        const parts = pair.split(',').map(Number);
                        return { lon: parts[0], lat: parts[1] };
                    });
                    linePlacemark = { coords: lineCoords, name: displayName };
                }
            }
        }
        
        if (!linePlacemark || linePlacemark.coords.length === 0) {
            throw new Error('KML中未找到有效的路径线');
        }
        
        // 简化路径点（抽稀处理，避免渲染错误）
        // 原始点太多（100+），需要简化到合理数量
        const SIMPLIFY_DISTANCE = 0.0005; // 经纬度差阈值（约50米）
        const simplifiedCoords = simplifyLine(linePlacemark.coords, SIMPLIFY_DISTANCE);
        console.log(`路径简化: ${linePlacemark.coords.length} → ${simplifiedCoords.length} 个点`);
        
        // 使用简化后的坐标
        linePlacemark.coords = simplifiedCoords;
        
        // 采样地形高度：为每个路径点获取实际地形高度
        const cartographics = linePlacemark.coords.map(c => 
            Cesium.Cartographic.fromDegrees(c.lon, c.lat)
        );
        
        let terrainHeights = null;
        const terrainProvider = viewer.globe ? viewer.globe.terrainProvider : viewer.terrainProvider;
        
        try {
            // Cesium 1.233: 确保availability已就绪后再采样
            if (terrainProvider && terrainProvider.availability) {
                // 使用 Cesium.sampleTerrainMostDetailed（全局函数）
                if (typeof Cesium.sampleTerrainMostDetailed === 'function') {
                    const sampled = await Cesium.sampleTerrainMostDetailed(
                        terrainProvider, 
                        cartographics
                    );
                    terrainHeights = sampled.map(h => h.height);
                    console.log(`✅ 地形采样成功: ${terrainHeights.length}个点`);
                }
            }
        } catch (err) {
            // 静默降级，不需要警告
            console.log('地形采样降级使用估算值');
        }
        
        // 如果采样失败或不支持，使用估算高度（吉隆沟从5000m→1800m）
        if (!terrainHeights || terrainHeights.length === 0) {
            terrainHeights = cartographics.map((_, i) => {
                const t = i / (cartographics.length - 1);
                return 5000 + (1800 - 5000) * t;
            });
            console.log('📏 使用估算高度: 起点5000m → 终点1800m（线性过渡）');
        }
        
        // 构建航点：地形高度 + 飞行偏移
        const lineWaypoints = linePlacemark.coords.map((c, i) => {
            const terrainHeight = terrainHeights[i] || 3000;
            const flightHeight = terrainHeight + FLIGHT_OFFSET; // 离地200米
            return {
                lon: c.lon,
                lat: c.lat,
                height: flightHeight,
                groundHeight: terrainHeight, // 保存地形高度用于显示
                name: '',
                index: i
            };
        });
        
        // 建立点到线段的映射关系
        const namedPoints = pointPlacemarks.map(pp => {
            let minDist = Infinity;
            let segmentIdx = 0;
            for (let i = 0; i < lineWaypoints.length - 1; i++) {
                const wp1 = lineWaypoints[i];
                const wp2 = lineWaypoints[i + 1];
                const dist = pointToSegmentDistance(pp.lon, pp.lat, wp1, wp2);
                if (dist < minDist) {
                    minDist = dist;
                    segmentIdx = i;
                }
            }
            return {
                ...pp,
                segmentIndex: segmentIdx,
                triggered: false
            };
        });

        // 为命名点采样地形高度（v1.249 按点飞行模式使用）
        try {
            if (namedPoints.length && typeof Cesium.sampleTerrainMostDetailed === 'function' && terrainProvider) {
                const npCarto = namedPoints.map(np => Cesium.Cartographic.fromDegrees(np.lon, np.lat));
                const sampledNp = await Cesium.sampleTerrainMostDetailed(terrainProvider, npCarto);
                namedPoints.forEach((np, i) => { np.groundHeight = sampledNp[i].height; });
                console.log(`✅ 命名点地形采样成功: ${sampledNp.length}个点`);
            }
        } catch (err) {
            console.log('命名点地形采样降级，使用邻近线段高度');
        }
        // 降级：未采样成功的点沿用其投影线段航点的地形高度
        namedPoints.forEach(np => {
            if (np.groundHeight === undefined && np.segmentIndex < lineWaypoints.length) {
                np.groundHeight = lineWaypoints[np.segmentIndex].groundHeight;
            }
        });
        
        // 设置路径点的名称（仅在命名点所在位置标记）
        namedPoints.forEach(np => {
            if (np.segmentIndex < lineWaypoints.length) {
                lineWaypoints[np.segmentIndex].name = np.name;
                lineWaypoints[np.segmentIndex].namedPoint = true;
            }
        });
        
        kmlRoute = {
            id: 'kml_route',
            name: '🏔️ 吉隆沟泥石流路径',
            description: `KML导入路径 · 约20公里 · 离地${FLIGHT_OFFSET}m飞行`,
            speed: 50, // 约50m/s ≈ 180km/h，模拟泥石流冲击速度
            waypoints: lineWaypoints,
            namedPoints: namedPoints,
            isKML: true
        };
        
        return kmlRoute;
    } catch (error) {
        console.error('KML解析失败:', error);
        return null;
    }
}

// 计算点到线段的距离（使用经纬度近似）
function pointToSegmentDistance(plon, plat, wp1, wp2) {
    const dx = wp2.lon - wp1.lon;
    const dy = wp2.lat - wp1.lat;
    if (dx === 0 && dy === 0) {
        const dlon = plon - wp1.lon;
        const dlat = plat - wp1.lat;
        return Math.sqrt(dlon * dlon + dlat * dlat);
    }
    
    let t = ((plon - wp1.lon) * dx + (plat - wp1.lat) * dy) / (dx * dx + dy * dy);
    t = Math.max(0, Math.min(1, t));
    
    const projLon = wp1.lon + t * dx;
    const projLat = wp1.lat + t * dy;
    
    const dlon = plon - projLon;
    const dlat = plat - projLat;
    return Math.sqrt(dlon * dlon + dlat * dlat);
}

// 简化线函数（距离阈值法）
function simplifyLine(coords, minDistance) {
    if (coords.length <= 2) return coords;
    
    const result = [coords[0]];
    
    for (let i = 1; i < coords.length; i++) {
        const last = result[result.length - 1];
        const curr = coords[i];
        const dx = curr.lon - last.lon;
        const dy = curr.lat - last.lat;
        const dist = Math.sqrt(dx * dx + dy * dy);
        
        // 保留距离大于阈值的点，或强制保留首尾点
        if (dist >= minDistance || i === coords.length - 1) {
            result.push(curr);
        }
    }
    
    // 确保至少有2个点
    if (result.length < 2) {
        result.push(coords[coords.length - 1]);
    }
    
    return result;
}

// 构造"智能航迹"路线（v1.26）——水平/垂直解耦：
//   水平：按"点夹角+距离"从 KML 线中智能提取拐点（转角累计≥阈值才保留，段间直线走廊→航向恒定不摇摆）
//   垂直：拐点间每~300m 采样地形高度（高度剖面贴地→与地形匹配）
// 飞行插值用线性（pointMode）：直线段航向恒定，只在地形真拐弯处平滑转向
function llDistM(a, b) {
    const dLon = (b.lon - a.lon) * 111000 * Math.cos(a.lat * Math.PI / 180);
    const dLat = (b.lat - a.lat) * 111000;
    return Math.sqrt(dLon * dLon + dLat * dLat);
}
function llBearing(a, b) {
    return Math.atan2((b.lon - a.lon) * Math.cos(a.lat * Math.PI / 180), b.lat - a.lat);
}
function angleDiffRad(a, b) {
    let d = b - a;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    return Math.abs(d);
}
// 拐点提取：转角累计≥angleThresholdDeg 且距上个保留点≥minDistM 才保留；距上个保留点≥maxDistM 强制保留（防长直线穿山）
// forceIdx：强制保留的原始索引（命名关键点），首尾点必保留
function extractTurningPoints(waypoints, angleThresholdDeg, minDistM, maxDistM, forceIdx) {
    const keep = new Set([0, waypoints.length - 1]);
    (forceIdx || []).forEach(i => { if (i > 0 && i < waypoints.length - 1) keep.add(i); });

    let lastKept = 0;
    let accAngle = 0;
    const threshold = angleThresholdDeg * Math.PI / 180;
    for (let i = 1; i < waypoints.length - 1; i++) {
        const b = waypoints[i];
        const c = waypoints[i + 1];
        if (llDistM(b, c) < 1) continue; // 跳过重叠点

        // 累计转角：上个保留点→当前点 与 当前点→下一点 的方位角差
        accAngle += angleDiffRad(llBearing(waypoints[lastKept], b), llBearing(b, c));
        const distFromLast = llDistM(waypoints[lastKept], b);

        if ((accAngle >= threshold && distFromLast >= minDistM) || distFromLast >= maxDistM) {
            keep.add(i);
            lastKept = i;
            accAngle = 0;
        }
    }
    return Array.from(keep).sort((x, y) => x - y);
}

async function buildSmartRoute() {
    if (!kmlRoute || !kmlRoute.waypoints || kmlRoute.waypoints.length < 3) return null;
    const wps = kmlRoute.waypoints;

    // 1) 智能提取拐点（命名点强制保留）
    const forceIdx = (kmlRoute.namedPoints || []).map(np => np.segmentIndex).filter(i => i < wps.length);
    const idxList = extractTurningPoints(wps, 25, 200, 2000, forceIdx);

    // 2) 拐点间按 ~300m 细分水平点（高度采样网格）
    const SUB_STEP = 300;
    const rawPts = [];
    const keyWpIdx = []; // 拐点（原idxList顺序）在新 rawPts 中的索引
    for (let k = 0; k < idxList.length - 1; k++) {
        const a = wps[idxList[k]];
        const b = wps[idxList[k + 1]];
        keyWpIdx.push(rawPts.length);
        rawPts.push({ lon: a.lon, lat: a.lat });
        const segLen = llDistM(a, b);
        const nSub = Math.max(1, Math.round(segLen / SUB_STEP));
        for (let s = 1; s < nSub; s++) {
            rawPts.push({
                lon: a.lon + (b.lon - a.lon) * s / nSub,
                lat: a.lat + (b.lat - a.lat) * s / nSub
            });
        }
    }
    const lastIdx = idxList[idxList.length - 1];
    keyWpIdx.push(rawPts.length);
    rawPts.push({ lon: wps[lastIdx].lon, lat: wps[lastIdx].lat });

    // 3) 全点贴地采样地形高度（一次批量）
    const waypoints = rawPts.map(p => ({
        lon: p.lon, lat: p.lat,
        groundHeight: 0, height: 0,
        name: '', index: 0
    }));
    try {
        const carto = waypoints.map(w => Cesium.Cartographic.fromDegrees(w.lon, w.lat));
        const terrainProvider = viewer.globe ? viewer.globe.terrainProvider : viewer.terrainProvider;
        const sampled = await Cesium.sampleTerrainMostDetailed(terrainProvider, carto);
        waypoints.forEach((w, i) => {
            w.groundHeight = sampled[i].height;
            w.height = w.groundHeight + FLIGHT_OFFSET;
        });
    } catch (e) {
        console.log('智能航迹地形采样失败：', e);
        return null;
    }

    // 4) 命名关键点映射到新航点索引（HUD 提示 + 航点标记复用）
    const namedPoints = (kmlRoute.namedPoints || []).map(np => {
        const orig = np.segmentIndex;
        let nearest = 0, best = Infinity;
        keyWpIdx.forEach((wi, k) => {
            const d = Math.abs(idxList[k] - orig);
            if (d < best) { best = d; nearest = k; }
        });
        const wpIdx = keyWpIdx[nearest];
        if (wpIdx < waypoints.length) {
            waypoints[wpIdx].name = np.name || waypoints[wpIdx].name;
        }
        return {
            name: np.name,
            lon: wps[orig] ? wps[orig].lon : np.lon,
            lat: wps[orig] ? wps[orig].lat : np.lat,
            originalName: np.originalName,
            segmentIndex: wpIdx,
            triggered: false
        };
    });

    // 估算里程
    let totalKm = 0;
    for (let i = 0; i < waypoints.length - 1; i++) totalKm += llDistM(waypoints[i], waypoints[i + 1]);
    totalKm = Math.round(totalKm / 100) / 10;

    return {
        id: 'kml_smart_route',
        name: '🧭 吉隆沟智能航迹',
        description: `智能提取${idxList.length}个地形拐点（${waypoints.length}个贴地航点·约${totalKm}公里）· 直线走廊+贴地高度 · 平稳`,
        speed: 50,
        waypoints: waypoints.map((w, i) => ({ ...w, index: i })),
        namedPoints,
        isKML: true,     // 贴地渲染与 KML 相机参数
        pointMode: true  // 线性插值：直线段航向恒定
    };
}

// 构造"按关键点飞行"路线（v1.249）
// 用 KML 中的命名关键点（如6个）做点对点直飞：段间长直线、航向恒定，只过点时平滑转向，彻底避免沿线插值的摇摆
function buildPointRoute() {
    if (!kmlRoute || !kmlRoute.namedPoints || kmlRoute.namedPoints.length < 2) return null;

    const waypoints = kmlRoute.namedPoints.map((np, i) => ({
        lon: np.lon,
        lat: np.lat,
        height: (np.groundHeight !== undefined ? np.groundHeight : 0) + FLIGHT_OFFSET,
        groundHeight: np.groundHeight,
        name: np.name || '',
        index: i
    }));

    // 估算总里程用于描述
    let totalKm = 0;
    for (let i = 0; i < waypoints.length - 1; i++) {
        const dLon = (waypoints[i + 1].lon - waypoints[i].lon) * 111000 * Math.cos(waypoints[i].lat * Math.PI / 180);
        const dLat = (waypoints[i + 1].lat - waypoints[i].lat) * 111000;
        totalKm += Math.sqrt(dLon * dLon + dLat * dLat);
    }
    totalKm = Math.round(totalKm / 100) / 10;

    return {
        id: 'kml_point_route',
        name: '📍 吉隆沟关键点飞行',
        description: `按KML关键点直飞（${waypoints.length}个点·约${totalKm}公里）· 点间直线 · 最平稳`,
        speed: 50,
        waypoints,
        // 关键点即航点：namedPoints 供 HUD 提示与航点标记，segmentIndex=航点索引
        namedPoints: kmlRoute.namedPoints.map((np, i) => ({
            name: np.name,
            lon: np.lon,
            lat: np.lat,
            originalName: np.originalName,
            segmentIndex: i,
            triggered: false
        })),
        isKML: true,     // 沿用贴地渲染与 KML 相机参数
        pointMode: true  // 线性插值直飞标志（updatePlanePosition/getCurveHeading 分支）
    };
}

// ==================== 深中通道内置航线 ====================
// 航点 [经度, 纬度, 绝对高程(m), 名称]，不做贴地处理（海面本来就是平的）。
// 高度取值：主塔段抬到 360m 越过 275m 主塔；沉管隧道段降到 110m 贴海掠飞。
const SHENZHONG_FLIGHT_WAYPOINTS = [
    [113.6170, 22.5515, 320, '西侧进近'],
    [113.6231, 22.5538, 300, '横门东水道桥'],
    [113.6481, 22.5588, 280, '浅滩区非通航孔桥'],
    [113.6673, 22.5531, 270, '浅滩区非通航孔桥（东）'],
    [113.6878, 22.5463, 280, '西泄洪区'],
    [113.7097, 22.5501, 320, '伶仃洋大桥西引桥'],
    [113.7204, 22.5534, 360, '伶仃洋大桥主塔'],
    [113.7362, 22.5585, 360, '伶仃洋大桥东塔'],
    [113.7555, 22.5672, 240, '岛桥结合部'],
    [113.7644, 22.5727, 150, '西人工岛'],
    [113.7720, 22.5774, 120, '沉管隧道西口'],
    [113.7900, 22.5878, 110, '沉管隧道中段'],
    [113.8080, 22.5981, 110, '沉管隧道东段'],
    [113.8150, 22.6021, 130, '沉管隧道东口'],
    [113.8170, 22.6035, 160, '东人工岛'],
    [113.8270, 22.6080, 220, '东侧连接桥'],
    [113.8320, 22.6105, 260, '东侧终点']
];

// 隧道视角：沿沉管轴线低空掠飞（配合潜水模式 + 开挖剖切，才能看到埋在海床下的沉管）
const SHENZHONG_TUNNEL_WAYPOINTS = [
    [113.75900, 22.56980, 90, '西人工岛进近'],
    [113.76518, 22.57349, 50, '沉管西口（E1）'],
    [113.77282, 22.57788, 45, '沉管段 K1'],
    [113.78046, 22.58227, 45, '沉管段 K2'],
    [113.78810, 22.58667, 45, '沉管段 K3'],
    [113.79574, 22.59106, 45, '沉管段 K4'],
    [113.80338, 22.59545, 45, '沉管段 K5'],
    [113.81102, 22.59984, 45, '沉管段 K6'],
    [113.81611, 22.60277, 50, '沉管东口（E32）'],
    [113.82050, 22.60520, 90, '东人工岛离场']
];

// 注册到飞行规划列表（与 KML 路线并列）
function addShenzhongFlightRoute() {
    if (flyRoutes.find(r => r.id === 'shenzhong_cruise')) return;

    const buildRoute = (id, name, speed, pts, idPrefix, tail) => {
        const waypoints = pts.map((w, i) => ({
            lon: w[0], lat: w[1], height: w[2], name: w[3] || `航点${i + 1}`, index: i
        }));
        let total = 0;
        for (let i = 0; i < waypoints.length - 1; i++) total += llDistM(waypoints[i], waypoints[i + 1]);
        return {
            id,
            name,
            description: `沿工程轴线 ${waypoints.length} 个航点 · 约 ${(total / 1000).toFixed(1)} 公里 · ${tail}`,
            speed,
            waypoints,
            // 供 HUD 提示与航点标记；originalName 必须唯一，否则实体会撞 id
            namedPoints: waypoints.map((w, i) => ({
                name: w.name,
                lon: w.lon,
                lat: w.lat,
                originalName: idPrefix + i,
                segmentIndex: i,
                triggered: false
            }))
        };
    };

    flyRoutes.push(buildRoute('shenzhong_cruise', '🌉 深中通道全线巡航', 70,
        SHENZHONG_FLIGHT_WAYPOINTS, 'szwp-', '海面上空 110~360m'));
    flyRoutes.push(buildRoute('shenzhong_tunnel', '🛢 沉管隧道低空穿越', 40,
        SHENZHONG_TUNNEL_WAYPOINTS, 'tuwp-', '低空 45~90m 沿沉管轴线'));

    const list = document.getElementById('flyRouteList');
    if (list) renderFlyRouteList(list);
    console.log('🌉 已注册深中通道航线: 全线巡航 + 沉管隧道低空穿越');
}

// KML路线专用的飞行初始化
async function initKMLRoute() {
    try {
        kmlLoading = true;
        const routeList = document.getElementById('flyRouteList');

        // 先显示加载状态
        renderFlyRouteList(routeList);

        // 解析KML文件
        await parseKMLFile();

        // 添加到路线列表
        if (kmlRoute && !flyRoutes.find(r => r.id === 'kml_route')) {
            flyRoutes.push(kmlRoute);
            // 同时提供"按关键点飞行"模式（v1.249：点对点直飞，更平稳）
            const pointRoute = buildPointRoute();
            if (pointRoute) flyRoutes.push(pointRoute);
            renderFlyRouteList(routeList);

            // 智能航迹（v1.26：拐点提取+贴地采样，异步构建完成后加入列表）
            buildSmartRoute().then(smart => {
                if (smart && !flyRoutes.find(r => r.id === 'kml_smart_route')) {
                    flyRoutes.push(smart);
                    renderFlyRouteList(routeList);
                    console.log(`✅ 智能航迹构建完成: ${smart.description}`);
                }
            }).catch(e => console.log('智能航迹构建失败:', e));

            // 加载成功后自动定位到KML路径区域（吉隆沟）
            // 延时1秒等待初始加载的视角完成
            setTimeout(() => {
                flyToKMLRoute(kmlRoute);
            }, 1000);
        }
        
        // 如果KML加载失败
        if (!kmlRoute) {
            console.error('KML路线加载失败');
            routeList.innerHTML = '<div class="fly-route-item" style="text-align:center;color:#ff4d4f;cursor:pointer;" id="retryLoadKML"><div class="route-name" style="font-size:12px;">❌ KML加载失败，点击重试</div></div>';
            const retryBtn = document.getElementById('retryLoadKML');
            if (retryBtn) {
                retryBtn.addEventListener('click', () => {
                    // 重置加载状态，重试
                    kmlLoadAttempted = false;
                    kmlRoute = null;
                    initKMLRoute();
                });
            }
        }
    } catch (error) {
        console.error('初始化KML路线时出错:', error);
    } finally {
        kmlLoading = false;
    }
}

// 飞到KML路径区域查看
function flyToKMLRoute(route) {
    if (!route || !route.waypoints || route.waypoints.length === 0) return;
    
    // 计算路径的中心位置和范围
    let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
    route.waypoints.forEach(wp => {
        minLon = Math.min(minLon, wp.lon);
        maxLon = Math.max(maxLon, wp.lon);
        minLat = Math.min(minLat, wp.lat);
        maxLat = Math.max(maxLat, wp.lat);
    });
    
    const centerLon = (minLon + maxLon) / 2;
    const centerLat = (minLat + maxLat) / 2;
    
    // 计算路径长度估算（度）
    const spanLon = maxLon - minLon;
    const spanLat = maxLat - minLat;
    const maxSpan = Math.max(spanLon, spanLat);
    
    // 根据范围计算合适的飞行高度
    const viewHeight = Math.max(5000, maxSpan * 111000 * 3); // 3倍范围
    
    console.log(`🎯 定位到KML路径中心: ${centerLon.toFixed(4)}, ${centerLat.toFixed(4)}`);
    console.log(`📏 路径范围: ${spanLon.toFixed(3)}° × ${spanLat.toFixed(3)}°`);
    
    // 平滑飞到路径中心上方
    viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(centerLon, centerLat, viewHeight),
        orientation: {
            heading: 0,
            pitch: Cesium.Math.toRadians(-45),
            roll: 0
        },
        duration: 3
    });
}

// ==================== 深中通道三维模型 (CZML) ====================
// 数据：data/shenzhong.czml（由 D:\AIapp\xiaoliuclouds\maps\shenzhong 生成，355 个实体）
let shenzhongDataSource = null;
let shenzhongLoaded = false;
let shenzhongPanel = null;
let shenzhongDivingMode = false;
let shenzhongSoilEntity = null;   // 隧道顶部土体覆盖层

// 🛢 真实海底 DEM（本地导入，不再远程 fetch；详见 importSeabedMeshFromFile）
const SEABED_STATE_LABELS = ['🛢 真实海底（关）', '🛢 真实海床', '⛏ 开挖剖切'];
let shenzhongSeabedState = 0;      // 0 关 / 1 真实海床 / 2 开挖剖切
let shenzhongSeabedPrimitives = { real: null, trench: null };
// 按需单文件加载：real / trench 各一个槽位，用户导入后填值
let shenzhongSeabedMeshes = { real: null, trench: null };

// 🏔 垂向夸张：只放大水下部分 (h < 0)，水面以上的桥塔/人工岛保持原样。
// 海底真实高差 0~-21m 摊在 20km 尺度上几乎看不出起伏，放大后地形才明显。
// 海床 mesh、隧道实体、桥墩水下段、开挖槽同步放大，保持相对埋深关系不变。
let seabedExaggeration = 3.0;
let shenzhongCzmlRaw = null;       // 原始 CZML JSON 缓存（夸张倍数变化时重载用）
let shenzhongExagTimer = null;
let shenzhongReloadToken = 0;

// 🌊 潜水模式裁剪配置（可通过滑杆动态调整）
const DIVING_CONFIG = {
    topClipZ: 0,       // 上裁剪面高程(m)，裁掉海面及以上
    bottomClipZ: -45,  // 下裁剪面高程(m)，裁掉深层海床
    useBoundary: true  // 是否只裁深中通道区域（边界 plane）
};
// 深中通道中心 & 边界（构造 ENU 局部裁剪 plane 用）
const DIVING_CENTER_LON = 113.72;
const DIVING_CENTER_LAT = 22.58;
const DIVING_BOUNDARY = { west: 113.615, east: 113.830, south: 22.540, north: 22.610 };

// 预设视角：[经度, 纬度, 东向偏移, 北向偏移, 高程]（米，ENU 局部坐标）
const SHENZHONG_VIEWS = {
    '全线': [113.7250, 22.5820, -1200, -9000, 21000],
    '主线俯视': [113.72557, 22.55506, -1345, -2225, 988],
    '主塔特写': [113.7332, 22.5574, -820, -640, 300],
    '西岛口': [113.7646, 22.5730, -1100, -1400, 620],
    '隧道特写': [113.7690, 22.5760, -500, -400, 80]
};

// ENU 局部坐标 → 世界坐标相机，方向朝向目标点（targetH: 目标高程，默认海面 0）
function lookAtShenzhong(lon, lat, ex, ey, ez, targetH) {
    const C = Cesium;
    const target = C.Cartesian3.fromDegrees(lon, lat, targetH || 0);
    const enu = C.Transforms.eastNorthUpToFixedFrame(target);
    const pos = C.Matrix4.multiplyByPoint(enu, new C.Cartesian3(ex, ey, ez), new C.Cartesian3());
    const dir = C.Cartesian3.normalize(C.Cartesian3.subtract(target, pos, new C.Cartesian3()), new C.Cartesian3());
    const radial = C.Cartesian3.normalize(C.Cartesian3.clone(pos), new C.Cartesian3());
    const right = C.Cartesian3.normalize(C.Cartesian3.cross(dir, radial, new C.Cartesian3()), new C.Cartesian3());
    const up = C.Cartesian3.normalize(C.Cartesian3.cross(right, dir, new C.Cartesian3()), new C.Cartesian3());
    viewer.camera.flyTo({
        destination: pos,
        orientation: { direction: dir, up: up },
        duration: 2
    });
}

function ensureShenzhongPanel() {
    if (shenzhongPanel) return shenzhongPanel;
    const panel = document.createElement('div');
    panel.id = 'shenzhongViewPanel';
    panel.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:16px;z-index:20;' +
        'display:none;flex-direction:column;gap:6px;background:rgba(12,26,44,.92);border:1px solid rgba(90,150,220,.45);' +
        'border-radius:8px;padding:8px 10px;min-width:240px;';
    const title = document.createElement('div');
    title.textContent = '🌉 深中通道 · 示意模型（测试数据，非真实）';
    title.style.cssText = 'font-size:11.5px;color:#ffd479;text-align:center;letter-spacing:.3px;';
    panel.appendChild(title);
    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;justify-content:center;';
    Object.keys(SHENZHONG_VIEWS).forEach(k => {
        const b = document.createElement('button');
        b.textContent = k;
        b.style.cssText = 'background:rgba(16,36,60,.9);color:#cfe0f5;border:1px solid rgba(90,150,220,.45);' +
            'border-radius:6px;padding:6px 11px;font-size:12px;cursor:pointer;';
        b.onmouseover = () => { b.style.background = 'rgba(40,80,140,.9)'; };
        b.onmouseout = () => { b.style.background = 'rgba(16,36,60,.9)'; };
        b.onclick = () => lookAtShenzhong.apply(null, SHENZHONG_VIEWS[k]);
        btnRow.appendChild(b);
    });
    panel.appendChild(btnRow);

    // 潜水模式按钮（单独一行，状态切换）
    const diveRow = document.createElement('div');
    diveRow.style.cssText = 'display:flex;gap:8px;justify-content:center;';
    const diveBtn = document.createElement('button');
    diveBtn.textContent = '🌊 潜水模式（切海面/海床）';
    diveBtn.dataset.diving = 'off';
    diveBtn.style.cssText = 'background:rgba(16,36,60,.9);color:#cfe0f5;border:1px solid rgba(90,150,220,.45);' +
        'border-radius:6px;padding:6px 11px;font-size:12px;cursor:pointer;';
    diveBtn.onmouseover = () => { diveBtn.style.background = 'rgba(40,80,140,.9)'; };
    diveBtn.onmouseout = () => { diveBtn.style.background = 'rgba(16,36,60,.9)'; };
    diveBtn.onclick = () => toggleShenzhongDivingMode(diveBtn);
    diveRow.appendChild(diveBtn);

    // 真实海底三态按钮（关 / 真实海床 / 开挖剖切）
    const seabedBtn = document.createElement('button');
    seabedBtn.textContent = SEABED_STATE_LABELS[0];
    seabedBtn.dataset.seabed = '1';
    seabedBtn.title = '真实海底 DEM（海图水深基准，垂直基准未严格换算，非工程用途）';
    seabedBtn.style.cssText = 'background:rgba(16,36,60,.9);color:#cfe0f5;border:1px solid rgba(90,150,220,.45);' +
        'border-radius:6px;padding:6px 11px;font-size:12px;cursor:pointer;';
    seabedBtn.onmouseover = () => { seabedBtn.style.background = 'rgba(40,80,140,.9)'; };
    seabedBtn.onmouseout = () => { seabedBtn.style.background = 'rgba(16,36,60,.9)'; };
    seabedBtn.onclick = () => cycleShenzhongSeabed(seabedBtn);
    diveRow.appendChild(seabedBtn);
    panel.appendChild(diveRow);

    // 裁剪参数控制行（深度滑杆 + 边界开关）
    const ctrlRow = document.createElement('div');
    ctrlRow.style.cssText = 'display:flex;gap:10px;align-items:center;justify-content:center;font-size:11px;color:#a8c4e0;padding:0 4px;';
    // 深度滑杆
    const sliderLabel = document.createElement('span');
    sliderLabel.textContent = '下裁深度:';
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = -80; slider.max = -5; slider.step = 1;
    slider.value = DIVING_CONFIG.bottomClipZ;
    slider.style.cssText = 'width:100px;accent-color:#5aa5dc;';
    const sliderVal = document.createElement('span');
    sliderVal.textContent = DIVING_CONFIG.bottomClipZ + 'm';
    sliderVal.style.cssText = 'color:#ffd479;min-width:36px;text-align:right;';
    slider.oninput = () => {
        DIVING_CONFIG.bottomClipZ = parseInt(slider.value, 10);
        sliderVal.textContent = DIVING_CONFIG.bottomClipZ + 'm';
        rebuildDivingPlanesIfActive();
    };
    // 边界开关
    const bdCheckbox = document.createElement('input');
    bdCheckbox.type = 'checkbox';
    bdCheckbox.checked = DIVING_CONFIG.useBoundary;
    bdCheckbox.style.cssText = 'accent-color:#5aa5dc;';
    bdCheckbox.onchange = () => {
        DIVING_CONFIG.useBoundary = bdCheckbox.checked;
        rebuildDivingPlanesIfActive();
    };
    const bdLabel = document.createElement('span');
    bdLabel.textContent = '区域边界';
    bdLabel.style.cssText = 'cursor:pointer;';
    ctrlRow.appendChild(sliderLabel);
    ctrlRow.appendChild(slider);
    ctrlRow.appendChild(sliderVal);
    ctrlRow.appendChild(document.createTextNode('  '));
    ctrlRow.appendChild(bdCheckbox);
    ctrlRow.appendChild(bdLabel);
    panel.appendChild(ctrlRow);

    // 垂向夸张滑杆（只放大水面以下部分，海床起伏更明显）
    const exagRow = document.createElement('div');
    exagRow.style.cssText = 'display:flex;gap:10px;align-items:center;justify-content:center;font-size:11px;color:#a8c4e0;padding:0 4px;';
    const exagLabel = document.createElement('span');
    exagLabel.textContent = '垂向夸张:';
    const exagSlider = document.createElement('input');
    exagSlider.type = 'range';
    exagSlider.min = 1; exagSlider.max = 10; exagSlider.step = 0.5;
    exagSlider.value = seabedExaggeration;
    exagSlider.title = '仅放大水面以下部分；海床、隧道、桥墩水下段同步放大，相对埋深关系不变';
    exagSlider.style.cssText = 'width:120px;accent-color:#e0a75a;';
    const exagVal = document.createElement('span');
    exagVal.textContent = seabedExaggeration.toFixed(1) + '×';
    exagVal.style.cssText = 'color:#ffd479;min-width:36px;text-align:right;';
    exagSlider.oninput = () => {
        const v = parseFloat(exagSlider.value);
        exagVal.textContent = v.toFixed(1) + '×';
        clearTimeout(shenzhongExagTimer);
        shenzhongExagTimer = setTimeout(() => applySeabedExaggeration(v), 350);
    };
    exagRow.appendChild(exagLabel);
    exagRow.appendChild(exagSlider);
    exagRow.appendChild(exagVal);
    panel.appendChild(exagRow);

    document.body.appendChild(panel);
    shenzhongPanel = panel;
    return panel;
}

async function loadShenzhong() {
    const btn = document.getElementById('shenzhongBtn');

    // 首次加载
    if (!shenzhongLoaded) {
        try {
            // 先取原始 JSON 缓存，再按当前垂向夸张倍数改写高程后加载
            const resp = await fetch('data/shenzhong.czml');
            shenzhongCzmlRaw = JSON.parse((await resp.text()).replace(/^\uFEFF/, ''));
            const ds = await loadShenzhongCzmlWithExaggeration(seabedExaggeration);
            viewer.dataSources.add(ds);
            ds.show = true;
            shenzhongDataSource = ds;
            shenzhongLoaded = true;
            if (btn) btn.classList.add('active');
            ensureShenzhongPanel().style.display = 'flex';

            createShenzhongSoilLayer(ds);

            console.log(`✅ 深中通道模型已加载: ${ds.entities.values.length} 个实体 (垂向夸张 ${seabedExaggeration}×)`);
            viewer.flyTo(ds, { duration: 2.5 });
        } catch (e) {
            console.error('深中通道模型加载失败:', e);
            if (btn) btn.classList.remove('active');
            alert('深中通道模型加载失败：' + (e && e.message ? e.message : e));
        }
        return;
    }

    // 已加载：切换显隐
    const next = !shenzhongDataSource.show;
    shenzhongDataSource.show = next;
    if (btn) btn.classList.toggle('active', next);
    ensureShenzhongPanel().style.display = next ? 'flex' : 'none';
}

// ==================== 🏔 垂向夸张 ====================
// 规则: 只放大水面以下 (h < 0)，水面以上原样。
// 这是一次分段线性抬升, 水下所有几何（海床/隧道/桥墩水下段/开挖槽）按同一倍数缩放,
// 因此水下相对埋深关系完全保持不变, 不会出现"隧道浮在海床上方"的错误。

function exagH(h) {
    return (typeof h === 'number' && h < 0) ? h * seabedExaggeration : h;
}

// 就地改写一份 CZML JSON 数组中的所有高程
function applyVerticalExaggeration(czml, k) {
    const ex = h => (typeof h === 'number' && h < 0) ? h * k : h;

    // cartographicDegrees 两种结构:
    //   常量   [lon, lat, h, lon, lat, h, ...]            → 长度 % 3 === 0
    //   采样   [time, lon, lat, h, time, lon, lat, h, ...] → 长度 % 4 === 1 且首元素为字符串
    function scaleCd(arr) {
        if (!Array.isArray(arr) || arr.length < 3) return;
        if (typeof arr[0] === 'number' && arr.length % 3 === 0) {
            for (let i = 2; i < arr.length; i += 3) arr[i] = ex(arr[i]);
        } else if (typeof arr[0] === 'string' && (arr.length - 1) % 4 === 0) {
            for (let i = 3; i < arr.length; i += 4) arr[i] = ex(arr[i]);
        }
    }

    for (const pk of czml) {
        if (!pk || typeof pk !== 'object') continue;
        const cd = pk.position && pk.position.cartographicDegrees;
        const cyl = pk.cylinder;

        // 圆柱（桥墩等）: 中心高程与竖向长度一起换算, 保证底面/顶面对应关系不变
        if (cyl && typeof cyl.length === 'number' && Array.isArray(cd) && cd.length === 3) {
            const h = cd[2];
            const top = h + cyl.length / 2;
            const bottom = h - cyl.length / 2;
            const nt = ex(top), nb = ex(bottom);
            cyl.length = Math.abs(nt - nb);
            cd[2] = (nt + nb) / 2;
        } else if (cd) {
            scaleCd(cd);
        }

        const poly = pk.polygon;
        if (poly) {
            if (poly.positions && poly.positions.cartographicDegrees) scaleCd(poly.positions.cartographicDegrees);
            if (typeof poly.height === 'number') poly.height = ex(poly.height);
            if (typeof poly.extrudedHeight === 'number') poly.extrudedHeight = ex(poly.extrudedHeight);
        }

        const line = pk.polyline;
        if (line && line.positions && line.positions.cartographicDegrees) scaleCd(line.positions.cartographicDegrees);
    }
}

// 用缓存的原始 JSON 生成一份夸张后的数据源
async function loadShenzhongCzmlWithExaggeration(k) {
    const clone = JSON.parse(JSON.stringify(shenzhongCzmlRaw));
    applyVerticalExaggeration(clone, k);
    return Cesium.CzmlDataSource.load(clone);
}

// 隧道顶部土体覆盖层（基于 poly-008 footprint）
function createShenzhongSoilLayer(ds) {
    try {
        const tunnel = ds.entities.getById('poly-008');
        if (!tunnel || !tunnel.polygon) return;
        // CZML 的 polygon.positions 会映射到 PolygonGraphics.hierarchy（不是 .positions）
        const hier = tunnel.polygon.hierarchy && tunnel.polygon.hierarchy.getValue(Cesium.JulianDate.now());
        const cartPos = hier && hier.positions;
        if (!cartPos || cartPos.length === 0) return;
        shenzhongSoilEntity = viewer.entities.add({
            name: '隧道土体覆盖层',
            polygon: {
                hierarchy: cartPos,
                height: exagH(-21.0),        // 隧道顶板(-22m)以上一点点
                extrudedHeight: exagH(-5.0), // 到海床参考面(-5m), 覆盖约 16m 土厚
                material: Cesium.Color.fromCssColorString('#8b5a2b').withAlpha(0.45),
                outline: false,
                show: true
            }
        });
        console.log(`🟤 土体覆盖层已创建 (poly-008 footprint, ${exagH(-21.0).toFixed(0)}m → ${exagH(-5.0).toFixed(0)}m)`);
    } catch (e) {
        console.warn('土体覆盖层创建跳过:', e && e.message);
    }
}

// 垂向夸张变化后重载模型（保留 dataSource 的显示状态）
async function reloadShenzhongCzml(k) {
    if (!shenzhongCzmlRaw || !shenzhongLoaded) return;
    const token = ++shenzhongReloadToken;
    const wasShown = shenzhongDataSource ? shenzhongDataSource.show : true;

    if (shenzhongSoilEntity) { viewer.entities.remove(shenzhongSoilEntity); shenzhongSoilEntity = null; }
    if (shenzhongDataSource) { viewer.dataSources.remove(shenzhongDataSource, true); shenzhongDataSource = null; }

    const ds = await loadShenzhongCzmlWithExaggeration(k);
    if (token !== shenzhongReloadToken) return;   // 期间又改了倍数，丢弃这次结果
    viewer.dataSources.add(ds);
    ds.show = wasShown;
    shenzhongDataSource = ds;
    createShenzhongSoilLayer(ds);
    console.log(`🏔 模型已按 ${k}× 垂向夸张重载: ${ds.entities.values.length} 个实体`);
}

// 统一入口：滑杆变化时调用
function applySeabedExaggeration(k) {
    seabedExaggeration = k;
    rebuildSeabedPrimitives();                       // 海床 / 开挖槽 mesh 重建
    reloadShenzhongCzml(k).catch(e => console.error('🏔 垂向夸张重载失败:', e));
}

// 由夸张后的 ECEF 顶点重算顶点法线（高程放大后坡度改变，必须重算否则光照照旧平坦）
function computeVertexNormals(positions, indices) {
    const nv = positions.length / 3;
    const acc = new Float64Array(nv * 3);
    const nt = indices.length / 3;
    for (let t = 0; t < nt; t++) {
        const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
        const ux = positions[b] - positions[a];
        const uy = positions[b + 1] - positions[a + 1];
        const uz = positions[b + 2] - positions[a + 2];
        const vx = positions[c] - positions[a];
        const vy = positions[c + 1] - positions[a + 1];
        const vz = positions[c + 2] - positions[a + 2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        acc[a] += nx; acc[a + 1] += ny; acc[a + 2] += nz;
        acc[b] += nx; acc[b + 1] += ny; acc[b + 2] += nz;
        acc[c] += nx; acc[c + 1] += ny; acc[c + 2] += nz;
    }
    const out = new Float32Array(nv * 3);
    for (let i = 0; i < nv; i++) {
        const x = acc[i * 3], y = acc[i * 3 + 1], z = acc[i * 3 + 2];
        const len = Math.sqrt(x * x + y * y + z * z);
        if (len < 1e-12) { out[i * 3 + 2] = 1; continue; }
        out[i * 3] = x / len; out[i * 3 + 1] = y / len; out[i * 3 + 2] = z / len;
    }
    return out;
}

function disposeSeabedPrimitives() {
    ['real', 'trench'].forEach(key => {
        const p = shenzhongSeabedPrimitives[key];
        if (p) { viewer.scene.primitives.remove(p); shenzhongSeabedPrimitives[key] = null; }
    });
}

function rebuildSeabedPrimitives() {
    // 按需重建：只重建已加载 mesh 的那一侧，因为 real / trench 现在是按需单独拉的
    const rebuildOne = (key) => {
        if (!shenzhongSeabedMeshes[key]) return;
        if (shenzhongSeabedPrimitives[key]) {
            viewer.scene.primitives.remove(shenzhongSeabedPrimitives[key]);
        }
        shenzhongSeabedPrimitives[key] = buildSeabedPrimitive(shenzhongSeabedMeshes[key]);
        shenzhongSeabedPrimitives[key].show = (key === 'real') ? (shenzhongSeabedState === 1) : (shenzhongSeabedState === 2);
    };
    rebuildOne('real');
    rebuildOne('trench');
}

// ==================== 🌊 潜水模式裁剪系统 ====================
// Cesium ClippingPlane 语义:
//   ClippingPlane(normal, distance) 隐式半空间方程: dot(N, P) + d = 0
//   globe 上 dot(N, P) + d > 0 的点被裁掉, <= 0 的点保留
//   构造口诀: 裁掉 "坐标 > X" → N 朝该轴正方向, distance = -X
//            裁掉 "坐标 < X" → N 朝该轴负方向, distance = +X
// unionClippingRegions=false (默认) → 所有 plane 同时生效, 取保留交集

// 根据 DIVING_CONFIG 构建完整 ClippingPlaneCollection
function buildShenzhongClippingPlanes() {
    const C = Cesium;
    const planes = [];

    // --- 水平裁剪面 ---
    // 上裁剪面 (z > topClipZ 被裁掉): N 朝 +Z, distance = -topClipZ
    planes.push(new C.ClippingPlane(new C.Cartesian3(0, 0, 1), -DIVING_CONFIG.topClipZ));
    // 下裁剪面 (z < bottomClipZ 被裁掉): N 朝 -Z, distance = +bottomClipZ
    planes.push(new C.ClippingPlane(new C.Cartesian3(0, 0, -1), DIVING_CONFIG.bottomClipZ));

    if (DIVING_CONFIG.useBoundary) {
        // --- 边界裁剪面 (ENU 局部坐标 → ECEF) ---
        // 在深中通道中心建立 ENU 坐标系, 用 4 个垂直平面把裁剪区域限定在深中通道矩形框内
        const center = C.Cartesian3.fromDegrees(DIVING_CENTER_LON, DIVING_CENTER_LAT, 0);
        const enuToEcef = C.Transforms.eastNorthUpToFixedFrame(center);
        const rot = new C.Matrix3();
        C.Matrix4.getMatrix3(enuToEcef, rot);
        const bd = DIVING_BOUNDARY;

        // plane 上取点 (lon, lat, 0); 法向量指向"要裁掉"的区域
        // distance = -dot(plane上点, 法向量) 使 plane 过该点
        function addBoundaryPlane(lon, lat, localNormal) {
            const worldPoint = C.Cartesian3.fromDegrees(lon, lat, 0);
            const worldNormal = C.Matrix3.multiplyByVector(rot, localNormal, new C.Cartesian3());
            const distance = -C.Cartesian3.dot(worldPoint, worldNormal);
            planes.push(new C.ClippingPlane(worldNormal, distance));
        }
        // 西边界 (裁掉西边): plane 在西经度, N 朝 -X (朝西)
        addBoundaryPlane(bd.west, DIVING_CENTER_LAT, new C.Cartesian3(-1, 0, 0));
        // 东边界 (裁掉东边): plane 在东经度, N 朝 +X (朝东)
        addBoundaryPlane(bd.east, DIVING_CENTER_LAT, new C.Cartesian3(1, 0, 0));
        // 南边界 (裁掉南边): plane 在南纬度, N 朝 -Y (朝南)
        addBoundaryPlane(DIVING_CENTER_LON, bd.south, new C.Cartesian3(0, -1, 0));
        // 北边界 (裁掉北边): plane 在北纬度, N 朝 +Y (朝北)
        addBoundaryPlane(DIVING_CENTER_LON, bd.north, new C.Cartesian3(0, 1, 0));
    }

    return new C.ClippingPlaneCollection({ planes: planes, enabled: true });
}

// 潜水模式已开启时, 调用此函数重建 ClippingPlanes (滑杆变化时用)
function rebuildDivingPlanesIfActive() {
    if (!shenzhongDivingMode) return;
    viewer.scene.globe.clippingPlanes = buildShenzhongClippingPlanes();
    console.log(`🌊 裁剪 planes 已重建: z ∈ [${DIVING_CONFIG.bottomClipZ}m, ${DIVING_CONFIG.topClipZ}m] boundary=${DIVING_CONFIG.useBoundary}`);
}

// 切换潜水模式开关
function toggleShenzhongDivingMode(diveBtn) {
    const globe = viewer.scene.globe;

    if (!shenzhongDivingMode) {
        globe.clippingPlanes = buildShenzhongClippingPlanes();
        shenzhongDivingMode = true;
        if (diveBtn) {
            diveBtn.textContent = '🌊 潜水模式 ✅ 开着';
            diveBtn.dataset.diving = 'on';
            diveBtn.style.background = 'rgba(40,100,60,.9)';
            diveBtn.style.borderColor = 'rgba(80,220,120,.7)';
            diveBtn.style.color = '#d4ffdd';
        }
        console.log(`🌊 潜水模式已开启: z ∈ [${DIVING_CONFIG.bottomClipZ}m, ${DIVING_CONFIG.topClipZ}m] boundary=${DIVING_CONFIG.useBoundary}`);
    } else {
        globe.clippingPlanes = null;
        shenzhongDivingMode = false;
        if (diveBtn) {
            diveBtn.textContent = '🌊 潜水模式（切海面/海床）';
            diveBtn.dataset.diving = 'off';
            diveBtn.style.background = 'rgba(16,36,60,.9)';
            diveBtn.style.borderColor = 'rgba(90,150,220,.45)';
            diveBtn.style.color = '#cfe0f5';
        }
        console.log('🌊 潜水模式已关闭');
    }
}

// ==================== 🛢 真实海底 DEM（Primitive mesh 叠加） ====================
// mesh 由 data/build_seabed_mesh.py 从内伶仃洋水深点插值生成 (50m 网格)
// 注意: Primitive 不受 globe.clippingPlanes 裁剪, 但位于真实水深 (0~-21m),
//       常态下被海面遮住, 潜水模式裁掉海面后可见。

// 等深带宽度 (m) 与配色（浅滩 → 深槽），颜色按"真实深度"取，不随垂向夸张变化
const SEABED_BAND_STEP = 1.5;
const SEABED_RAMP = [
    [0,  '#eadfb0'],
    [2,  '#cdd79c'],
    [4,  '#9cc6a5'],
    [7,  '#62abaa'],
    [10, '#3f8aa8'],
    [14, '#2b628c'],
    [18, '#1e486f'],
    [21, '#173a5c']
];

function seabedRampColor(depthAbs) {
    let a = SEABED_RAMP[0];
    let b = SEABED_RAMP[SEABED_RAMP.length - 1];
    for (let i = 0; i < SEABED_RAMP.length - 1; i++) {
        if (depthAbs >= SEABED_RAMP[i][0] && depthAbs <= SEABED_RAMP[i + 1][0]) {
            a = SEABED_RAMP[i]; b = SEABED_RAMP[i + 1];
            break;
        }
    }
    const t = Math.min(1, Math.max(0, (depthAbs - a[0]) / Math.max(1e-6, b[0] - a[0])));
    return Cesium.Color.lerp(
        Cesium.Color.fromCssColorString(a[1]),
        Cesium.Color.fromCssColorString(b[1]),
        t, new Cesium.Color()
    );
}

// JSON 里 indices 是 [[i,j,k], ...] 三元组嵌套；直接 new Uint32Array(嵌套) 会全部变 0
function getFlatIndices(mesh) {
    if (mesh.__flatIdx) return mesh.__flatIdx;
    const raw = mesh.indices;
    mesh.__flatIdx = Array.isArray(raw[0]) ? new Uint32Array(raw.flat()) : new Uint32Array(raw);
    return mesh.__flatIdx;
}

// 按三角形平均真实深度分带，缓存每带的顶点/索引映射（与垂向夸张无关，只需算一次）
function prepareSeabedBands(mesh) {
    if (mesh.__bands) return mesh.__bands;
    const flat = getFlatIndices(mesh);
    const triCount = flat.length / 3;
    const tris = [];
    const maps = [];
    const maxDepth = Math.max(1, -Math.min(...mesh.positions.map(p => p[2])));
    const bandCount = Math.ceil(maxDepth / SEABED_BAND_STEP) + 1;

    for (let t = 0; t < triCount; t++) {
        const a = flat[t * 3], b = flat[t * 3 + 1], c = flat[t * 3 + 2];
        const depthAbs = -(mesh.positions[a][2] + mesh.positions[b][2] + mesh.positions[c][2]) / 3;
        let band = Math.floor(Math.max(0, depthAbs) / SEABED_BAND_STEP);
        if (band < 0) band = 0;
        if (band >= bandCount) band = bandCount - 1;
        if (!tris[band]) { tris[band] = []; maps[band] = new Map(); }
        const m = maps[band];
        for (const g of [a, b, c]) {
            if (!m.has(g)) m.set(g, m.size);
            tris[band].push(m.get(g));
        }
    }

    const bands = [];
    for (let b = 0; b < tris.length; b++) {
        if (!tris[b] || tris[b].length === 0) continue;
        const gids = new Uint32Array(maps[b].size);
        for (const [g, l] of maps[b]) gids[l] = g;
        bands.push({
            depthAbs: (b + 0.5) * SEABED_BAND_STEP,
            localIndices: new Uint32Array(tris[b]),
            globalIds: gids
        });
    }
    mesh.__bands = bands;
    return bands;
}

// 低角度斜射光：海床极平缓，垂直打光看不出起伏，从西北 42° 斜射才能拉出明暗
let seabedLightApplied = false;
function applySeabedLowLight() {
    if (seabedLightApplied) return;
    seabedLightApplied = true;
    try {
        const C = Cesium;
        const enu = C.Transforms.eastNorthUpToFixedFrame(
            C.Cartesian3.fromDegrees(113.79, 22.58, 0));
        const el = C.Math.toRadians(42);      // 仰角
        const c = Math.cos(el);
        // 光来自西北 → 传播方向指向东南 (+east, -north)、向下 (-up)
        const local = new C.Cartesian3(0.7071 * c, -0.7071 * c, -Math.sin(el));
        const dir = C.Matrix4.multiplyByPointAsVector(enu, local, new C.Cartesian3());
        C.Cartesian3.normalize(dir, dir);
        viewer.scene.light = new C.DirectionalLight({ direction: dir });
        console.log('💡 已切换为低角度斜射光（西北 42°），提升海床起伏辨识度');
    } catch (e) {
        console.warn('低角度光照设置跳过:', e && e.message);
    }
}

function buildSeabedPrimitive(mesh) {
    const C = Cesium;
    // 顶点: lon/lat/h → Cartesian3 (ECEF); 高程按垂向夸张倍数放大 (海床全在水下, 必为负值)
    const n = mesh.positions.length;
    const cartesians = new Array(n);
    const positions = new Float64Array(n * 3);
    const k = seabedExaggeration;
    for (let i = 0; i < n; i++) {
        const p = mesh.positions[i];
        const h = p[2] < 0 ? p[2] * k : p[2];
        const c = C.Cartesian3.fromDegrees(p[0], p[1], h);
        cartesians[i] = c;
        positions[i * 3] = c.x; positions[i * 3 + 1] = c.y; positions[i * 3 + 2] = c.z;
    }
    // 法线: 高程被放大后坡度改变, 必须按夸张后的顶点重算, 否则光照仍是平坦的
    const flatIdx = getFlatIndices(mesh);
    const normalsAll = computeVertexNormals(positions, flatIdx);

    // 按等深带拆成多个 GeometryInstance, 每个带一种颜色 → 等深线分层效果
    const bands = prepareSeabedBands(mesh);
    const instances = [];
    for (const band of bands) {
        const m = band.globalIds.length;
        const bp = new Float64Array(m * 3);
        const bn = new Float32Array(m * 3);
        for (let i = 0; i < m; i++) {
            const g = band.globalIds[i];
            bp[i * 3] = positions[g * 3];
            bp[i * 3 + 1] = positions[g * 3 + 1];
            bp[i * 3 + 2] = positions[g * 3 + 2];
            bn[i * 3] = normalsAll[g * 3];
            bn[i * 3 + 1] = normalsAll[g * 3 + 1];
            bn[i * 3 + 2] = normalsAll[g * 3 + 2];
        }
        const geometry = new C.Geometry({
            attributes: {
                position: new C.GeometryAttribute({
                    componentDatatype: C.ComponentDatatype.DOUBLE,
                    componentsPerAttribute: 3,
                    values: bp
                }),
                normal: new C.GeometryAttribute({
                    componentDatatype: C.ComponentDatatype.FLOAT,
                    componentsPerAttribute: 3,
                    values: bn
                })
            },
            indices: band.localIndices,
            primitiveType: C.PrimitiveType.TRIANGLES,
            boundingSphere: C.BoundingSphere.fromVertices(bp)
        });
        instances.push(new C.GeometryInstance({
            geometry: geometry,
            attributes: { color: C.ColorGeometryInstanceAttribute.fromColor(seabedRampColor(band.depthAbs)) }
        }));
    }

    applySeabedLowLight();

    return viewer.scene.primitives.add(new C.Primitive({
        geometryInstances: instances,
        appearance: new C.PerInstanceColorAppearance({ flat: false, translucent: false }),
        asynchronous: false,       // 关键: 主线程合并几何, 绕开 Workers 目录里带归一化校验的旧 worker build
        compressVertices: false,   // 跳过 octEncode 法线压缩
        show: false
    }));
}

function applySeabedUi(btn) {
    if (!btn) return;
    btn.textContent = SEABED_STATE_LABELS[shenzhongSeabedState];
    const on = shenzhongSeabedState !== 0;
    const trench = shenzhongSeabedState === 2;
    btn.style.background = on ? (trench ? 'rgba(120,80,20,.9)' : 'rgba(40,100,60,.9)') : 'rgba(16,36,60,.9)';
    btn.style.borderColor = on ? (trench ? 'rgba(240,180,80,.7)' : 'rgba(80,220,120,.7)') : 'rgba(90,150,220,.45)';
    btn.style.color = on ? (trench ? '#ffe9c2' : '#d4ffdd') : '#cfe0f5';
}

function cycleShenzhongSeabed(btn, opts) {
    const C = Cesium;

    // opts.target: 直接切到指定状态（飞行航线调用）；opts.skipCamera: 不抢相机（飞行中由跟随视角接管）
    const targetState = (opts && typeof opts.target === 'number') ? opts.target : null;
    const skipCamera = !!(opts && opts.skipCamera);

    shenzhongSeabedState = (targetState !== null) ? targetState : (shenzhongSeabedState + 1) % 3;

    const apply = () => {
        if (shenzhongSeabedPrimitives.real) shenzhongSeabedPrimitives.real.show = shenzhongSeabedState === 1;
        if (shenzhongSeabedPrimitives.trench) shenzhongSeabedPrimitives.trench.show = shenzhongSeabedState === 2;
        applySeabedUi(btn);
    };

    // 真实海床在海面之下: 若潜水模式未开, 自动开启
    if (shenzhongSeabedState !== 0 && !shenzhongDivingMode) {
        const diveBtnEl = shenzhongPanel && shenzhongPanel.querySelector('button[data-diving]');
        toggleShenzhongDivingMode(diveBtnEl || null);
    }
    // 切到开挖剖切时, 自动飞到隧道特写（飞行中跳过, 交给跟随相机）
    if (shenzhongSeabedState === 2 && !skipCamera) {
        const v = SHENZHONG_VIEWS['隧道特写'];
        lookAtShenzhong(v[0], v[1], v[2], v[3], v[4], exagH(-30));
    }

    if (shenzhongSeabedState === 0) {
        apply();
        console.log('🛢 真实海底: 关闭');
        return;
    }

    // B 方案：完全走本地导入，不再 fetch。未导入 → 触发文件选择；已导入 → 直接显隐
    const need = shenzhongSeabedState === 1 ? 'real' : 'trench';

    if (!shenzhongSeabedMeshes[need]) {
        const btnTitle = need === 'real' ? '真实海床' : '开挖剖切';
        if (btn) {
            btn.title = `⚠ 未导入 ${btnTitle} 数据 — 点击工具栏 📂 导入`;
            btn.style.background = 'rgba(60, 60, 20, .9)';
            btn.style.borderColor = 'rgba(240, 200, 60, .5)';
            btn.style.color = '#ffecc0';
        }
        console.warn(`🛢 ${btnTitle} 数据未导入 — 请点工具栏 📂 导入 seabed_${need}.json.gz`);
        // 自动唤起文件选择框，让用户不用再手动点工具栏按钮
        const input = document.getElementById('seabedFileInput');
        if (input) { input.value = ''; input.click(); }
        // 状态暂不真的切过去，等导入完成后由导入逻辑重新 apply
        shenzhongSeabedState = 0;
        apply();
        return;
    }

    apply();
}

// ==================== 📂 本地数据导入（B 方案：完全绕开远程 fetch） ====================
// 调用：工具栏 📂 按钮 + 深中通道面板自动唤起；也兼容未来新增的其他三维设施/地形数据
// 约定：文件名前缀 base  = 'real' | 'trench'，磁盘文件 seabed_${base}.json.gz / seabed_${base}.json
//      也接受带 base 前缀的任意命名（如 seabed_real-v3.json.gz），通过 mesh.meta.trench 字段判定
async function importSeabedMeshFromFile(file) {
    let buf, isGz = file.name.toLowerCase().endsWith('.gz');
    try {
        buf = await file.arrayBuffer();
    } catch (e) {
        throw new Error(`读取文件 ${file.name} 失败: ${e.message}`);
    }

    let text;
    if (isGz) {
        if (typeof DecompressionStream !== 'function') {
            throw new Error('浏览器不支持 DecompressionStream（Chrome 80+ / Edge 79+ / Firefox 113+）');
        }
        try {
            const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
            text = await new Response(stream).text();
        } catch (e) {
            throw new Error(`gzip 解压失败: ${e.message} — 文件可能不是有效 gzip`);
        }
    } else {
        text = new TextDecoder().decode(buf);
    }

    let mesh;
    try { mesh = JSON.parse(text); } catch (e) {
        throw new Error(`JSON 解析失败: ${e.message}`);
    }

    // 校验必要字段
    if (!mesh || !Array.isArray(mesh.positions) || !Array.isArray(mesh.indices)) {
        throw new Error('mesh 缺少 positions / indices 字段，不是有效的海床 mesh');
    }

    // 判定 base：优先 mesh.meta.trench，再 fallback 文件名
    let base;
    if (mesh.meta && typeof mesh.meta.trench === 'boolean') {
        base = mesh.meta.trench ? 'trench' : 'real';
    } else if (/trench/i.test(file.name)) {
        base = 'trench';
    } else {
        base = 'real';
    }

    // 清理旧 primitive（如存在）
    if (shenzhongSeabedPrimitives[base]) {
        viewer.scene.primitives.remove(shenzhongSeabedPrimitives[base]);
        shenzhongSeabedPrimitives[base] = null;
    }
    shenzhongSeabedMeshes[base] = mesh;
    // 另一个 side 已存在则一起重建（垂向夸张/法线按统一参数重算）
    rebuildSeabedPrimitives();

    const label = base === 'real' ? '真实海床' : '开挖剖切';
    console.log(`📂 本地导入 ${label} mesh 成功: ${file.name} → ` +
        `${mesh.meta ? mesh.meta.vertexCount : '?'}顶点 / ${mesh.meta ? mesh.meta.triangleCount : '?'}三角`);

    // 如果当前状态正好需要刚导入的那一侧，立即显示
    if ((shenzhongSeabedState === 1 && base === 'real') ||
        (shenzhongSeabedState === 2 && base === 'trench')) {
        const btn = shenzhongPanel && shenzhongPanel.querySelector('button[data-seabed]');
        applySeabedUi(btn);
    }
}

// 工具栏 📂 按钮事件：选择文件（可多选，real + trench 一起选）
function setupImportDataButton() {
    const input = document.getElementById('seabedFileInput');
    const btn = document.getElementById('importDataBtn');
    if (!input || !btn) return;
    btn.addEventListener('click', () => { input.value = ''; input.click(); });
    input.addEventListener('change', async (e) => {
        const files = Array.from(e.target.files || []);
        if (!files.length) return;
        for (const f of files) {
            try {
                await importSeabedMeshFromFile(f);
            } catch (err) {
                console.error(`📂 导入 ${f.name} 失败:`, err.message);
                alert(`导入 ${f.name} 失败:\n${err.message}`);
            }
        }
    });
}

// ==================== 海底管线 PolylineVolume 预留接口 ====================
//
// 【选型说明】重要!
//   海底隧道 (沉管段) → polygon extrusion (poly-008 的方式)
//     原因: 沉管隧道是片状挤出几何体 (一条长条形 footprint + 挤出厚度),
//           和 Cesium PolygonGraphics.extrudedHeight 语义完全匹配.
//           一条长约 6km、宽约 50m 的隧道, 用 footprint polygon 挤出 15m 厚.
//           ❌ 不要用 polylineVolume 做隧道 —— 它是沿路径扫截面, 会变成圆/矩形管.
//
//   海底管线 (输油/输气/电缆) → PolylineVolume
//     原因: 管线是沿路径扫过圆形/矩形截面的管体, 正好匹配
//           Cesium PolylineVolumeGraphics (path + shape).
//
//   以下函数 createPolylineVolumeEntity 是管线的标准辅助构造器.
//
function createPolylineVolumeEntity(lonLatAltPath, radiusOrShape, color, opts = {}) {
    // lonLatAltPath: [[lon, lat, alt], ...] 经纬度+高程数组
    // radiusOrShape: number(圆形截面半径m) | Cartesian2[](矩形/多边形截面顶点, 相对原点)
    // color: Cesium.Color
    // opts: { show: true, name: '' }
    const C = Cesium;
    if (!lonLatAltPath || lonLatAltPath.length < 2) {
        console.warn('createPolylineVolumeEntity: path 至少需要 2 个点');
        return null;
    }
    // 路径坐标转 Cartesian3, 过滤非法值
    const positions = lonLatAltPath
        .map(p => (Array.isArray(p) && p.length >= 3) ? C.Cartesian3.fromDegrees(p[0], p[1], p[2]) : null)
        .filter(p => p && isFinite(p.x) && isFinite(p.y) && isFinite(p.z));
    if (positions.length < 2) {
        console.warn('createPolylineVolumeEntity: 有效点不足');
        return null;
    }
    // 截面: 若给半径, 构造圆形(36段)
    let shape;
    if (typeof radiusOrShape === 'number') {
        const r = radiusOrShape;
        const shapeArr = [];
        const seg = 36;
        for (let i = 0; i < seg; i++) {
            const a = (i / seg) * Math.PI * 2;
            shapeArr.push(new C.Cartesian2(Math.cos(a) * r, Math.sin(a) * r));
        }
        shape = shapeArr;
    } else if (Array.isArray(radiusOrShape)) {
        shape = radiusOrShape;
    } else {
        console.warn('createPolylineVolumeEntity: radiusOrShape 必须是 number 或 Cartesian2[]');
        return null;
    }
    return viewer.entities.add({
        name: opts.name || '海底管线',
        polylineVolume: {
            positions: positions,
            shape: shape,
            material: color,
            show: opts.show !== false
        }
    });
}
// 使用示例 (等待管线数据就绪时):
// const pipePath = [[113.765, 22.574, -22], [113.780, 22.585, -25], [113.795, 22.595, -23]];
// createPolylineVolumeEntity(pipePath, 1.5, Cesium.Color.RED.withAlpha(0.8), { name: '海底电缆' });
