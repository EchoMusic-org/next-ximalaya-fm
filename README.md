# 喜马拉雅电台（ximalaya-fm）

EchoMusicNext 插件：接入喜马拉雅开放平台广播电台 API，支持国家台/分类/网络台/省市台浏览与本地搜索收藏，直播流由宿主引擎直接播放。

## 功能

- **分区浏览**：国家台、分类电台、网络台页签 + 省市台（按省份二级选择），页签内支持按名称筛选（180ms 防抖）。
- **全目录搜索**：按台名子串匹配已加载的全量目录（喜马拉雅无电台搜索接口）；点击结果先加入收藏再播放（沿用旧版行为）。
- **我的电台**：收藏列表按收藏顺序展示；删除正在播放的电台会停止播放。
- **收藏联动**：向宿主注册收藏提供者，播放栏红心与插件收藏（我的电台）双向同步；页内新增/取消收藏后底栏状态即时刷新（需宿主 0.1.10+）。
- **播放**：点台即播放，再点停止。播放时按电台 id 实时调开放平台 `get_radios_by_ids` 取候选直播流（64k aac m3u8 优先，24k aac、ts 转码跟随），候选列表整体交给宿主，首个流加载失败自动切换下一个；播放栏、音量、系统媒体键均由宿主原生驱动，直播自动禁用进度条并显示「直播」标识。
- **目录缓存**：分类/省份/各页签电台按 UTC 自然日缓存在插件私有存储（当日命中跳过联网，过期回写；过期缓存仍可离线兜底）；头部按钮可手动强制刷新。
- **签名链路**：开放平台官方测试应用密钥 + `sig` 签名（字典序拼接 → Base64 → HMAC-SHA1 → MD5）。QJSEngine 无 Web Crypto/TextEncoder/btoa，UTF-8/Base64/SHA-1/HMAC 均为插件内纯 JS 实现（`entry.mjs` 的 `xm-sign` 切片区，`scripts/selftest.mjs` 与 `node:crypto` 对拍）。

## 开发自测与打包

```sh
node scripts/selftest.mjs   # ES2016 门禁 + 签名纯函数对拍 + 实时 API 验证
node scripts/package.mjs    # 打包 dist/ximalaya-fm-<版本>.echomod（store-only ZIP，字节可复现）
```

本地加载：`echomusicnext.exe --plugin-dir <本目录>`（开发目录 manifest 不得携带 `distribution` 字段）。

## 从插件商店安装

待商店索引（`echo-plugins.json`）收录后补充安装链接；索引 `id` 必须与 manifest `id`（`ximalaya-fm`）完全一致。
