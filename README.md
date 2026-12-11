# 記帳本

個人記帳 App：手機上用的 PWA（可加入主畫面），離線也能記帳，有網路時自動同步到 Cloudflare，每天自動備份。

## 架構

```
手機 (PWA, React)
  記一筆 → IndexedDB（先存手機，離線也能用）
             ↓ 有網路時自動同步
Cloudflare Worker（同一個網址提供網頁 + /api）
  ├─ D1 資料庫（主要資料，內建 30 天時間點還原）
  ├─ Cron：每天台灣時間 02:00 → 匯出到 R2
  └─ R2：daily/YYYY-MM-DD.json.gz（保留 30 天）、monthly/YYYY-MM.json.gz（永久）
Cloudflare Access：只有白名單 email 能登入
```

| 目錄 | 內容 |
|---|---|
| `apps/web` | PWA 前端（React + Vite + Dexie） |
| `apps/api` | Cloudflare Worker：API、同步、備份排程、D1 migration |
| `packages/shared` | 前後端共用的資料格式與驗證（zod） |

### 同步規則

- 每筆資料的 id 由手機產生（UUID），網路不穩重送也不會重複。
- 每次修改更新 `updated_at`，衝突時以較新的為準。
- 刪除只標記 `deleted_at`，其他裝置才知道要刪。
- 金額存整數、最小單位 ×100（NT$12.50 → `1250`）。
- 伺服器每次寫入都遞增一個全域版本號 `rev`，手機用 cursor 只拉新的變更。

## 本機開發

需要 Node.js 22 以上。

```powershell
npm install
Copy-Item apps/api/.dev.vars.example apps/api/.dev.vars
npm run db:migrate:local
npm run dev
```

打開 http://localhost:5173 。本機沒有 Cloudflare Access，會用 `.dev.vars` 裡的 `DEV_USER_EMAIL` 當作已登入（只在 localhost 生效）。

> Windows 若開啟了「智慧型應用程式控制」，rollup 的原生模組會被擋，所以 `package.json` 用 `overrides` 改用 `@rollup/wasm-node`。

## 部署到 Cloudflare（第一次）

1. 登入：`npx wrangler login`
2. 建立資料庫，把輸出的 `database_id` 貼到 `apps/api/wrangler.jsonc`：
   `npx wrangler d1 create accounting`
3. 建立備份用的 R2 bucket（R2 需要先在 Cloudflare 綁定付款方式，免費額度內不收費）：
   `npx wrangler r2 bucket create accounting-backups`
4. 部署（會先建置網頁、套用 migration）：`npm run deploy`
5. 設定 Cloudflare Access（只有你能登入）：
   - **Workers & Pages → accounting → Settings → Domains & Routes**，在 `workers.dev` 那列選 **Enable Cloudflare Access**。記下跳出來的 **AUD Tag** 和 `xxx.cloudflareaccess.com` 網域。
   - 一鍵開啟只會保護「preview URLs」。到 **Zero Trust → Access → Applications** 編輯這個應用程式，在 Destinations 加上正式網址（Public hostname：`accounting` + `<你的子網域>.workers.dev`）。
   - 預設只能用 Cloudflare 帳號登入。到 **Zero Trust → Settings → Authentication** 新增 **One-time PIN**，並在應用程式的 Login methods 勾選它，手機才能用 email 驗證碼登入。
   - Policy 設成 Allow，Include → Emails → 你的 email。
6. 設定機密（不會進 git）：
   ```powershell
   cd apps/api
   npx wrangler secret put ACCESS_TEAM_DOMAIN   # 例如 myteam.cloudflareaccess.com
   npx wrangler secret put ACCESS_AUD           # 第 5 步的 AUD Tag
   npx wrangler secret put ALLOWED_EMAILS       # 你的 email，多個用逗號分隔
   ```
7. 手機打開網址 → 登入 → 「加入主畫面」。

之後更新只要 `npm run deploy`。

## 還原備份

- **30 天內誤刪**：D1 Time Travel，`npx wrangler d1 time-travel restore accounting --timestamp=<時間>`
- **從 R2 備份檔**：在 Cloudflare 後台下載 `daily/*.json.gz`，解壓後是每張資料表的 JSON。

## 雲端硬碟版（原型）

給其他人用的版本：用 Google 帳號登入，資料存在**使用者自己的** Google 雲端硬碟，
Cloudflare 只放網頁和一個換 token 的小服務，不存任何帳務資料。

- 登入：Worker 的 `/auth/google/*`（`apps/api/src/google.ts`）。refresh token 加密後放在 httpOnly cookie，伺服器不存。
- 權限只要 `drive.file`：App 只看得到自己建立的檔案（非敏感權限，不需要 Google 的安全審查）。
- 儲存：雲端硬碟「記帳本」資料夾裡，每台裝置一個 `device-<id>.json.gz`，內容是那台裝置看到的全部資料。
  每台只寫自己的檔案，所以不會互相覆蓋；讀其他裝置的檔案時逐筆合併，`updated_at` 新的贏
  （`apps/web/src/lib/driveSync.ts`、`lww.ts`）。
- 舊裝置的檔案（重裝 App、重新登入後留下的）：超過 30 天沒更新、內容也都合併過了，就丟到雲端硬碟的垃圾桶
  （一天最多清一次，垃圾桶裡 30 天內可以還原；`driveCleanup.ts`）。
- 用 `vite --mode drive` 開啟；本機資料庫和原本的版本分開（`accounting-drive`）。

### 本機試用

1. [Google Cloud Console](https://console.cloud.google.com/) 建一個專案，然後：
   - 「API 和服務 → 程式庫」啟用 **Google Drive API**
   - 「OAuth 同意畫面」：使用者類型選「外部」，把自己加進「測試使用者」
   - 「憑證 → 建立憑證 → OAuth 用戶端 ID」：類型選「網頁應用程式」，
     已授權的重新導向 URI 填 `http://localhost:5173/auth/google/callback`
2. 把用戶端 ID 和密鑰加進 `apps/api/.dev.vars`（格式見 `.dev.vars.example`），再加一個 `SESSION_SECRET` 和
   `APP_ORIGIN=http://localhost:5173`。
3. `npm run dev:drive`，打開 http://localhost:5173 。

### 從原本的版本搬資料過來

雲端硬碟版「設定 → 從原本的版本匯入」，選下面任一個檔案（`migrate.ts`、`ledgerFile.ts`）：

- 原本版本「設定 → 匯出全部資料」存下的 JSON 檔（正式站要先部署有這個按鈕的版本）
- Cloudflare 後台 R2 `accounting-backups` 裡的 `daily/*.json.gz`（不用重新部署；整個資料庫的備份，會用登入的 email 挑出你的帳本）

雲端硬碟版原本的帳本會被取代：已經記的帳會搬進匯入的帳本，同名的分類、帳戶、店家會合併。
同一個檔案（或之後更新的檔案）可以重複匯入，不會重複，只會更新比較新的資料。

### 正式部署

雲端硬碟版是另一個 Worker：`accounting-drive`（`wrangler.jsonc` 的 `env.drive`），網址
https://accounting-drive.accounting-api.workers.dev 。只提供網頁、`/privacy` 和 `/auth/google/*`，
不綁 D1／R2、沒有備份排程（沒有 D1 時 `/api/*` 一律 404），**不能**放在 Cloudflare Access 後面。

1. Google Cloud Console（和本機開發同一個專案）：
   - 另建一個 OAuth 用戶端（網頁應用程式），重新導向 URI 填
     `https://accounting-drive.accounting-api.workers.dev/auth/google/callback`
   - 品牌頁：首頁 `https://accounting-drive.accounting-api.workers.dev/`、
     隱私權政策 `https://accounting-drive.accounting-api.workers.dev/privacy`、已授權網域 `accounting-api.workers.dev`
   - 目標對象：發布成「正式版」（只用非敏感範圍，不需要審查）
2. `npm run deploy:drive`（打包到 `apps/web/dist-drive` 再部署）
3. 設定機密值（在 `apps/api` 裡執行；`SESSION_SECRET` 用新的亂數，換掉會讓所有人登出）：
   ```
   npx wrangler secret put GOOGLE_CLIENT_ID --env drive
   npx wrangler secret put GOOGLE_CLIENT_SECRET --env drive
   npx wrangler secret put SESSION_SECRET --env drive
   ```
4. 用無痕視窗打開網址，應該看到「用 Google 登入」（看到 Cloudflare 的登入頁就是被 Access 擋到了）。

本機想先看打包後的樣子：`npm run build:drive -w apps/web`，再 `npx wrangler dev --env drive --port 8788 --cwd apps/api`。

### 還沒做

- 和家人共用（要用 Google Picker 讓對方選取共用的資料夾）

## 之後的功能

- 和家人共用帳本（資料表已預留 `ledger_members`；加入新成員時要讓他從 cursor 0 重新同步）
- 預算、多幣別、收據拍照、匯入銀行對帳單
