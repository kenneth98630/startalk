<p align="right"><a href="./README.md">English</a> | <strong>繁體中文</strong> | <a href="./README.zh-CN.md">简体中文</a></p>

# StarTalk（星語）— 私人語音、1080p60 螢幕直播與即時聊天室

> 基於 **Cloudflare Workers + Durable Objects** 的輕量級私人開黑／觀影語音房。  
> **不用買伺服器、不用架資料庫**，部署後直接在網頁點幾下就能使用，支援 **Cloudflare SFU / WebRTC P2P / Agora 聲網** 三條線路在房間內不斷房熱切換。

---

## 介面預覽（UI Showcase · v2.3.1）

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

## 一、核心功能一覽（v2.3.1）

- **全新 v2.3.1 視覺重塑與 18 套雙形態動漫頭像**：全新左右分欄大廳、全寬無界透明頂欄、統一四級字階設置頁，內建 18 套圓形／出框雙形態預設動漫頭像與 12 款向量聊天貼圖，兼顧粉彩日間與純中性深石墨夜間美學。
- **本機 GTCRN AI 深度降噪 & 遊戲省資源模式**：在瀏覽器 AudioWorklet WASM 本機運行神經網路人聲降噪（關麥自動釋放資源）；內建**遊戲省資源模式**（暫停重特效、無人觀看時後台直播自動降幀）與**背景只聽直播聲音**開關，低配電腦邊玩邊開麥更流暢。
- **Discord 式即時網路延遲訊號燈**：頂欄常駐綠／黃／紅／離線訊號圖示，懸停或輕點即可分辨「我到伺服器延遲」「通話線路延遲」「抖動」與「近期丟包」，一眼定位卡頓來源。
- **全房同步點歌台、環境音與互動空間**：支援貼上 YouTube／B站連結全房同步聽歌（說話自動閃避壓低音量）、房間環境音、**2D 空間座位（立體聲方位拖曳）**以及排隊等候時的**戰術畫布／迷你五子棋**。
- **三端穩定度深度加固（147 項自動化測試）**：WASAPI 單視窗收音、遠控助手、單次掃描反作弊守護進程全面會話隔離，疊加 GPU 黑屏自癒、閃退狀態防誤開麥與 147 項自動化迴歸測試守護。

- **全新 v1.4.0 iOS 原生聲網純語音混血客戶端（免費 Apple ID 自簽）**：UI、聊天與看直播留於 `WKWebView`，聲網語音由原生 Swift `AgoraAudio_iOS`（`RtcBasic`）接管，支援**邊刷抖音／B站／YouTube 邊開黑語音不斷麥**，並內建來電／Siri／AirPods／背景進程恢復保護；公開版預設**每次開啟輸入自建伺服器網址**，零硬編碼個人網域。
- **全平台右鍵／長按秒切音訊裝置**：電腦右鍵／手機長按「麥克風」「拒聽」保留毛玻璃音量滑條，同時整合輸入／輸出裝置快速切換（iOS 直接喚起系統原生 `AVRoutePickerView` 與輸入源清單），切換輸出不斷麥、各端狀態即時同步。
- **房主權限升級與聊天強化**：新增房主右鍵**伺服器端強制靜音／伺服器端強制拒聽**（重連繼承防 F5 繞過）、**12 套預設角色頭像**、聊天**引用回覆（Reply）**與主播桌面彈幕顯示圖片貼圖。
- **三端深度效能與穩定度優化**：
  - **Web / 後端**：按需懶加載 1.63 MB 聲網 SDK、解除外部字體首屏阻塞、手機端去除無效毛玻璃降溫省電、Wi-Fi／5G 切網 3 秒半開連線自癒與 ICE Restart、Worker SQLite 8 條二級索引與 60Hz 遠控/畫筆寫入節流。
  - **Windows 桌面端**：全新常駐原生 C# 反作弊助手 `ac-watch.exe`（零進程創建掃描，告別每 1.5 秒拉起 `tasklist.exe` 造成的遊戲微掉幀）、語音浮窗按 `uid` 增量 Diff 零閃爍更新、4K 畫布閒置釋放顯存與 DoH 自動回退。
- **雙主題視覺與客製音效管線**：預設粉彩日間模式 + 極簡純中性石墨夜間模式（支援流暢雙向抽屜與氣泡開關動畫、Sound Lab 單色聲紋），搭配全套客製化操作提示音效；手機端採用通用 `100dvh` 彈性佈局，遠控橫幅外置於 16:9 影片下方單行不擠壓畫面。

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

## 系統架構圖

```mermaid
%%{init: {'flowchart': {'htmlLabels': false, 'nodeSpacing': 36, 'rankSpacing': 54, 'padding': 16}}}%%
flowchart TB
  subgraph Clients["全平台客戶端"]
    direction LR
    WEB["Web / 手機 PWA\n原生 ES 模組 · 100dvh\n4 路多視角分屏"]
    WIN["Windows 桌面端\nElectron · WASAPI 內錄\nrc-helper · ac-watch\n沙盒語音與彈幕層"]
    IOS["iOS 原生混血端\nWKWebView 介面與觀看\n原生 AgoraAudio_iOS\n背景混音語音"]
  end

  subgraph Edge["Cloudflare 邊緣後端"]
    direction TB
    WORKER["Cloudflare Worker\n靜態資源 · 票據 API\n/setup.html 設定精靈"]
    DO["Durable Object: RoomHub\nWS Hibernation\n信令 · 聊天 · 遠控"]
    SQLITE[("內建 SQLite\n房間 · 會話 · 管制\n訊息 · 10MB 檔案")]
    WORKER --> DO
    DO <--> SQLITE
  end

  subgraph Media["可熱切換音視訊線路"]
    direction TB
    SFU["Cloudflare Calls SFU\n免費 1,000 GB/月\n多人觀看直播"]
    P2P["WebRTC P2P + TURN\n超低延遲直連\n按需訂閱畫面"]
    AGORA["Agora 聲網（選用）\n免費 10,000 分鐘/月\niOS 原生語音"]
  end

  WEB <-->|"HTTPS / WSS"| WORKER
  WIN <-->|"HTTPS / WSS"| WORKER
  IOS <-->|"HTTPS / WSS\n(watchOnly UID)"| WORKER

  WEB <-->|"WebRTC / Agora"| Media
  WIN <-->|"WebRTC / Agora"| Media
  IOS <-->|"原生語音\n(語音 UID)"| AGORA
  IOS -.->|"WKWebView\n觀看直播"| Media
```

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

## 四、選用：打包桌面端 (.exe)、iOS (.ipa) 與 Android 客戶端

- **Windows 桌面版（Electron，位於 `desktop/`）**：
  ```bash
  cd desktop
  npm install
  # 指向你部署好的線上網址：
  set TIDE_SERVER_URL=https://你的網址.workers.dev && npm start
  # 或打包成免安裝可攜版 .exe（含 rc-helper / audio-loopback / ac-watch 三支原生助手）：
  npm run build
  ```
- **iOS 原生混血客戶端（位於 `ios/`，免費 Apple ID 可自簽）**：
  - 本倉庫內建 [build-ios-ipa.yml](./.github/workflows/build-ios-ipa.yml)，可直接在 GitHub **Actions → Build iOS Unsigned IPA → Run workflow** 一鍵編譯未簽名 `.ipa`（或直接從 Releases 下載）。
  - `server_url` 留空時，App 每次啟動會顯示原生伺服器輸入頁讓你填入自建網址；若在手動觸發時填入自己的 `https://...` 網址，則會編譯為直連版 `.ipa`。
  - 使用 **Sideloadly / AltStore / SideStore** 搭配普通免費 Apple ID 即可自簽安裝（零付費 Entitlements、單一 Bundle ID）。
- **Android 客戶端（位於 `android/`）**：
  修改 `android/src/app/startalk/client/MainActivity.java` 中的 `ROOM_URL` 為你的 HTTPS 網址後，使用 Android SDK 編譯即可。
