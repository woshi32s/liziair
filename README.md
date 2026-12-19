<div align="center">

<img src="public/site/img/00-logo.png" alt="LIZI Air" width="96" />

# LIZI Air · 粒子播放器

**用液态折射玻璃与 107 套精选实时视觉形态打造的跨平台歌词演出器**

可登录你自己的音乐平台账号，拉取真实歌单、逐字歌词与音频流，将每一首歌变成可交互、可录制、可设为壁纸的全屏视觉现场。

<p>
  <a href="https://github.com/woshi32s/liziair/releases">
    <img src="https://img.shields.io/github/v/release/woshi32s/liziair?style=flat-square&color=111318&label=Release" alt="Latest Release" />
  </a>
  <a href="https://github.com/woshi32s/liziair/stargazers">
    <img src="https://img.shields.io/github/stars/woshi32s/liziair?style=flat-square&color=d94438&label=Stars" alt="GitHub Stars" />
  </a>
  <a href="https://github.com/woshi32s/liziair/releases">
    <img src="https://img.shields.io/github/downloads/woshi32s/liziair/total?style=flat-square&color=2b6b52&label=Downloads" alt="Total Downloads" />
  </a>
  <a href="#开源协议">
    <img src="https://img.shields.io/badge/License-AGPL--3.0-blue?style=flat-square" alt="License AGPL-3.0" />
  </a>
</p>

<p>
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Android%20%7C%20Web-1f222a?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/Stages-107%20Visual%20Stages-6d28d9?style=flat-square" alt="107 Visual Stages" />
  <img src="https://img.shields.io/badge/Lyrics-YRC%20%E9%80%90%E5%AD%97%20%2F%20LRC-0f7688?style=flat-square" alt="YRC & LRC Lyrics" />
  <img src="https://img.shields.io/badge/Node.js-18%2B%20(%E7%BD%91%E9%A1%B5%E7%AB%AF%E9%9B%B6%E4%BE%9D%E8%B5%96)-339933?style=flat-square" alt="Node.js 18+" />
</p>

<p>
  <a href="#视觉形态画廊">视觉形态画廊</a> ·
  <a href="#界面与核心功能">核心功能</a> ·
  <a href="#下载安装">下载安装</a> ·
  <a href="#多平台音源与账号">多平台音源</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#技术架构与细节">技术细节</a> ·
  <a href="#开源协议">AGPL-3.0 协议</a>
</p>

<br />

<img src="public/site/img/03-now-playing.png" alt="LIZI Air 播放界面" width="92%" />

</div>

---

## 视觉形态画廊

LIZI Air 发行版精选上架 **107 套实时音频驱动的视觉形态（Stages）**，覆盖 3D WebGL 装置、AE 级动力学排版、东方纸墨美学、复古磁带胶片与实验光学；全部实时响应当前歌曲的 **YRC 逐字歌词、BPM 节拍、低频鼓点与专辑封面主色**，并支持手机端 **陀螺仪 3D 视角** 与 **AI 工坊自建形态**。

<table>
  <tr>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/504.jpg" alt="#504 已发送" /><br />
      <b>已发送</b><br />
      <sub>3D 钛金属机身与机械臂运镜，歌词化作实时消息</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/519.jpg" alt="#519 琉璃幻境" /><br />
      <b>琉璃幻境</b><br />
      <sub>极光流体着色器与水晶折射消散梦境</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/558.jpg" alt="#558 98磁带记忆" /><br />
      <b>98磁带记忆</b><br />
      <sub>家用 VHS 录像机寻像器、磁带噪点与光学变焦</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/699.jpg" alt="#699 断时巨刃" /><br />
      <b>断时巨刃</b><br />
      <sub>工业机械 3D 动力学排字与欧拉相机多轴运镜</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/700.jpg" alt="#700 失重建筑" /><br />
      <b>失重建筑</b><br />
      <sub>瑞士粗野主义 3D 建筑构图，20 套导演镜头</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/696.jpg" alt="#696 和纸诗镜" /><br />
      <b>和纸诗镜</b><br />
      <sub>无边暖调和纸上的东方诗意运镜 PV</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/620.jpg" alt="#620 花火摩天轮" /><br />
      <b>花火摩天轮</b><br />
      <sub>夏日祭夜空 3D 发光摩天轮与连环物理烟花</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/666.jpg" alt="#666 拼豆工坊" /><br />
      <b>拼豆工坊</b><br />
      <sub>封面拼豆钉板，漫天小柱飞落拼出每句歌词</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/681.jpg" alt="#681 动能排版" /><br />
      <b>动能排版</b><br />
      <sub>AE 动力学贴片舞台，支持封面取色与绿幕抠像</sub>
    </td>
  </tr>
</table>

<details>
<summary><b>展开查看更多已上架形态（空间装置 · 电影光学 · 瑞士排版 · 暗房实验）</b></summary>

<br />

<table>
  <tr>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/581.jpg" alt="#581 空间玻璃视窗" /><br />
      <sub>空间玻璃视窗 · 3D 悬浮毛玻璃面板</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/570.jpg" alt="#570 血月鸦群" /><br />
      <sub>血月鸦群 · 猩红月夜与 3D 惊飞鸦群</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/568.jpg" alt="#568 重工电锯火花" /><br />
      <sub>重工电锯火花 · 重金属齿轮与切割火花</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/564.jpg" alt="#564 暗房显影" /><br />
      <sub>暗房显影 · 红光暗房显影液相纸画框</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/520.jpg" alt="#520 胶片慢门" /><br />
      <sub>胶片慢门 · 王家卫式抽帧残影漏光</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/664.jpg" alt="#664 深渊标本" /><br />
      <sub>深渊标本 · 黑白封面切片与 X 光套准</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/665.jpg" alt="#665 彩色刊报" /><br />
      <sub>彩色刊报 · 现代彩色刊志案头排版</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/683.jpg" alt="#683 凸镜剧场" /><br />
      <sub>凸镜剧场 · 凸面玻璃镜与曲线变速运镜</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/685.jpg" alt="#685 瑞士拼贴" /><br />
      <sub>瑞士拼贴 · 12×8 网格非对称编辑拼贴</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/686.jpg" alt="#686 光学狭缝" /><br />
      <sub>光学狭缝 · 透镜折射与 RGB 色散扫描</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/690.jpg" alt="#690 达达剪贴" /><br />
      <sub>达达剪贴 · 牛皮纸 8fps 撕边拼贴定格</sub>
    </td>
    <td align="center" width="33.3%">
      <img src="public/forms-labs/previews/001.jpg" alt="#001 粒子歌词" /><br />
      <sub>粒子歌词 · 粒子空间聚散与镜头游走</sub>
    </td>
  </tr>
</table>

</details>

---

## 界面与核心功能

<table>
  <tr>
    <td align="center" width="50%">
      <img src="public/site/img/06-my-albums.png" alt="3D 我的专辑陈列架" /><br />
      <b>我的专辑 · 3D 实体唱片陈列架</b>
    </td>
    <td align="center" width="50%">
      <img src="public/site/img/04-dj-deck.png" alt="音乐实验室双 Deck 混音台" /><br />
      <b>音乐实验室 · 双 Deck 混音台</b>
    </td>
  </tr>
</table>

| 领域 | 功能亮点 |
|---|---|
| **视觉形态与创作** | **107 套精选上架实时视觉形态**，支持实时参数调节、双语/原文歌词切换、手机端陀螺仪 3D 视角；内置 **AI 工坊**，用自然语言即可生成并保存你自己的专属形态。 |
| **视频导出工坊** | 选歌 → 点歌词框选高潮片段 → 选形态与实时调参 → 一键生成 **H.264 + AAC 标准 MP4**（支持 9:16 竖屏 / 16:9 横屏 / 1:1 方形、30/60fps）。桌面端离线渲染，**安卓端采用原生硬件编码直存系统相册**（兼容 3D 与 504 等排版形态）。 |
| **动态桌面壁纸** | Windows 桌面端可将任意播放形态直接渲染为动态桌面底层壁纸，随当前听歌实时律动与切词。 |
| **声学与互动玩法** | **AI 实时人声跟唱**（原唱滑块自由调节伴奏比例）、**360° 空间音频**、**音乐实验室**（双 Deck 搓碟混音）、**歌单世界杯**（一对一淘汰赛选出最爱）、**破环解压**（同心破环 + 音乐潜水闷音互动）。 |
| **跨平台歌单与扩展** | **歌单搬运**（跨平台自动匹配建歌单，酷狗端智能避开无音源空壳优先可播版本）、**本地音乐按需引用**（不复制原文件、不占应用内存，封面/歌词均可选）、**自定义 HTTP API 音源**（兼容 Standard / Netease / Meting / 自定义模板）、**本地插件包导入与扩展仓库**。 |
| **移动端原生体验** | 独立手机版视图（`/m`）+ Android 原生壳：原生横竖屏交叉淡化转场、系统媒体中心/锁屏播放控制、系统媒体库扫描导入、相册直存与一键分享。 |

---

## 1.3.0 更新内容

本次发布 Windows x64 和 Android ARM64 普通版。

- 在 **设置 → 播放与画面 → 环形选歌** 中按分类浏览 52 款样式。左右拖动预览，点「应用」保存。选歌画面已移除样式切换栏。
- 手机横屏可选择经典布局或左右分栏，优化歌词显示和控制按钮的位置。修复旧补丁干扰播放页「更多动效」导致的黑屏问题。
- 「更多」里保留圣诞树挂件，首页入口首次点击后收起。更新圣诞配乐和旋转音效。
- 设置选中项统一使用黑色，视觉形态增加到 107 套。

## 下载安装

| 平台 | 安装包 | GitHub Releases | 夸克网盘 | 百度网盘 |
|---|---|---|---|---|
| **Windows** (x64) | `LIZI-Setup-1.3.0.exe` | [下载 1.3.0](https://github.com/woshi32s/liziair/releases/download/v1.3.0/LIZI-Setup-1.3.0.exe) | [夸克下载](https://pan.quark.cn/s/6c6e65f3ee4c) | [百度下载](https://pan.baidu.com/s/1crtOz-RxF6YyKLn9uxykWQ?pwd=lizi) |
| **Android** (ARM64) | `LIZI-Android-1.3.0-arm64-v8a.apk` | [下载 1.3.0](https://github.com/woshi32s/liziair/releases/download/v1.3.0/LIZI-Android-1.3.0-arm64-v8a.apk) | [夸克下载](https://pan.quark.cn/s/6c6e65f3ee4c) | [百度下载](https://pan.baidu.com/s/1crtOz-RxF6YyKLn9uxykWQ?pwd=lizi) |

- 百度网盘提取码：**`lizi`**；夸克网盘直链打开无需提取码（网盘由作者手动更新，请核对文件名和版本号）。
- Windows 安装包未签名。Android 安装包使用项目的调试证书签名，仅支持 arm64-v8a。覆盖安装要求新旧版本签名一致。

---

## 多平台音源与账号

入口位于 **设置 → 平台账号 / 平台管理**，全部凭证仅保存在本机，不上传任何第三方服务器：

| 音源 | 登录与使用说明 |
|---|---|
| **网易云音乐** | App 扫码登录（支持状态轮询与自动刷新），被风控时可粘贴 `MUSIC_U` Cookie；登录后自动解锁 YRC 逐字歌词。 |
| **QQ 音乐** | 支持 QQ 音乐 / 手机 QQ / 微信三种扫码渠道。 |
| **酷狗音乐** | 支持 **酷狗音乐** 与 **酷狗概念版** 独立扫码登录，主页统一聚合呈现并可随时切换版本。 |
| **汽水音乐** | 抖音扫码授权（边车需要 Node ≥ 24；受上游接口限制为 30 秒试听片段）。 |
| **波点音乐** | 扫码登录（未登录 30 秒试听，播放仅放行中国大陆网络）。 |
| **本地音乐** | 仅建立索引引用，按需读取原文件不复制音频；支持 MP3 / FLAC / WAV / M4A / OGG / AAC / OPUS，封面与 LRC/YRC 歌词均可选。 |
| **自定义 API** | 支持接入自建或第三方 HTTP 音乐接口（`Standard JSON` / `NeteaseCloudMusicApi` / `Meting` / `自定义 URL 模板`），服务端代理转发 Range 音频零 CORS 障碍。 |

---

## 快速开始

### 网页版运行（服务端零 npm 依赖）

要求 **Node.js 18+**（使用内置 `fetch`）。Windows 用户可直接双击 **`start.cmd`**，或终端执行：

```powershell
node server.mjs
```

> 端口默认**自动分配**（避免与 Windows 系统保留端口冲突），启动后打印访问地址并写入 `.port`。如需固定端口：
> ```powershell
> $env:PORT=8080; node server.mjs
> ```

### 桌面端开发与打包（Electron）

```powershell
npm install
npm start           # 启动 Electron 桌面开发版
npm run dist        # 仅打包 Windows 安装包（不上传）
```

---

## 技术架构与细节

<details>
<summary><b>点击展开：节拍检测算法 · YRC 逐字歌词 · 液态玻璃引擎 · 设计规范 · 目录结构</b></summary>

### 1. 节拍检测器（元数据优先 + 实时相位锁相）
- **BPM 来源**：优先读取歌曲百科接口（`SONG_PLAY_ABOUT_SONG_BASIC → bpm`），约 1 秒返回权威速度且无倍速歧义，结果缓存至 `localStorage`（上限 300 首）。
- **相位对齐（`public/beat.js`）**：三段式实时检测 —— 频谱通量起音检测（1.5s 滑动窗口，阈值 `均值 + 1.15×标准差`，间隔 `>120ms`）→ 自相关测速（60~200 BPM + 谐波压制倍速误判）→ 锁相时钟微调（系数 `0.22`），常见速度误差接近 0，拍间隔抖动约 8ms。

### 2. 歌词引擎（YRC 逐字 / LRC 逐行 + 译文双语）
- 有 YRC 优先走逐字卡拉 OK 点亮（`.ly__c.is-sung`），缺失时平滑退回 LRC 逐行高亮，均支持译文（`ytlrc` / `tlyric`）。
- 播放页「收起 / 展开歌词」共用一条 `grid-template-columns` 560ms 过渡动画，封面左移缩小与歌词面板展开天然同轨；提供「经典 / 聚焦 / 上浮」三套动画模式。
- 匿名状态下上游平台不下发 `yrc` 字段，扫码登录后自动切换为「逐字」。

### 3. 零依赖液态折射玻璃引擎
- `public/assets/liquid-glass.js` + `.css` 运行时按元素尺寸生成位移贴图（R/B 通道分别编码 X/Y 折射偏移），经 `feImage → 3× feDisplacementMap(色散) → feColorMatrix → feBlend(screen)` 滤镜链挂载至 `backdrop-filter`。
- 支持声明式 `.lg-surface` 与顶栏 `bare` 折射条两种模式；Safari / Firefox 自动平滑降级为标准毛玻璃。

### 4. 视觉设计约束
- **字体三族封顶**：`Fraunces`（标题）/ `Geist`（UI 正文）/ `Geist Mono`（数字与时间码）。
- **无 Emoji 图标**：全站统一使用内联单色 SVG `<symbol>` 图标库。
- **OKLCH 令牌化色板 & 4pt 间距体系**：背景光斑纯用 `radial-gradient`，避免大面积 `filter: blur()` 拖慢低性能设备。

### 5. 核心目录结构

```text
music-player/
├── server.mjs               零依赖服务端：多平台路由 / 登录态管理 / 音频与封面代理 / 自定义 API
├── wallpaper-api.mjs        Windows 动态桌面壁纸服务桥
├── start.cmd                Windows 一键启动脚本
├── desktop/
│   ├── main.js              Electron 主进程（托盘 / 桌面壁纸 / 离线视频导出 / 更新）
│   └── plugins-api.mjs      插件沙箱托管、本地导入与远程仓库拉取
├── services/                各音乐平台独立边车服务（netease / qq / kugou / qishui / bodian / kuwo）
└── public/
    ├── index.html           桌面与网页主入口
    ├── m/                   移动端适配层（竖屏排版 / 陀螺仪 / 队列 / 原生桥）
    ├── stages/              精选上架视觉形态舞台集
    ├── studio/              AI 自定义形态工坊
    ├── tools/               视频导出 / 人声跟唱 / 空间音频 / 电脑壁纸 / 歌单世界杯 / 破环解压 / 扩展中心
    ├── local/               本地音乐按需引用索引库与安卓扫描桥
    ├── beat.js              节拍与鼓点实时检测引擎
    ├── player.js            播放引擎、YRC/LRC 解析与封面取色
    └── assets/              零依赖液态玻璃引擎与平台图标
```

### 6. 已知限制
- **液态折射色散**：依赖 Chromium 对 `backdrop-filter: url(#svg)` 的支持；Safari / Firefox 自动降级为普通毛玻璃，功能不受影响。
- **封面取色**：通过同源 `/api/img` 代理避免跨域画布污染。
- **无版权 / VIP 曲目**：上游返回 `url: null` 时自动使用 WebAudio 合成 40 秒和弦演示音轨并标示「演示音轨」，本软件不提供任何绕过会员或付费限制的功能。

</details>

---

## 开源协议

本项目采用 **[GNU Affero General Public License v3.0 (AGPL-3.0)](https://www.gnu.org/licenses/agpl-3.0.html)** 开源协议发布：

- 你可以自由使用、学习、修改与分发本项目代码；
- **强传染性开源要求**：任何基于本项目修改后分发的衍生程序（包括桌面安装包、Android APK），**以及部署在网络服务器上供他人远程访问的修改版 Web 服务**，都**必须同样以 AGPL-3.0 协议公开完整源代码**并保留原作者版权与协议声明；
- 协议仅约束软件源代码与衍生作品，不影响普通用户日常听歌或使用「视频导出」功能生成的个人视频文件。

## 法律与免责声明

- 本项目在 AI 辅助下开发，仍可能存在未发现的问题，使用时请自行评估。
- 本项目仅展示播放动效、视觉形态与工程实现，**不提供、不存储、不分发任何音乐版权内容**；应用内呈现的音频、歌词、封面等素材版权均归各自权利人所有。
- 仓库与源代码仅供个人学习、技术交流与非营利测试使用，请勿用于商业用途或侵犯他人合法权益；因传播、再分发第三方内容产生的责任由使用者自行承担。请尊重数字版权，条件允许时请通过官方渠道支持正版音乐。

## 致谢

圣诞树烟花音效来自 [Rudmer_Rotteveel](https://freesound.org/people/Rudmer_Rotteveel/sounds/334041/)（CC0）。

感谢开源社区的协议研究项目、歌词库维护者，以及所有参与体验和反馈视觉形态的朋友。
