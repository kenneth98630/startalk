<p align="right"><strong>繁體中文</strong> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.en.md">English</a></p>

# StarTalk（星語）— 私人語音、1080p60 螢幕直播與即時聊天室

> 基於 **Cloudflare Workers + Durable Objects** 的輕量級私人開黑／觀影語音房。  
> **不用買伺服器、不用架資料庫**，部署後直接在網頁點幾下就能使用，支援 **Cloudflare SFU / WebRTC P2P / Agora 聲網** 三條線路在房間內不斷房熱切換。

---

## 介面預覽（UI Showcase · v1.3.1）

| 粉彩亮色大廳（Light Mode） | 極簡黑白灰暗色大廳（Dark Mode） |
| :---: | :---: |
| ![StarTalk 亮色大廳](./docs/screenshots/lobby-light.jpg) | ![StarTalk 暗色大廳](./docs/screenshots/lobby-dark.jpg) |

| 四人語音房、即時聊天與貼圖 | 1080p60 螢幕直播舞台 |
| :---: | :---: |
| ![StarTalk 四人語音房與聊天](./docs/screenshots/room-chat-dark.jpg) | ![StarTalk 螢幕直播舞台](./docs/screenshots/room-stage-light.jpg) |

| 全頁音視訊設置與麥克風測試 | 手機端雙行頂欄與 16:9 寬螢幕舞台 |
| :---: | :---: |
| ![StarTalk 音視訊設置](./docs/screenshots/settings-dark.jpg) | <img src="./docs/screenshots/mobile-room-dark.jpg" alt="StarTalk 手機端直播舞台" width="240" /> |

---

## 一、核心功能一覽（v1.3.1）

- **全新 v1.3.1 雙主題視覺重構與客製音效管線**：預設粉彩日間模式 + 質感極簡黑白灰夜間模式（支援流暢主題過渡動畫、Sound Lab 單色聲紋），搭配全套客製化操作提示音效（開關麥、拒聽、開播、進退房與 `@提及`）。
- **手機端緊湊佈局適配**：進房後自動切換雙行頂部控制欄與 16:9 寬螢幕直播舞台，完整容納線路切換、邀請碼、成員與聊天入口。

- **三條通話與直播線路（開房前可選，房內隨時熱切換）**：
  - **Cloudflare SFU**：每月免費 **1,000 GB** 流量，主播只需上傳 1 份畫面即可讓多人同時觀看。
  - **WebRTC P2P + TURN**：2~4 人直連超低延遲，支援按需訂閱與跨網自動 TURN 中繼。
  - **Agora 聲網（選用）**：每月免費 **10,000 分鐘**，適合跨區網路波動時作為高穩備用路線。
- **4 路多視角分屏 & 按需觀看**：最多 4 人同時開播同屏觀看（3 路自動居中平衡），支援獨立切換單路聲音焦點與懸停一鍵放大。
- **Discord 式麥克風測試 & 快捷音量調節**：設置頁內建即時電平條自測回聲（自測期間自動靜音房間麥克風）；底部「麥克風／拒聽」支援電腦右鍵／手機長按彈出毛玻璃音量滑條。
- **高可用會話與防幽靈保護**：同設備 `clientId` 無感頂號（自動保留房主權限與 `4009` 防互踢）、65 秒 WebSocket 活心跳清理半開殭屍連線，並深度適配 iOS Safari / PWA（Web Audio `GainNode` 音量調節與後台保活）。
- **遠端操控（Remote Control）**：觀眾可一鍵申請遠端操控主播桌面，經主播同意後支援滑鼠／鍵盤操作、中文輸入與手機端快捷按鍵列；主播隨時可按 `Ctrl+Alt+Backspace` 緊急斷開。
- **WASAPI 獨立視窗收音（Windows 桌面版）**：分享遊戲或應用程式視窗時，支援**僅採集該視窗進程聲音（徹底隔離語音頻道與其他軟體聲音）**，並附帶直播發送音量增益調節。
- **即時雷射筆標註 & 桌面飄屏彈幕**：觀眾可在直播畫面上使用多色雷射筆圈畫指路（右鍵／長按換色），聊天訊息支援帶暱稱的飄屏彈幕，並可同步透明穿透疊加到主播桌面。
- **反作弊安全保護（Anti-Cheat Safe Mode）**：自動偵測常見反作弊遊戲進程，遊戲執行期間自動暫停遠端操控、桌面穿透畫筆／彈幕與單視窗進程收音，確保遊戲帳號安全，關閉遊戲後自動恢復。
- **觀看端與語音體驗**：480p ~ 1080p60 畫質切換、**畫中畫小窗（PiP）**、**滑鼠滾輪以游標為中心放大**（支援拖曳平移）、完整／鋪滿切換、**一鍵截圖到剪貼簿**、**全域麥克風開關快捷鍵**。
- **房主管理與即時聊天**：6 位數房間邀請碼、一鍵複製直達連結、**鎖定房間**、**請出成員**、**關閉房間**；聊天室支援 `@` 提及、12 款內建向量貼圖、拖曳／貼上傳圖與檔案（最大 10 MB）以及圖片全螢幕燈箱預覽。
- **網頁視覺化設定精靈（`/setup.html`）**：不需手動編輯設定檔或輸入 secret 指令，直接在網頁介面填入憑證即可生效。

---

## 二、保姆級部署教學（兩種方式任選）

### 方案 A（推薦）：5 分鐘部署到 Cloudflare Workers（24 小時永久公網，關電腦也能用）

#### 事前準備
1. 一個免費的 [Cloudflare 帳號](https://dash.cloudflare.com/sign-up)。
2. 電腦已安裝 [Node.js（建議 v20 以上）](https://nodejs.org/)。

#### 第 1 步：下載並部署到 Cloudflare Workers
打開終端機（Windows 用 PowerShell / CMD，Mac 用 Terminal），依序貼上以下 4 行指令：
```bash
git clone https://github.com/kenneth98630/startalk.git
cd startalk
npm install
npx wrangler login
```
> 執行 `npx wrangler login` 後會自動開啟瀏覽器，點擊 **Allow** 授權登入 Cloudflare 即可。

授權完成後，執行部署指令：
```bash
npx wrangler deploy
```
等待幾秒後，終端機最後會印出你的專屬網址，例如：  
`https://startalk.你的名字.workers.dev`（這就是你的星語網站地址！）。

#### 第 2 步：配置通話線路憑證（`/setup.html`，選填但強烈推薦）
部署好之後，**直接打開首頁就能輸入暱稱免密碼建房**。如需啟用 Cloudflare SFU 與 TURN 穿透，請打開 `https://你的網址/setup.html`（或點擊建立房間介面裡的 **「線路憑證配置 →」**）：

1. **填寫 Cloudflare SFU 憑證（強烈推薦，免費 1,000 GB/月）**：
   - 登入 [Cloudflare Dashboard](https://dash.cloudflare.com) → 左側選單 **Realtime** → **Calls** → 點擊 **Create** 建立一個 App。
   - 把頁面上的 `App ID` 與 `App Secret` 複製貼到向導第 1 欄。
2. **填寫 Cloudflare TURN 憑證（推薦，讓 P2P 在手機／跨網環境也能連上）**：
   - 同一個左側選單 **Realtime** → **TURN** → 點擊 **Create** 建立一個 Key。
   - 把 `TURN Key ID` 與 `API Token` 複製貼到向導第 2 欄。
3. **填寫 Agora 聲網憑證（完全選填，不填也能用）**：
   - 如需聲網線路，到 [Agora Console](https://console.agora.io) 建立專案並啟用 App Certificate，把 32 位元 `App ID` 與 `App Certificate` 填入第 3 欄；不需要就留空。
4. 點擊底部的 **「保存設置並生效」**，看到綠色成功提示後點右上角 **「← 返回大廳」**。

> 💡 **提示**：如果你習慣使用指令，也可以透過 `npx wrangler secret put CF_SFU_APP_ID` 等指令設定環境變數。

#### 第 3 步：開房 & 拉朋友進來一起玩
1. 在大廳上方切換到 **「建立房間」**，填好暱稱、選好頭像與預設線路，直接點 **「建立並進房」**。
2. 進房後點右上角 `#123456` 邀請碼徽章 → **「複製網頁連結」** 發給朋友，點開免密碼就能直接進房！
3. 如果某條線路卡頓，房主可直接點擊頂部列目前的線路標籤（例如 `SFU`），**不斷房秒切**到 `P2P 直連` 或 `聲網專線`！

---

### 方案 B（零帳號體驗）：本機電腦一鍵啟動 + 自動產生臨時公網連結

如果不想註冊 Cloudflare 帳號，也可以直接在自己的 Windows 電腦開房並產生免費公網 HTTPS 連結給手機和朋友：

1. 確認電腦已安裝 [Node.js](https://nodejs.org/)，並安裝一次 `cloudflared`（用於免費產生臨時 HTTPS 通道，不需登入任何帳號）：
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. 雙擊專案根目錄的 **`Start-Room.cmd`**（首次執行會自動 `npm install` 並開啟 `http://127.0.0.1:8790`）。
3. 稍等 3~5 秒，終端機會印出 `公网临时链接 https://xxxx.trycloudflare.com`。
4. 在網頁直接建房後，點擊右上角邀請碼裡的 **「複製網頁連結」**，系統會**自動複製公網 HTTPS 連結**，發給手機或朋友點開即可進房！

> ⚠️ 注意：方案 B 關閉電腦或終端視窗後房間就會停止；如需 24 小時長期在線，請使用上面的 **方案 A**。

---

## 三、常見問題（FAQ）

- **Q：P2P 模式下，手機與電腦互相看不到直播畫面或連不上？**  
  A：請確認 `/setup.html` 第 2 欄的 **Cloudflare TURN** 是否已填寫（僅靠 STUN 在不同電信商或手機行動網路下通常無法穿透 NAT）。
- **Q：如何綁定自己的獨立網域？**  
  A：不需修改程式碼！直接進入 Cloudflare Dashboard → **Workers & Pages** → 找到 `startalk` → **Settings → Domains & Routes → Add → Custom Domain** 輸入你的網域即可。
- **Q：如何執行單元測試？**  
  ```bash
  npm test
  ```

---

## 四、選用：打包桌面端 (.exe) 與 Android 客戶端

- **Windows 桌面版（Electron，位於 `desktop/`）**：
  ```bash
  cd desktop
  npm install
  # 指向你部署好的線上網址：
  set TIDE_SERVER_URL=https://你的網址.workers.dev && npm start
  # 或打包成免安裝可攜版 .exe：
  npm run build
  ```
- **Android 客戶端（位於 `android/`）**：
  修改 `android/src/app/startalk/client/MainActivity.java` 中的 `ROOM_URL` 為你的 HTTPS 網址後，使用 Android SDK 編譯即可。
