<p align="right"><a href="./README.md">English</a> | <a href="./README.zh-TW.md">繁體中文</a> | <strong>简体中文</strong></p>

# StarTalk (星语) — 私人语音、1080p60 屏幕直播与实时聊天室

> 基于 **Cloudflare Workers + Durable Objects** 的轻量级私人开黑/观影语音房。  
> **不用买服务器、不用配数据库**，部署后直接在网页里点几下就能用，支持 **Cloudflare SFU / WebRTC P2P / Agora 声网** 三条线路在房间内不断房热切换。

---

## 界面预览（UI Showcase · v2.3.1）

| 粉彩亮色大厅（Light Mode） | 极简黑白灰暗色大厅（Dark Mode） |
| :---: | :---: |
| ![StarTalk 亮色大厅](./docs/screenshots/lobby-light.jpg) | ![StarTalk 暗色大厅](./docs/screenshots/lobby-dark.jpg) |

| 四人语音房、实时聊天与贴图 | 1080p60 屏幕直播舞台 |
| :---: | :---: |
| ![StarTalk 四人语音房与聊天](./docs/screenshots/room-chat-dark.jpg) | ![StarTalk 屏幕直播舞台](./docs/screenshots/room-stage-light.jpg) |

| 全页音视频设置与麦克风测试 | 手机端双行顶栏与 16:9 宽屏幕舞台 |
| :---: | :---: |
| ![StarTalk 音视频设置](./docs/screenshots/settings-dark.jpg) | <img src="./docs/screenshots/mobile-room-dark.jpg" alt="StarTalk 手机端直播舞台" width="240" /> |

---

## 一、核心功能一览（v2.3.1）

- **全新 v2.3.1 视觉重塑与 18 套双形态动漫头像**：全新左右分栏大厅、全宽无界透明顶栏、统一四级字阶设置页，内置 18 套圆形/出框双形态预设动漫头像与 12 款矢量聊天贴图，兼顾粉彩日间与纯中性深石墨夜间美学。
- **本地 GTCRN AI 深度降噪 & 游戏省资源模式**：在浏览器 AudioWorklet WASM 本地运行神经网络人声降噪（关麦自动释放资源）；内置**游戏省资源模式**（暂停重特效、无人观看时后台直播自动降帧）与**背景仅听直播声音**开关，低配电脑边玩边开麦更流畅。
- **Discord 式实时网络延迟信号灯**：顶栏常驻绿/黄/红/离线信号图标，悬停或轻点即可分辨「我到服务器延迟」「通话线路延迟」「抖动」与「近期丢包」，一眼定位卡顿来源。
- **全房同步点歌台、环境音与互动空间**：支持粘贴 YouTube / B站链接全房同步听歌（说话自动闪避压低音量）、房间环境音、**2D 空间座位（立体声方位拖曳）**以及排队等候时的**战术画布 / 迷你五子棋**。
- **三端稳定性深度加固（147 项自动化测试）**：WASAPI 单窗口收音、远控助手、单次扫描反作弊守护进程全面会话隔离，叠加 GPU 黑屏自愈、闪退状态防误开麦与 147 项自动化回归测试守护。

- **全新 v1.4.0 iOS 原生声网纯语音混血客户端（免费 Apple ID 自签）**：UI、聊天与看直播留于 `WKWebView`，声网语音由原生 Swift `AgoraAudio_iOS`（`RtcBasic`）接管，支持**边刷抖音 / B站 / YouTube 边开黑语音不断麦**，并内置来电 / Siri / AirPods / 后台进程恢复保护；公开版默认**每次打开输入自建服务器网址**，零硬编码个人域名。
- **全平台右键 / 长按秒切音频设备**：电脑右键 / 手机长按「麦克风」「拒听」保留毛玻璃音量滑条，同时整合输入/输出设备快速切换（iOS 直接唤起系统原生 `AVRoutePickerView` 与输入源列表），切换输出不断麦、各端状态实时同步。
- **房主权限升级与聊天强化**：新增房主右键**服务器端强制静音 / 服务器端强制拒听**（重连继承防 F5 绕过）、**12 套预设角色头像**、聊天**引用回复（Reply）**与主播桌面弹幕显示图片贴图。
- **三端深度性能与稳定度优化**：
  - **Web / 后端**：按需懒加载 1.63 MB 声网 SDK、解除外部字体首屏阻塞、手机端去除无效毛玻璃降温省电、Wi-Fi / 5G 切网 3 秒半开连接自愈与 ICE Restart、Worker SQLite 8 条二级索引与 60Hz 远控/画笔写入节流。
  - **Windows 桌面端**：全新常驻原生 C# 反作弊助手 `ac-watch.exe`（零进程创建扫描，告别每 1.5 秒拉起 `tasklist.exe` 造成的游戏微掉帧）、语音浮窗按 `uid` 增量 Diff 零闪烁更新、4K 画布闲置释放显存与 DoH 自动回退。
- **双主题视觉与定制音效管线**：默认粉彩日间模式 + 极简纯中性石墨夜间模式（支持流畅双向抽屉与气泡开关动画、Sound Lab 单色声纹），搭配全套定制操作提示音效；手机端采用通用 `100dvh` 弹性布局，远控横幅外置于 16:9 影片下方单行不挤压画面。

- **三条通话与直播线路（开房前可选，房内随时热切换）**：
  - **Cloudflare SFU**：每月免费 **1,000 GB** 流量，主播只上传 1 份画面即可让多人同时观看。
  - **WebRTC P2P + TURN**：2~4 人直连超低延迟，支持按需订阅与跨网自动 TURN 中继。
  - **Agora 声网（可选）**：每月免费 **10,000 分钟**，适合国内/跨区网络波动时做高稳备用。
- **4 路多视角分屏 & 按需观看**：最多 4 人同时开播同屏观看（3 路自动居中平衡），支持独立切换单路声音焦点与悬停一键放大。
- **Discord 式麦克风测试 & 快捷音量调节**：设置页内置实时电平条自测回声（自测期间自动静音房间麦克风）；底部「麦克风 / 拒听」支持电脑右键 / 手机长按弹出毛玻璃音量滑条。
- **高可用会话与防幽灵保护**：同设备 `clientId` 无感顶号（自动保留房主权限与 `4009` 防互踢）、65 秒 WebSocket 活心跳清理半开僵尸连接，并深度适配 iOS Safari / PWA（Web Audio `GainNode` 音量调节与后台保活）。
- **远程操控（Remote Control）**：观众可一键申请远程操控主播桌面，经主播同意后支持鼠标/键盘操作、中文输入与手机端快捷按键栏；主播可随时按 `Ctrl+Alt+Backspace` 紧急断开。
- **WASAPI 独立窗口收音（Windows 桌面端）**：共享游戏或应用窗口时，支持**仅采集该窗口进程声音（彻底隔离语音频道与其他软件声音）**，并附带直播发送音量增益调节。
- **实时激光笔标注 & 桌面飘屏弹幕**：观众可在直播画面上使用多色激光笔圈画指路（右键/长按换色），聊天消息支持带昵称的飘屏弹幕，且可同步透明穿透叠加到主播桌面。
- **反作弊安全保护（Anti-Cheat Safe Mode）**：自动检测常见反作弊游戏进程，游戏运行期间自动暂停远程操控、桌面穿透画笔/弹幕与单窗口进程收音，保障游戏账号安全，退出游戏后自动恢复。
- **观看端与语音体验**：480p ~ 1080p60 画质切换、**画中画小窗（PiP）**、**鼠标滚轮以指针为中心放大**（支持拖拽平移）、完整/铺满切换、**一键截图到剪贴板**、**全局麦克风开关快捷键**。
- **房主管理与实时聊天**：6 位房间邀请码、一键复制直达链接、**锁定房间**、**请出成员**、**关闭房间**；聊天室支持 `@` 提及、12 款内置矢量贴图、拖拽/粘贴发图与文件（最大 10 MB）以及图片全屏灯箱预览。
- **网页可视化设置向导（`/setup.html`）**：无需手动编辑配置文件或敲 secret 命令，直接在网页界面填入密钥即可生效。

---

## 系统架构图

```mermaid
%%{init: {'flowchart': {'htmlLabels': false, 'nodeSpacing': 36, 'rankSpacing': 54, 'padding': 16}}}%%
flowchart TB
  subgraph Clients["全平台客户端"]
    direction LR
    WEB["Web / 手机 PWA\n原生 ES 模块 · 100dvh\n4 路多视角分屏"]
    WIN["Windows 桌面端\nElectron · WASAPI 内录\nrc-helper · ac-watch\n沙盒语音与弹幕层"]
    IOS["iOS 原生混血端\nWKWebView 界面与观看\n原生 AgoraAudio_iOS\n后台混音语音"]
  end

  subgraph Edge["Cloudflare 边缘后端"]
    direction TB
    WORKER["Cloudflare Worker\n静态资源 · 票据 API\n/setup.html 设置向导"]
    DO["Durable Object: RoomHub\nWS Hibernation\n信令 · 聊天 · 远控"]
    SQLITE[("内置 SQLite\n房间 · 会话 · 管制\n消息 · 10MB 文件")]
    WORKER --> DO
    DO <--> SQLITE
  end

  subgraph Media["可热切换音视频线路"]
    direction TB
    SFU["Cloudflare Calls SFU\n免费 1,000 GB/月\n多人观看直播"]
    P2P["WebRTC P2P + TURN\n超低延迟直连\n按需订阅画面"]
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

## 二、保姆级部署教程（两种方式任选）

### 方案 A（推荐）：5 分钟部署到 Cloudflare Workers（24 小时永久公网，关电脑也能用）

#### 准备条件
1. 一个免费的 [Cloudflare 账号](https://dash.cloudflare.com/sign-up)。
2. 电脑上已安装 [Node.js（建议 v20 及以上）](https://nodejs.org/)。

#### 第 1 步：下载并部署到 Cloudflare Workers
打开终端（Windows 用 PowerShell / CMD，Mac 用 Terminal），依次粘贴以下 4 行命令：
```bash
git clone https://github.com/kenneth98630/startalk.git
cd startalk
npm install
npx wrangler login
```
> 执行 `npx wrangler login` 后会自动打开浏览器，点击 **Allow** 授权登录 Cloudflare 即可。

授权完成后，执行部署命令：
```bash
npx wrangler deploy
```
等待几秒后，终端最后会印出你的专属网址，例如：  
`https://startalk.你的名字.workers.dev`（这就是你的星语网站地址！）。

#### 第 2 步：配置通话线路凭据（`/setup.html`，可选但强烈推荐）
部署好之后，**直接打开首页就能输入昵称免密码建房**。如需启用 Cloudflare SFU 与 TURN 穿透，请打开 `https://你的网址/setup.html`（或点击创建房间界面里的 **「线路凭据配置 →」**）：

1. **填写 Cloudflare SFU 凭据（强烈推荐，免费 1000 GB/月）**：
   - 登录 [Cloudflare Dashboard](https://dash.cloudflare.com) → 左侧菜单 **Realtime** → **Calls** → 点击 **Create** 创建一个 App。
   - 把页面上的 `App ID` 和 `App Secret` 复制粘贴到向导第 1 栏。
2. **填写 Cloudflare TURN 凭据（推荐，让 P2P 在手机/跨网下也能连上）**：
   - 同一个左侧菜单 **Realtime** → **TURN** → 点击 **Create** 创建一个 Key。
   - 把 `TURN Key ID` 和 `API Token` 复制粘贴到向导第 2 栏。
3. **填写 Agora 声网凭据（完全可选，不填也能用）**：
   - 如果需要声网线路，去 [Agora Console](https://console.agora.io) 创建项目并开启 App Certificate，把 32 位 `App ID` 与 `App Certificate` 填入第 3 栏；不需要就留空。
4. 点击底部的 **「保存设置并生效」**，看到绿色成功提示后点击右上角 **「← 返回大厅」**。

> 💡 **提示**：如果你更习惯命令行，也可以用 `npx wrangler secret put CF_SFU_APP_ID` 等命令设置环境变量。

#### 第 3 步：开房 & 拉朋友进来一起玩
1. 在大厅上方切换到 **「创建房间」**，填好昵称、选好头像与默认线路，直接点击 **「建立并进房」**。
2. 进房后点击右上角 `#123456` 邀请码徽章 → **「复制网页链接」** 发给朋友，点开免密码直接进房！
3. 如果某条线路卡顿，房主可直接点击顶部栏当前的线路标签（如 `SFU`），**不断房秒切**到 `P2P 直连` 或 `声网专线`！

---

### 方案 B（零账号体验）：本机电脑一键运行 + 自动生成临时公网链接

如果你不想注册 Cloudflare 账号，也可以直接在自己 Windows 电脑上开房并生成免费公网 HTTPS 链接给手机和朋友：

1. 确保电脑已安装 [Node.js](https://nodejs.org/)，并安装一次 `cloudflared`（用于免费生成临时 HTTPS 隧道，无需登录任何账号）：
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. 双击项目根目录的 **`Start-Room.cmd`**（首次运行会自动 `npm install` 并打开 `http://127.0.0.1:8790`）。
3. 稍等 3~5 秒，终端会印出 `公网临时链接 https://xxxx.trycloudflare.com`。
4. 在网页里直接建房后，点击右上角邀请码里的 **「复制网页链接」**，系统会**自动复制公网 HTTPS 链接**，发给手机或朋友点开就能直接进房！

> ⚠️ 注意：方案 B 关闭电脑或黑框窗口后房间就会停止；如果需要 24 小时长期在线，请使用上面的 **方案 A**。

---

## 三、常见问题（FAQ）

- **Q：P2P 模式下，手机和电脑互相看不到直播画面或连不上？**  
  A：请检查 `/setup.html` 第 2 栏的 **Cloudflare TURN** 是否已配置（仅靠 STUN 在不同运营商或手机移动网络下无法穿透 NAT）。
- **Q：怎么绑定自己的独立域名？**  
  A：不需要修改代码！直接打开 Cloudflare Dashboard → **Workers & Pages** → 找到 `startalk` → **Settings → Domains & Routes → Add → Custom Domain** 输入你的域名即可。
- **Q：如何运行单元测试？**  
  ```bash
  npm test
  ```

---

## 四、可选：打包桌面端 (.exe)、iOS (.ipa) 与 Android 客户端

- **Windows 桌面版（Electron，位于 `desktop/`）**：
  ```bash
  cd desktop
  npm install
  # 指向你部署好的在线网址：
  set TIDE_SERVER_URL=https://你的网址.workers.dev && npm start
  # 或打包成免安装便携版 .exe（含 rc-helper / audio-loopback / ac-watch 三支原生助手）：
  npm run build
  ```
- **iOS 原生混血客户端（位于 `ios/`，免费 Apple ID 可自签）**：
  - 本仓库内置 [build-ios-ipa.yml](./.github/workflows/build-ios-ipa.yml)，可直接在 GitHub **Actions → Build iOS Unsigned IPA → Run workflow** 一键编译未签名 `.ipa`（或直接从 Releases 下载）。
  - `server_url` 留空时，App 每次启动会显示原生服务器输入页让你填入自建网址；若在手动触发时填入自己的 `https://...` 网址，则会编译为直连版 `.ipa`。
  - 使用 **Sideloadly / AltStore / SideStore** 搭配普通免费 Apple ID 即可自签安装（零付费 Entitlements、单一 Bundle ID）。
- **Android 客户端（位于 `android/`）**：
  修改 `android/src/app/startalk/client/MainActivity.java` 中的 `ROOM_URL` 为你的 HTTPS 网址后使用 Android SDK 编译即可。
