<p align="right"><a href="./README.md">English</a> | <a href="./README.zh-TW.md">繁體中文</a> | <strong>简体中文</strong></p>

# StarTalk（星语）— 私人语音、1080p60 屏幕直播与开黑互动房间

> 基于 **Cloudflare Workers + Durable Objects** 打造的轻量级私人语音、1080p60 屏幕直播与互动房间（**不用买服务器、不用配外部数据库**）。  
> 5 分钟部署上线，通过内置网页向导 `/setup.html` 填入凭据即可使用，并支持在房间内不断房热切换 **Cloudflare SFU**、**WebRTC P2P + TURN** 与 **Agora 声网** 三条线路。

---

## 界面预览（`v2.3.1`）

| 粉彩日间大厅（Pastel Light） | 纯中性石墨夜间大厅（Pure Graphite Dark） |
| :---: | :---: |
| ![StarTalk 亮色大厅](./docs/screenshots/lobby-light.jpg) | ![StarTalk 暗色大厅](./docs/screenshots/lobby-dark.jpg) |

| 四人语音房、实时聊天与贴图 | 1080p60 屏幕直播舞台 |
| :---: | :---: |
| ![StarTalk 四人语音房与聊天](./docs/screenshots/room-chat-dark.jpg) | ![StarTalk 屏幕直播舞台](./docs/screenshots/room-stage-light.jpg) |

| 全页设置、AI 深度降噪与试麦 | 手机端精简顶栏与 16:9 舞台 |
| :---: | :---: |
| ![StarTalk 音视频设置](./docs/screenshots/settings-dark.jpg) | <img src="./docs/screenshots/mobile-room-dark.jpg" alt="StarTalk 手机端直播舞台" width="240" /> |

---

## 一、核心功能总览

### 语音通话、AI 降噪与网络监测
- **三条通话线路不断房热切换**：开房前可选，通话中房主随时在顶栏秒切，聊天与房间状态完全保留：
  - **Cloudflare SFU（`cf`）**：每月免费 **1,000 GB** 流量，主播只上传 1 路画面即可供多人同时观看。
  - **WebRTC P2P + TURN（`p2p`）**：2～4 人超低延迟直连，支持固定槽位复用、按需订阅与 Cloudflare TURN 跨网穿透。
  - **Agora 声网（`agora`，可选）**：每月免费 **10,000 分钟**，跨网弱网高稳备用；SDK 按需懒加载不拖慢首屏。
- **本地 GTCRN AI 深度降噪**：在浏览器 AudioWorklet WASM 本地运行神经网络语音降噪，过滤键盘声与环境杂音，关麦后自动释放资源。
- **Discord 式实时网络延迟信号灯**：顶栏常驻绿/黄/红/离线信号图标，鼠标悬停或轻点即可分辨「我到服务器延迟」「通话线路延迟」「语音抖动」与「近期丢包」。
- **快捷音频切换与试麦**：底部「麦克风/拒听」拆分胶囊带独立箭头钮（同时保留右键/长按），即时调音量与热切输入/输出设备；设置页内置回声试麦（试麦期间自动静音房内麦克风）。

### 1080p60 屏幕直播与游戏省资源
- **4 路多视角分屏 & 硬件编码**：支持最多 4 人同时开播同屏观看（480p～1080p60，优先 H.264 显卡硬编），内置独立声音焦点、悬停放大、**实时观看人数头像胶囊**、**画中画（PiP）**、**光标中心滚轮缩放（1×～4×）**、**一键截图到剪贴板**与 **15 秒高光 Clip 缓冲**。
- **游戏省资源模式 & 背景只听直播声音**：专为低配电脑边打游戏边开麦优化——开启后自动暂停重特效、降低背景采样频率、无人观看时后台 P2P 直播自动降至 5 FPS，也可在切回游戏时暂停解码画面、仅保留人声与直播声音。
- **弱网自适应画质与互动工具**：可选弱网自动降档/恢复画质、多色实时**激光笔标注**、带昵称**飘屏弹幕**，以及经主播同意的**远程操控（Remote Control）**（支持键鼠、中文 IME 输入、手机快捷按键栏，主播随时可按 `Ctrl+Alt+Backspace` 紧急断开）。

### 氛围点歌、互动空间与实时聊天
- **全房同步点歌台 & 环境音**：粘贴 YouTube 或 B 站链接即可全房同步听歌（歌单持久化于 SQLite，Worker 休眠不丢失），支持**说话自动闪避压低音量**，另内置多款房间环境音。
- **2D 空间座位 & 排队小游戏**：可随时切换 **2D 空间座位**（拖曳头像调整立体声方位与距离衰减，支持「全房大喊」），或打开共享**战术画布/迷你五子棋**打发排队时间。
- **跨端 30 秒无缝接力（Handoff）**：生成 30 秒静默接力链接，一键把当前通话从电脑瞬移到手机（或反向切换）。
- **实时文字聊天**：WebSocket 聊天室支持 `@` 提及自动补全、**引用回复**、12 款内置矢量贴图、拖拽/粘贴传图与文件（最大 10 MB，原子暂存＋灯箱预览），并具备长对话窗口化渲染。
- **双主题视觉与 18 套头像**：Pastel Light 日间粉彩 × Pure Graphite 纯中性深石墨夜间主题、统一分栏大厅与全宽无界顶栏、**18 套圆形/出框双形态动漫头像**、自定义头像上传与全套 Web Audio 提示音效。

### 多平台客户端与原生安全保护
- **Windows 桌面版（`desktop/`，Electron）**：
  - **WASAPI 单窗口独立收音（`audio-loopback.exe`）**：直播游戏或应用时仅采集该窗口进程声音（彻底隔离语音与其他软件），采用 fail-closed 隐私保护，失败时绝不静默泄露整机声音。
  - **单次扫描反作弊安全模式（`ac-watch.exe`）**：常驻原生 C# 进程扫描器（`CreateToolhelp32Snapshot`），零掉帧自动检测反作弊游戏并暂停远控、桌面穿透叠加层与单窗口收音，同时零点击显示当前游玩中的游戏状态。
  - **沙盒桌面叠加层与 GPU 自愈**：透明穿透语音浮窗与弹幕/激光笔叠加层（具备确定性 Ready ACK 与崩溃自愈）、全局麦克风快捷键，以及 GPU 黑屏自动恢复机制。
- **iOS 原生混血客户端（`ios/`，免费 Apple ID 自签可用）**：界面、聊天与观看直播留在 `WKWebView`，声网语音由原生 Swift（`AgoraAudio_iOS` / `RtcBasic`）接管，实现**边刷抖音/B站/YouTube 边开黑语音不断麦**；公开版每次启动手动输入自建服务器网址，零硬编码域名。
- **Android 客户端（`android/`）** 与 **手机 PWA**：通用 `100dvh` 响应式界面与精简顶栏，支持原生音频路由切换。

### 房主管理与高可靠架构
- **房主权限与会话自愈**：6 位邀请码、一键直达链接、**锁定房间**、**服务器端强制静音/拒听**（重连继承防 F5 绕过）、**请出成员**、**关闭房间**；同设备 `clientId` 无感顶号、闪退状态即时防误开麦与切网 3 秒自动恢复。
- **网页可视化设置向导（`/setup.html`）** 与 **147 项自动化测试**：浏览器直接填入凭据免敲命令，并具备 147 项自动化回归测试覆盖 Worker SQLite、RTC 竞态、原生 C# 助手与长会话资源边界。

---

## 系统架构图

```mermaid
%%{init: {'flowchart': {'htmlLabels': false, 'nodeSpacing': 34, 'rankSpacing': 50, 'padding': 16}}}%%
flowchart TB
  subgraph Clients["全平台客户端"]
    direction LR
    WEB["Web / 手机 PWA\n原生 ESM · GTCRN AI WASM\n4 路直播 · 点歌 · 2D 空间音"]
    WIN["Windows 桌面端 (Electron)\nrc-controller · loopback-controller\nstage-overlay · ac-watch"]
    IOS["iOS 原生混血端\nWKWebView 界面与观看\n原生 AgoraAudio_iOS\n后台混音语音"]
  end

  subgraph Edge["Cloudflare 边缘后端"]
    direction TB
    WORKER["Cloudflare Worker\n静态资源 · 票据与代理 API\n/setup.html 设置向导"]
    DO["Durable Object: RoomHub\nWS Hibernation · 会话缓存\n信令 · 聊天 · 点歌 · 远控"]
    SQLITE[("内置 SQLite\n房间 · 会话 · 管制 · 歌单\n消息 · 原子 10MB 文件")]
    WORKER --> DO
    DO <--> SQLITE
  end

  subgraph Media["可热切换音视频线路"]
    direction TB
    SFU["Cloudflare Calls SFU\n免费 1,000 GB/月\n多人观看直播"]
    P2P["WebRTC P2P + TURN\n固定槽位复用 · 按需订阅\n低延迟直连"]
    AGORA["Agora 声网（可选）\n免费 10,000 分钟/月\niOS 原生语音"]
  end

  WEB <-->|"HTTPS / WSS"| WORKER
  WIN <-->|"HTTPS / WSS"| WORKER
  IOS <-->|"HTTPS / WSS\n(watchOnly UID)"| WORKER

  WEB <-->|"WebRTC / Agora"| Media
  WIN <-->|"WebRTC / Agora"| Media
  IOS <-->|"原生语音\n(语音 UID)"| AGORA
  IOS -.->|"WKWebView\n观看直播"| Media
```

---

## 二、快速部署教程（两种方式任选）

### 方案 A（推荐）：5 分钟部署到 Cloudflare Workers（24 小时云端在线）

#### 准备条件
1. 免费的 [Cloudflare 账号](https://dash.cloudflare.com/sign-up)。
2. 电脑已安装 [Node.js（v22 及以上）](https://nodejs.org/)。

#### 第 1 步：下载并部署
```bash
git clone https://github.com/kenneth98630/startalk.git
cd startalk
npm install
npx wrangler login
npx wrangler deploy
```
> 授权完成后，终端会印出你的专属公网网址（例如 `https://startalk.<你的名字>.workers.dev`）。

#### 第 2 步：通过 `/setup.html` 填写线路凭据（推荐）
部署完即可直接进首页免密码开 P2P 房间。如需启用 **Cloudflare SFU** 与 **Cloudflare TURN**，打开 `https://<你的网址>/setup.html`：

1. **Cloudflare SFU（推荐 · 免费 1,000 GB/月）**：Cloudflare Dashboard → **Realtime → Calls → Create** → 粘贴 `App ID` 与 `App Secret`。
2. **Cloudflare TURN（推荐 · 手机/跨网 P2P 穿透）**：**Realtime → TURN → Create** → 粘贴 `TURN Key ID` 与 `API Token`。
3. **Agora 声网（可选）**：到 [Agora Console](https://console.agora.io) 创建项目并开启 App Certificate，粘贴 `App ID` 与 `App Certificate`（不用可留空）。
4. 点击 **「保存设置并生效」** 后返回首页 `/` 即可。

*（也可用 `npx wrangler secret put <KEY>` 设置：`CF_SFU_APP_ID`、`CF_SFU_APP_SECRET`、`CF_TURN_KEY_ID`、`CF_TURN_KEY_SECRET`、`AGORA_APP_ID`、`AGORA_APP_CERTIFICATE`，以及选填的建房密码 `HOST_PIN` 与 B 站高清点歌凭据 `BILI_SESSDATA`。）*

#### 第 3 步：开房邀请朋友
1. 切换到 **「创建房间」**，填好昵称、挑选头像与线路，点 **「建立并进房」**。
2. 点顶栏 `#123456` 邀请码徽章 → **「复制网页链接」** 发给朋友即可免密码直达。
3. 通话中如需换线，房主点顶栏信号/线路胶囊即可在 `SFU`、`P2P`、`Agora` 间不断房热切换。

详细的房内按钮操作与各项设置说明，请参阅 **[GUIDE.md](./GUIDE.md)**。

---

### 方案 B（零账号本机体验）：Windows 一键启动＋免费临时公网链接

1. 安装 [Node.js v22+](https://nodejs.org/) 与 `cloudflared`：
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. 双击项目根目录 **`Start-Room.cmd`**（会自动打开 `http://127.0.0.1:8790` 并印出临时 `https://xxxx.trycloudflare.com` 公网链接）。
3. 建房后点 **「复制网页链接」** 即可自动复制公网 HTTPS 链接发给朋友。

> 注意：方案 B 关闭终端即停止服务；长期 24 小时使用请选 **方案 A**。

---

## 三、常见问题（FAQ）

- **Q：P2P 模式下手机与电脑连不上或看不到画面？**  
  A：请在 `/setup.html` 填好 **Cloudflare TURN**（纯 STUN 在移动网络与部分运营商 NAT 下无法直连）。
- **Q：如何绑定自己的独立域名？**  
  A：进入 Cloudflare Dashboard → **Workers & Pages** → `startalk` → **Settings → Domains & Routes → Add → Custom Domain** 即可，免改代码。
- **Q：如何运行自动化测试（147 项）？**  
  ```bash
  npm test
  ```

---

## 四、可选：编译桌面版 (.exe)、iOS (.ipa) 与 Android 客户端

- **Windows 桌面版（Electron，位于 `desktop/`）**：
  ```bash
  cd desktop
  npm install
  set TIDE_SERVER_URL=https://你的网址.workers.dev && npm start
  # 打包免安装便携版 .exe（自动编译 rc-helper / audio-loopback / ac-watch 三支原生助手）：
  npm run build
  ```
- **iOS 原生混血客户端（位于 `ios/`，免费 Apple ID 可自签）**：
  - 在 GitHub **Actions → Build iOS Unsigned IPA → Run workflow**（[build-ios-ipa.yml](./.github/workflows/build-ios-ipa.yml)）一键编译未签名 `.ipa`。
  - `server_url` 留空为开源手动输入网址模式；填入自己的 `https://...` 网址则编译为直连版。
  - 使用 **Sideloadly / AltStore / SideStore** 搭配免费个人 Apple ID 即可自签安装（单一 Bundle ID、零付费 Entitlements）。
- **Android 客户端（位于 `android/`）**：
  将 `android/src/app/startalk/client/MainActivity.java` 中的 `ROOM_URL` 改为你的 HTTPS 网址后，用 Android SDK 编译即可。
