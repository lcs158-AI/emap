# 小刘本地云接入

先启动 `D:\AIapp\xiaoliuclouds\tile-server` 的 8010 服务，再在 `emap` 启动 8080 静态服务，勿用 `file://`。

- **页面内叠加（推荐）**：图层工具 🗂️ → ☁️ 加载本地瓦片，勾选后点“加载所选”。不刷新页面，不丢已加载图层、测量结果与当前视图；已加载的图层会标为“已加载”，默认不改视图。
- 指定图层：`AIsea.html?xlc_layers=S2B_JSW_20260927_cog,yh20261120`（整页加载，会重置当前状态）
- 加载全部：`AIsea.html?xlc=1`
- 示例配置：`AIsea.html?config=data/xlc_demo.json`
- 改基址：URL 加 `?xlc=http://IP:8010`，或设 `localStorage.xlc_base`

配置图层用 `type:"xlc"` 与 `id`；原 GeoJSON 写法不变。图斑可点选属性并高亮。服务未启动时会跳过加载。跨源失败先查 8010 的 CORS；线上 HTTPS 直连本地 HTTP 不属于本期范围。
