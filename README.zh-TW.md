<p align="right"><a href="./README.md">English</a> | <strong>繁體中文</strong> | <a href="./README.zh-CN.md">简体中文</a></p>

# StarTalk（星語）— 私人語音、1080p60 螢幕直播與開黑互動房間

> 基於 **Cloudflare Workers + Durable Objects** 打造的輕量級私人語音、1080p60 螢幕直播與互動房間（**免買伺服器、免架外部資料庫**）。  
> 5 分鐘部署上線，透過內建網頁精靈 `/setup.html` 填入憑證即可使用，並支援在房間內不斷房熱切換 **Cloudflare SFU**、**WebRTC P2P + TURN** 與 **Agora 聲網** 三條線路。

---

## 介面預覽（`v2.3.1`）

| 粉彩日間大廳（Pastel Light） | 純中性石墨夜間大廳（Pure Graphite Dark） |
| :---: | :---: |
| ![StarTalk 亮色大廳](./docs/screenshots/lobby-light.jpg) | ![StarTalk 暗色大廳](./docs/screenshots/lobby-dark.jpg) |

| 四人語音房、即時聊天與貼圖 | 1080p60 螢幕直播舞台 |
| :---: | :---: |
| ![StarTalk 四人語音房與聊天](./docs/screenshots/room-chat-dark.jpg) | ![StarTalk 螢幕直播舞台](./docs/screenshots/room-stage-light.jpg) |

| 全頁設置、AI 深度降噪與試麥 | 手機端精簡頂欄與 16:9 舞台 |
| :---: | :---: |
| ![StarTalk 音視訊設置](./docs/screenshots/settings-dark.jpg) | <img src="./docs/screenshots/mobile-room-dark.jpg" alt="StarTalk 手機端直播舞台" width="240" /> |

---

## 一、核心功能總覽

### 語音通話、AI 降噪與網路監測
- **三條通話線路不斷房熱切換**：開房前可選，通話中房主隨時於頂欄秒切，聊天與房間狀態完全保留：
  - **Cloudflare SFU（`cf`）**：每月免費 **1,000 GB** 流量，主播只上傳 1 路畫面即可供多人同時觀看。
  - **WebRTC P2P + TURN（`p2p`）**：2～4 人超低延遲直連，支援固定槽位複用、按需訂閱與 Cloudflare TURN 跨網穿透。
  - **Agora 聲網（`agora`，選用）**：每月免費 **10,000 分鐘**，跨網弱網高穩備用；SDK 按需懶加載不拖慢首屏。
- **本機 GTCRN AI 深度降噪**：在瀏覽器 AudioWorklet WASM 本機運行神經網路語音降噪，過濾鍵盤聲與環境雜音，關麥後自動釋放資源。
- **Discord 式即時網路延遲訊號燈**：頂欄常駐綠／黃／紅／離線訊號圖示，滑鼠懸停或輕點即可分辨「我到伺服器延遲」「通話線路延遲」「語音抖動」與「近期丟包」。
- **快捷音訊切換與試麥**：底部「麥克風／拒聽」拆分膠囊附獨立箭頭鈕（同時保留右鍵／長按），即時調音量與熱切輸入／輸出裝置；設置頁內建回聲試麥（試麥期間自動靜音房內麥克風）。

### 1080p60 螢幕直播與遊戲省資源
- **4 路多視角分屏 & 硬體編碼**：支援最多 4 人同時開播同屏觀看（480p～1080p60，優先 H.264 顯卡硬編），內建獨立聲音焦點、懸停放大、**即時觀看人數頭像膠囊**、**畫中畫（PiP）**、**游標中心滾輪縮放（1×～4×）**、**一鍵截圖到剪貼簿**與 **15 秒高光 Clip 緩衝**。
- **遊戲省資源模式 & 背景只聽直播聲音**：專為低配電腦邊打遊戲邊開麥優化——開啟後自動暫停重特效、降低背景取樣頻率、無人觀看時後台 P2P 直播自動降至 5 FPS，亦可於切回遊戲時暫停解碼畫面、僅保留人聲與直播聲音。
- **弱網自適應畫質與互動工具**：可選弱網自動降檔／恢復畫質、多色即時**雷射筆標註**、帶暱稱**飄屏彈幕**，以及經主播同意的**遠端操控（Remote Control）**（支援鍵鼠、中文 IME 輸入、手機快捷鍵列，主播隨時可按 `Ctrl+Alt+Backspace` 緊急斷開）。

### 氛圍點歌、互動空間與即時聊天
- **全房同步點歌台 & 環境音**：貼上 YouTube 或 B 站連結即可全房同步聽歌（歌單持久化於 SQLite，Worker 休眠不丟失），支援**說話自動閃避壓低音量**，另內建多款房間環境音。
- **2D 空間座位 & 排隊小遊戲**：可隨時切換 **2D 空間座位**（拖曳頭像調整立體聲方位與距離衰減，支援「全房大喊」），或開啟共享**戰術畫布／迷你五子棋**打發排隊時間。
- **跨端 30 秒無縫接力（Handoff）**：產生 30 秒靜默接力連結，一鍵把當前通話從電腦瞬移至手機（或反向切換）。
- **即時文字聊天**：WebSocket 聊天室支援 `@` 提及自動補全、**引用回覆**、12 款內建向量貼圖、拖曳／貼上傳圖與檔案（最大 10 MB，原子暫存＋燈箱預覽），並具備長對話視窗化渲染。
- **雙主題視覺與 18 套頭像**：Pastel Light 日間粉彩 × Pure Graphite 純中性深石墨夜間主題、統一分欄大廳與全寬無界頂欄、**18 套圓形／出框雙形態動漫頭像**、自訂頭像上傳與全套 Web Audio 提示音效。

### 多平台客戶端與原生安全保護
- **Windows 桌面版（`desktop/`，Electron）**：
  - **WASAPI 單視窗獨立收音（`audio-loopback.exe`）**：直播遊戲或應用時僅採集該視窗進程聲音（徹底隔離語音與其他軟件），採 fail-closed 隱私保護，失敗時絕不靜默洩漏整機聲音。
  - **單次掃描反作弊安全模式（`ac-watch.exe`）**：常駐原生 C# 進程掃描器（`CreateToolhelp32Snapshot`），零掉幀自動偵測反作弊遊戲並暫停遠控、桌面穿透疊加層與單視窗收音，同時零點擊顯示目前遊玩中的遊戲狀態。
  - **沙盒桌面疊加層與 GPU 自癒**：透明穿透語音浮窗與彈幕／雷射筆疊加層（具確定性 Ready ACK 與崩潰自癒）、全域麥克風快捷鍵，以及 GPU 黑屏自動恢復機制。
- **iOS 原生混血客戶端（`ios/`，免費 Apple ID 自簽可用）**：介面、聊天與觀看直播留在 `WKWebView`，聲網語音由原生 Swift（`AgoraAudio_iOS` / `RtcBasic`）接管，達成**邊刷抖音／B站／YouTube 邊開黑語音不斷麥**；公開版每次啟動手動輸入自建伺服器網址，零硬編碼網域。
- **Android 客戶端（`android/`）** 與 **手機 PWA**：通用 `100dvh` 響應式介面與精簡頂欄，支援原生音訊路由切換。

### 房主管理與高可靠架構
- **房主權限與會話自癒**：6 位邀請碼、一鍵直達連結、**鎖定房間**、**伺服器端強制靜音／拒聽**（重連繼承防 F5 繞過）、**請出成員**、**關閉房間**；同設備 `clientId` 無感頂號、閃退狀態即時防誤開麥與切網 3 秒自動恢復。
- **網頁視覺化設定精靈（`/setup.html`）** 與 **147 項自動化測試**：瀏覽器直接填入憑證免敲指令，並具備 147 項自動化回歸測試覆蓋 Worker SQLite、RTC 競態、原生 C# 助手與長會話資源邊界。

---

## 系統架構圖

```mermaid
%%{init: {'flowchart': {'htmlLabels': false, 'nodeSpacing': 34, 'rankSpacing': 50, 'padding': 16}}}%%
flowchart TB
  subgraph Clients["全平台客戶端"]
    direction LR
    WEB["Web / 手機 PWA\n原生 ESM · GTCRN AI WASM\n4 路直播 · 點歌 · 2D 空間音"]
    WIN["Windows 桌面端 (Electron)\nrc-controller · loopback-controller\nstage-overlay · ac-watch"]
    IOS["iOS 原生混血端\nWKWebView 介面與觀看\n原生 AgoraAudio_iOS\n背景混音語音"]
  end

  subgraph Edge["Cloudflare 邊緣後端"]
    direction TB
    WORKER["Cloudflare Worker\n靜態資源 · 票據與代理 API\n/setup.html 設定精靈"]
    DO["Durable Object: RoomHub\nWS Hibernation · 會話快取\n信令 · 聊天 · 點歌 · 遠控"]
    SQLITE[("內建 SQLite\n房間 · 會話 · 管制 · 歌單\n訊息 · 原子 10MB 檔案")]
    WORKER --> DO
    DO <--> SQLITE
  end

  subgraph Media["可熱切換音視訊線路"]
    direction TB
    SFU["Cloudflare Calls SFU\n免費 1,000 GB/月\n多人觀看直播"]
    P2P["WebRTC P2P + TURN\n固定槽位複用 · 按需訂閱\n低延遲直連"]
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

## 二、快速部署教學（兩種方式任選）

### 方案 A（推薦）：5 分鐘部署到 Cloudflare Workers（24 小時雲端在線）

#### 事前準備
1. 免費的 [Cloudflare 帳號](https://dash.cloudflare.com/sign-up)。
2. 電腦已安裝 [Node.js（v22 以上）](https://nodejs.org/)。

#### 第 1 步：下載並部署
```bash
git clone https://github.com/kenneth98630/startalk.git
cd startalk
npm install
npx wrangler login
npx wrangler deploy
```
> 授權完成後，終端會印出你的專屬公網網址（例如 `https://startalk.<你的名字>.workers.dev`）。

#### 第 2 步：透過 `/setup.html` 填寫線路憑證（推薦）
部署完即可直接進首頁免密碼開 P2P 房間。如需啟用 **Cloudflare SFU** 與 **Cloudflare TURN**，打開 `https://<你的網址>/setup.html`：

1. **Cloudflare SFU（推薦 · 免費 1,000 GB/月）**：Cloudflare Dashboard → **Realtime → Calls → Create** → 貼上 `App ID` 與 `App Secret`。
2. **Cloudflare TURN（推薦 · 手機／跨網 P2P 穿透）**：**Realtime → TURN → Create** → 貼上 `TURN Key ID` 與 `API Token`。
3. **Agora 聲網（選用）**：至 [Agora Console](https://console.agora.io) 建立專案並啟用 App Certificate，貼上 `App ID` 與 `App Certificate`（不用可留空）。
4. 點擊 **「保存設置並生效」** 後返回首頁 `/` 即可。

*（亦可用 `npx wrangler secret put <KEY>` 設定：`CF_SFU_APP_ID`、`CF_SFU_APP_SECRET`、`CF_TURN_KEY_ID`、`CF_TURN_KEY_SECRET`、`AGORA_APP_ID`、`AGORA_APP_CERTIFICATE`，以及選填的建房密碼 `HOST_PIN` 與 B 站高清點歌憑證 `BILI_SESSDATA`。）*

#### 第 3 步：開房邀請朋友
1. 切換至 **「建立房間」**，填好暱稱、挑選頭像與線路，點 **「建立並進房」**。
2. 點頂欄 `#123456` 邀請碼徽章 → **「複製網頁連結」** 發給朋友即可免密碼直達。
3. 通話中如需換線，房主點頂欄訊號／線路膠囊即可在 `SFU`、`P2P`、`Agora` 間不斷房熱切換。

詳細的房內按鈕操作與各項設置說明，請參閱 **[GUIDE.md](./GUIDE.md)**。

---

### 方案 B（零帳號本機體驗）：Windows 一鍵啟動＋免費臨時公網連結

1. 安裝 [Node.js v22+](https://nodejs.org/) 與 `cloudflared`：
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. 雙擊專案根目錄 **`Start-Room.cmd`**（會自動開啟 `http://127.0.0.1:8790` 並印出臨時 `https://xxxx.trycloudflare.com` 公網連結）。
3. 建房後點 **「複製網頁連結」** 即可自動複製公網 HTTPS 連結發給朋友。

> 注意：方案 B 關閉終端即停止服務；長期 24 小時使用請選 **方案 A**。

---

## 三、常見問題（FAQ）

- **Q：P2P 模式下手機與電腦連不上或看不到畫面？**  
  A：請於 `/setup.html` 填妥 **Cloudflare TURN**（純 STUN 在行動網路與部分電信商 NAT 下無法直連）。
- **Q：如何綁定自己的獨立網域？**  
  A：進入 Cloudflare Dashboard → **Workers & Pages** → `startalk` → **Settings → Domains & Routes → Add → Custom Domain** 即可，免改程式碼。
- **Q：如何執行自動化測試（147 項）？**  
  ```bash
  npm test
  ```

---

## 四、選用：編譯桌面版 (.exe)、iOS (.ipa) 與 Android 客戶端

- **Windows 桌面版（Electron，位於 `desktop/`）**：
  ```bash
  cd desktop
  npm install
  set TIDE_SERVER_URL=https://你的網址.workers.dev && npm start
  # 打包免安裝可攜版 .exe（自動編譯 rc-helper / audio-loopback / ac-watch 三支原生助手）：
  npm run build
  ```
- **iOS 原生混血客戶端（位於 `ios/`，免費 Apple ID 可自簽）**：
  - 於 GitHub **Actions → Build iOS Unsigned IPA → Run workflow**（[build-ios-ipa.yml](./.github/workflows/build-ios-ipa.yml)）一鍵編譯未簽名 `.ipa`。
  - `server_url` 留空為開源手動輸入網址模式；填入自己的 `https://...` 網址則編譯為直連版。
  - 使用 **Sideloadly / AltStore / SideStore** 搭配免費個人 Apple ID 即可自簽安裝（單一 Bundle ID、零付費 Entitlements）。
- **Android 客戶端（位於 `android/`）**：
  將 `android/src/app/startalk/client/MainActivity.java` 中的 `ROOM_URL` 改為你的 HTTPS 網址後，以 Android SDK 編譯即可。
