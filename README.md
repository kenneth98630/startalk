# StarTalk (星语) — 私人语音、1080p60 屏幕直播与实时聊天室

> 基于 **Cloudflare Workers + Durable Objects** 的轻量级私人开黑/观影语音房。  
> **不用买服务器、不用配数据库**，部署后直接在网页里点几下就能用，支持 **Cloudflare SFU / WebRTC P2P / Agora 声网** 三条线路在房间内不断房热切换。

---

## 一、核心功能一览

- **三条通话与直播线路（开房前可选，房内随时热切换）**：
  - **Cloudflare SFU（默认推荐）**：每月免费 **1,000 GB** 流量，主播只上传 1 份画面即可让多人同时观看。
  - **WebRTC P2P + TURN**：2~4 人直连超低延迟，跨网/手机网络自动走 TURN 中继。
  - **Agora 声网（可选）**：每月免费 **10,000 分钟**，适合国内/跨区网络波动时做高稳备用。
- **房主管理**：6 位房间邀请码、一键复制直达链接、**锁定房间（禁止新人加入）**、**请出成员**、**关闭房间**。
- **观看端体验**：480p ~ 1080p60 画质切换、**鼠标滚轮以指针为中心放大**（支持拖拽平移）、完整/铺满切换、**一键截图到剪贴板**。
- **实时文字聊天**：`@` 提及成员、12 款内置矢量贴图、拖拽/粘贴发图与文件（最大 10 MB）、图片全屏灯箱预览。
- **网页可视化设置向导（`/setup.html`）**：无需手动编辑配置文件或敲 secret 命令，直接在网页界面填入密钥即可生效。

---

## 二、保姆级部署教程（5 分钟上线）

### 准备条件
1. 一个免费的 [Cloudflare 账号](https://dash.cloudflare.com/sign-up)。
2. 电脑上已安装 [Node.js（建议 v20 及以上）](https://nodejs.org/)。

---

### 第 1 步：下载并部署到 Cloudflare Workers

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

---

### 第 2 步：打开网页完成初始化设置（`/setup.html`）

用浏览器打开刚刚拿到的网址（例如 `https://startalk.你的名字.workers.dev/setup.html`，或直接打开首页点击顶部的黄色 **「前往设置向导」** 按钮）：

1. **设置房主建房密码（必填）**：
   - 自己想一个至少 4 位的密码（例如 `884820`）。
   - **只有知道这个密码的人可以新建房间**；普通朋友进房只需要你发给他的 6 位邀请码，不需要这个密码。
2. **填写 Cloudflare SFU 凭据（强烈推荐，免费 1000 GB/月）**：
   - 登录 [Cloudflare Dashboard](https://dash.cloudflare.com) → 左侧菜单 **Realtime** → **Calls** → 点击 **Create** 创建一个 App。
   - 把页面上的 `App ID` 和 `App Secret` 复制粘贴到向导第 2 栏。
3. **填写 Cloudflare TURN 凭据（推荐，让 P2P 在手机/跨网下也能连上）**：
   - 同一个左侧菜单 **Realtime** → **TURN** → 点击 **Create** 创建一个 Key。
   - 把 `TURN Key ID` 和 `API Token` 复制粘贴到向导第 3 栏。
4. **填写 Agora 声网凭据（完全可选，不填也能用）**：
   - 如果需要声网线路，去 [Agora Console](https://console.agora.io) 创建项目并开启 App Certificate，把 32 位 `App ID` 与 `App Certificate` 填入第 4 栏；不需要就留空。
5. 点击底部的 **「保存设置并生效」**，看到绿色成功提示后点击右上角 **「← 返回大厅」**。

> 💡 **提示**：如果你更习惯命令行，也可以用 `npx wrangler secret put HOST_PIN` 等命令设置环境变量，网页向导和环境变量都支持。

---

### 第 3 步：开房 & 拉朋友进来一起玩

1. **房主开房**：
   - 在大厅上方切换到 **「创建房间」**。
   - 填好你的昵称、选择头像、输入你刚才设置的**建房密码**、选择默认线路（推荐 `Cloudflare SFU`），点击 **「建立并进房」**。
2. **邀请朋友**：
   - 进房后点击右上角 `#123456` 邀请码徽章，点 **「复制网页链接」** 发给朋友。
   - 朋友点开链接**无需输入任何密码**，填个昵称就能直接进房语音和看你直播！
3. **房内切换线路**：
   - 如果某位朋友觉得某条线路卡顿，房主可以直接点击顶部栏当前的线路标签（如 `SFU`），**不断房秒切**到 `P2P 直连` 或 `声网专线`！

---

## 三、常见问题（FAQ）

- **Q：P2P 模式下，手机和电脑互相看不到直播画面或连不上？**  
  A：请检查 `/setup.html` 第 3 栏的 **Cloudflare TURN** 是否已配置（仅靠 STUN 在不同运营商或手机移动网络下无法穿透 NAT）。
- **Q：怎么绑定自己的独立域名？**  
  A：不需要修改代码！直接打开 Cloudflare Dashboard → **Workers & Pages** → 找到 `startalk` → **Settings → Domains & Routes → Add → Custom Domain** 输入你的域名即可。
- **Q：忘记自己设置的建房密码了怎么办？**  
  A：在项目目录终端执行 `npx wrangler secret put HOST_PIN` 设置一个新密码，或者重新绑定环境变量覆盖。
- **Q：怎么在本地电脑测试运行？**  
  ```bash
  npm install
  npm start
  # 然后打开 http://127.0.0.1:8790/setup.html 初始化
  ```
- **Q：如何运行单元测试？**  
  ```bash
  npm test
  ```

---

## 四、可选：打包桌面端 (.exe) 与 Android 客户端

- **Windows 桌面版（Electron，位于 `desktop/`）**：
  ```bash
  cd desktop
  npm install
  # 指向你部署好的在线网址：
  set TIDE_SERVER_URL=https://你的网址.workers.dev && npm start
  # 或打包成免安装便携版 .exe：
  npm run build
  ```
- **Android 客户端（位于 `android/`）**：
  修改 `android/src/app/startalk/client/MainActivity.java` 中的 `ROOM_URL` 为你的 HTTPS 网址后使用 Android SDK 编译即可。

---

## English Quick Start

1. Deploy to Cloudflare Workers:
   ```bash
   git clone https://github.com/kenneth98630/startalk.git
   cd startalk
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
2. Open `https://<your-worker>.workers.dev/setup.html` to configure your **Host PIN**, **Cloudflare SFU**, **Cloudflare TURN**, and optional **Agora** keys directly in the browser UI.
3. Return to `/`, switch to **Create Room**, enter your Host PIN, and share the 6-digit invite link with friends.
