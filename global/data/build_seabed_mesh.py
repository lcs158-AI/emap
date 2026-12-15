# -*- coding: utf-8 -*-
"""
内伶仃洋真实海底 DEM 构建脚本
=================================
输入:  内伶仃洋水深点.geojson (CRS84, properties.Depth = 海图水深, 单位 m, 负值)
       shenzhong.czml         (poly-008 海底隧道 footprint, 用于开挖槽走廊)
输出:  seabed_real.json    真实海床 mesh (lon/lat/h 顶点 + ECEF 法线 + 三角索引)
       seabed_trench.json  开挖剖切 mesh (隧道走廊 300m 缓冲带内下挖到 TRENCH_DEPTH)
       seabed_preview.png  插值质量预览图

基准说明: Depth 为海图水深(海图深度基准面起算)。演示版统一把 Cesium 椭球 0 当海面,
z = Depth - CD_OFFSET (CD_OFFSET 默认 0)。未做平均海面/椭球差的严格换算, 非工程用途。

用法:  python build_seabed_mesh.py   (在本目录运行, 需要 numpy/scipy/pyproj/matplotlib)
"""
import gzip
import json
import math
import os
import sys

import numpy as np
from scipy.interpolate import LinearNDInterpolator, NearestNDInterpolator
from scipy.spatial import Delaunay, cKDTree

try:
    from pyproj import CRS, Transformer
except ImportError:
    sys.exit("需要 pyproj: pip install pyproj")

try:
    import matplotlib
    matplotlib.use("Agg")
    matplotlib.rcParams["font.sans-serif"] = ["Microsoft YaHei", "SimHei", "sans-serif"]
    matplotlib.rcParams["axes.unicode_minus"] = False
    import matplotlib.pyplot as plt
    HAS_MPL = True
except ImportError:
    HAS_MPL = False

# ---------------- 配置 ----------------
HERE = os.path.dirname(os.path.abspath(__file__))
DEPTH_FILE = os.path.join(HERE, "内伶仃洋水深点.geojson")
CZML_FILE = os.path.join(HERE, "shenzhong.czml")

CD_OFFSET_M = 0.0        # 海图基准面修正: z = Depth - CD_OFFSET (待查海图元数据后调整)
SPACING_M = 50.0         # 网格分辨率 (点间距中位 ~138m, 50m 为插值上限, 勿再加密)
MASK_DIST_M = 500.0      # 距最近实测点超过该距离的格子 → NoData (防外推到陆地)
MAX_EDGE_FACTOR = 3.2    # 三角形最长边超过 factor*spacing → 丢弃 (跨孔洞/跨岸线)
TRENCH_BUFFER_M = 300.0  # 开挖槽走廊缓冲半宽
TRENCH_DEPTH = -40.0     # 开挖槽底高程 (潜水模式裁剪下限 -45m 之上, 可见)
TUNNEL_ID = "poly-008"   # 隧道实体 id (corridor 数据源)

# 网格范围: 与 global.js DIVING_BOUNDARY 一致, 外扩 0.003° 盖住裁剪窗边缘
BBOX_W, BBOX_E = 113.615 - 0.003, 113.830 + 0.003
BBOX_S, BBOX_N = 22.540 - 0.003, 22.610 + 0.003

UTM = CRS.from_epsg(32649)  # UTM 49N 覆盖珠三角, 单位米


def load_depth_points():
    with open(DEPTH_FILE, "r", encoding="utf-8-sig") as f:
        data = json.load(f)
    pts = {}
    conflict = 0
    for feat in data["features"]:
        lon, lat = feat["geometry"]["coordinates"][:2]
        dep = feat["properties"]["Depth"]
        key = (round(lon, 7), round(lat, 7))
        if key in pts and abs(pts[key] - dep) > 1e-6:
            conflict += 1
            pts[key] = (pts[key] + dep) / 2.0  # 冲突取均值 (本数据仅 1 组: -6.9/-6.8)
        else:
            pts[key] = dep
    lon = np.array([k[0] for k in pts])
    lat = np.array([k[1] for k in pts])
    dep = np.array(list(pts.values()))
    print(f"水深点: 原始 {len(data['features'])} → 去重后 {len(dep)} (冲突均值 {conflict} 组)")
    return lon, lat, dep


def load_tunnel_polyline():
    """poly-008 隧道 footprint 顶点序列 (lon,lat), 作为开挖槽走廊轴线"""
    with open(CZML_FILE, "r", encoding="utf-8-sig") as f:
        czml = json.load(f)
    for ent in czml:
        if ent.get("id") == TUNNEL_ID:
            cd = ent["polygon"]["positions"]["cartographicDegrees"]
            return np.column_stack([cd[0::3], cd[1::3]])
    sys.exit(f"czml 中找不到 {TUNNEL_ID}")


def seg_dist(px, py, ax, ay, bx, by):
    """点到线段距离 (向量化), px/py 为网格坐标矩阵"""
    abx, aby = bx - ax, by - ay
    apx, apy = px - ax, py - ay
    denom = abx * abx + aby * aby
    t = np.where(denom > 0, (apx * abx + apy * aby) / np.maximum(denom, 1e-12), 0.0)
    t = np.clip(t, 0.0, 1.0)
    dx = apx - t * abx
    dy = apy - t * aby
    return np.sqrt(dx * dx + dy * dy)


def polyline_dist_grid(px, py, line_utm):
    d = np.full(px.shape, np.inf)
    for i in range(len(line_utm) - 1):
        d = np.minimum(d, seg_dist(px, py,
                                   line_utm[i, 0], line_utm[i, 1],
                                   line_utm[i + 1, 0], line_utm[i + 1, 1]))
    return d


def lonlat_to_utm(lon, lat):
    tr = Transformer.from_crs(CRS.from_epsg(4326), UTM, always_xy=True)
    return tr.transform(lon, lat)


def utm_to_lonlat(x, y):
    tr = Transformer.from_crs(UTM, CRS.from_epsg(4326), always_xy=True)
    return tr.transform(x, y)


def ecef_normals(tri, verts_llh):
    """顶点 ECEF 单位法线: 面法线叉积平均。verts_llh: (N,3) lon/lat/h"""
    WGS84_A = 6378137.0
    WGS84_E2 = 8.1819190842622e-4 / 1.0  # e^2 = f*(2-f)
    f = 1.0 / 298.257223563
    e2 = f * (2 - f)
    lon_r = np.radians(verts_llh[:, 0])
    lat_r = np.radians(verts_llh[:, 1])
    N = WGS84_A / np.sqrt(1 - e2 * np.sin(lat_r) ** 2)
    x = (N + verts_llh[:, 2]) * np.cos(lat_r) * np.cos(lon_r)
    y = (N + verts_llh[:, 2]) * np.cos(lat_r) * np.sin(lon_r)
    z = (N * (1 - e2) + verts_llh[:, 2]) * np.sin(lat_r)
    p = np.column_stack([x, y, z])

    fn = np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]])
    fn_norm = np.linalg.norm(fn, axis=1, keepdims=True)
    fn = fn / np.maximum(fn_norm, 1e-12)
    vn = np.zeros_like(p)
    for k in range(3):
        np.add.at(vn, tri[:, k], fn)
    vn_norm = np.linalg.norm(vn, axis=1, keepdims=True)
    vn = vn / np.maximum(vn_norm, 1e-12)
    return vn


def build_mesh(h2d, lon_g, lat_g, valid, corridor=None):
    """由高度矩阵构建顶点/索引。corridor=None 时普通网格; 提供时强制含走廊格"""
    ny, nx = h2d.shape
    keep = valid if corridor is None else (valid | corridor)
    jj, ii = np.nonzero(keep)
    verts = np.column_stack([lon_g[jj, ii], lat_g[jj, ii], h2d[jj, ii]])
    # 顶点索引映射
    idx_map = -np.ones((ny, nx), dtype=np.int64)
    idx_map[jj, ii] = np.arange(len(verts))
    # Delaunay 三角化 (2D 平面, lon/lat 近似等距比例 → 用米制)
    vx, vy = lonlat_to_utm(verts[:, 0], verts[:, 1])
    tri_all = Delaunay(np.column_stack([vx, vy])).simplices
    # 丢弃长边三角形 (跨孔洞/跨岸)
    e0 = np.hypot(vx[tri_all[:, 1]] - vx[tri_all[:, 0]], vy[tri_all[:, 1]] - vy[tri_all[:, 0]])
    e1 = np.hypot(vx[tri_all[:, 2]] - vx[tri_all[:, 1]], vy[tri_all[:, 2]] - vy[tri_all[:, 1]])
    e2 = np.hypot(vx[tri_all[:, 0]] - vx[tri_all[:, 2]], vy[tri_all[:, 0]] - vy[tri_all[:, 2]])
    ok = np.maximum(np.maximum(e0, e1), e2) <= MAX_EDGE_FACTOR * SPACING_M
    # 再丢弃狭长/退化三角形: 掩膜边界上相邻格点可能几乎重合, 会生成接近垂直的"假陡壁"
    # (垂向夸张后尤其刺眼), 面积小于格网面积 2% 或最短边小于格距 20% 的一律剔除
    cross = ((vx[tri_all[:, 1]] - vx[tri_all[:, 0]]) * (vy[tri_all[:, 2]] - vy[tri_all[:, 0]])
             - (vx[tri_all[:, 2]] - vx[tri_all[:, 0]]) * (vy[tri_all[:, 1]] - vy[tri_all[:, 0]]))
    area = 0.5 * np.abs(cross)
    min_edge = np.minimum(np.minimum(e0, e1), e2)
    ok = ok & (area > 0.02 * SPACING_M * SPACING_M) & (min_edge > 0.2 * SPACING_M)
    tri = tri_all[ok]
    return verts, tri


def round_pack(verts, tri, normals):
    # 归一化→rounding(6位)→再归一化→存6位小数: 保证 JS 加载归一化后满足 Cesium octEncode 容差
    n = np.asarray(normals, dtype=float)
    n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    n = np.round(n, 6)
    n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    return {
        "positions": [[round(a, 6), round(b, 6), round(c, 1)] for a, b, c in verts],
        "normals": [[float(f"{v:.6f}") for v in row] for row in n],
        "indices": tri.astype(int).tolist(),
    }


def main():
    print("=" * 60)
    lon, lat, dep = load_depth_points()
    tunnel = load_tunnel_polyline()

    # 米制坐标
    px, py = lonlat_to_utm(lon, lat)
    tx, ty = lonlat_to_utm(tunnel[:, 0], tunnel[:, 1])

    # 网格四角 (UTM 米制) → 均匀网格 → 转回经纬度
    xs, ys = lonlat_to_utm(
        np.array([BBOX_W, BBOX_E, BBOX_W, BBOX_E]),
        np.array([BBOX_S, BBOX_S, BBOX_N, BBOX_N]))
    x0, x1 = float(min(xs)), float(max(xs))
    y0, y1 = float(min(ys)), float(max(ys))

    nx = int(round((x1 - x0) / SPACING_M)) + 1
    ny = int(round((y1 - y0) / SPACING_M)) + 1
    gx = np.linspace(x0, x1, nx)
    gy = np.linspace(y0, y1, ny)
    GX, GY = np.meshgrid(gx, gy)
    print(f"网格: {nx} x {ny} = {nx * ny} 格, {SPACING_M:.0f}m, "
          f"范围 {BBOX_W:.4f}~{BBOX_E:.4f}E {BBOX_S:.4f}~{BBOX_N:.4f}N")

    # 插值
    interp_lin = LinearNDInterpolator(np.column_stack([px, py]), dep)
    interp_near = NearestNDInterpolator(np.column_stack([px, py]), dep)
    h_lin = interp_lin(GX, GY)
    h_near = interp_near(GX, GY)
    h2d = np.where(np.isnan(h_lin), h_near, h_lin)

    # 距离掩膜: 防外推
    tree = cKDTree(np.column_stack([px, py]))
    dist, _ = tree.query(np.column_stack([GX.ravel(), GY.ravel()]))
    dist = dist.reshape(GX.shape)
    valid = dist <= MASK_DIST_M
    # 走廊 (开挖槽范围)
    d_tun = polyline_dist_grid(GX, GY, np.column_stack([tx, ty]))
    corridor = d_tun <= TRENCH_BUFFER_M
    # 走廊内强制有效 (真实 mesh 也要覆盖隧道沿线, 用最近邻填充)
    valid |= corridor
    print(f"有效格 {valid.sum()} ({valid.mean() * 100:.1f}%), 走廊格 {corridor.sum()}")

    # 基准换算
    h2d = h2d - CD_OFFSET_M

    lon_g, lat_g = utm_to_lonlat(GX, GY)

    # ---- 真实海床 mesh ----
    h_real = np.where(valid, h2d, np.nan)
    verts, tri = build_mesh(h_real, lon_g, lat_g, valid)
    normals = ecef_normals(tri, verts)
    real_out = round_pack(verts, tri, normals)
    print(f"真实海床: {len(verts)} 顶点, {len(tri)} 三角形, "
          f"高程 {verts[:, 2].min():.1f}~{verts[:, 2].max():.1f}m")

    # ---- 开挖槽 mesh ----
    h_trench = np.where(corridor, TRENCH_DEPTH - CD_OFFSET_M, h2d)
    h_trench = np.where(valid, h_trench, np.nan)
    vt, tt = build_mesh(h_trench, lon_g, lat_g, valid, corridor=corridor)
    nt = ecef_normals(tt, vt)
    trench_out = round_pack(vt, tt, nt)
    print(f"开挖剖切: {len(vt)} 顶点, {len(tt)} 三角形")

    for name, obj, meta_extra in [
        ("seabed_real.json", real_out, {"trench": False}),
        ("seabed_trench.json", trench_out, {"trench": True, "trenchDepth": TRENCH_DEPTH,
                                            "trenchBufferM": TRENCH_BUFFER_M}),
    ]:
        obj["meta"] = {
            "spacingM": SPACING_M, "cdOffset": CD_OFFSET_M,
            "maskDistM": MASK_DIST_M,
            "bbox": [BBOX_W, BBOX_E, BBOX_S, BBOX_N],
            "vertexCount": len(obj["positions"]), "triangleCount": len(obj["indices"]),
            "datumNote": "海图水深, 垂直基准未严格换算, 非工程用途",
            **meta_extra,
        }
        path = os.path.join(HERE, name)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
        print(f"写出 {name}: {os.path.getsize(path) / 1e6:.2f} MB")
        # gzip 版（上传部署用; 页面端 DecompressionStream 解压, 回退原 JSON）
        with open(path, "rb") as f:
            raw = f.read()
        gzp = path + ".gz"
        with open(gzp, "wb") as fh, gzip.GzipFile(fileobj=fh, mode="wb", compresslevel=9, mtime=0) as f:
            f.write(raw)
        print(f"写出 {name}.gz: {os.path.getsize(gzp) / 1e6:.2f} MB "
              f"(压缩率 {os.path.getsize(gzp) / os.path.getsize(path):.1%})")

    # ---- 预览图 ----
    if HAS_MPL:
        fig, axes = plt.subplots(1, 2, figsize=(16, 6))
        hm = axes[0].pcolormesh(lon_g, lat_g, np.where(valid, h2d, np.nan),
                                cmap="ocean_r", shading="auto")
        axes[0].plot(tunnel[:, 0], tunnel[:, 1], "r-", lw=1.5, label="隧道 poly-008")
        axes[0].set_title(f"真实海床 {SPACING_M:.0f}m (CD修正 {CD_OFFSET_M}m)")
        fig.colorbar(hm, ax=axes[0], label="高程 m")
        ht = np.where(corridor, TRENCH_DEPTH, np.where(valid, h2d, np.nan))
        hm2 = axes[1].pcolormesh(lon_g, lat_g, ht, cmap="ocean_r", shading="auto")
        axes[1].plot(tunnel[:, 0], tunnel[:, 1], "r-", lw=1.5)
        axes[1].set_title(f"开挖剖切 (走廊 ±{TRENCH_BUFFER_M:.0f}m → {TRENCH_DEPTH}m)")
        fig.colorbar(hm2, ax=axes[1], label="高程 m")
        for ax in axes:
            ax.set_xlabel("lon"); ax.set_ylabel("lat"); ax.legend(loc="upper left", fontsize=8)
        fig.tight_layout()
        prev = os.path.join(HERE, "seabed_preview.png")
        fig.savefig(prev, dpi=110)
        print(f"预览图 {prev}")

    print("=" * 60)
    print("完成。在 global.js 中通过 fetch('data/seabed_real.json') 加载。")


if __name__ == "__main__":
    main()
