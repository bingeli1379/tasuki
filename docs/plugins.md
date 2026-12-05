# Plugins

狀態：草稿。方向已確認（D44），匯出形狀、config 寫法、載入失敗的行為已確認（D48），options 驗證、`apiVersion`、命名、依賴寫法已確認（D96），其餘列在「待定」。怎麼寫一個 plugin 見 plugin-development.md。

tracker、store、runner、auth、source 五個角色都可以由第三方寫成 npm 套件。內建的 sqlite、Jira Cloud、claude-cli、codex-cli，官方的 postgres、MySQL、SQL Server、MongoDB、GitHub、GitLab，都與第三方走同一條路，沒有任何第三方拿不到的東西。內建的是 CLI 的依賴；官方的是 `@tasuki/` 底下要用再裝的那些，用 `tasuki plugin add` 裝（D146）。

## 確認的方向

- plugin 是 in-process 的 npm 套件，與 engine 同一個 process。不做獨立 process 加協定的版本。
- 五個角色：tracker（對應 TrackerPort）、store（StorePort，engine 自己的狀態：Run、暫停旗標、帳號、session、個人 API token、source 的同步紀錄）、runner（RunnerPort）、auth（AuthPort，只回答身分；帳號的 access、session、個人 API token 在 store，D89）、source（SourcePort，issue 來源：列 open issue、讀一張與它的留言、留言、關、重開，D154）。source 在 Tracker 頁跟 tracker 放在一起選，選了之後卡片放在 store 那個 plugin 的 tracker，同步由 core 做；它的表單是 `forms.source`。一個套件可以提供一個以上的角色，內建的 `sqlite` 同時是 tracker 與 store（D88），`postgres` 也是兩個都有，tracker 的 `url` 留空時用 store 那條；它跟 Jira 一樣寫心跳，因為好幾台機器連得到同一個資料庫（D66、D130）。
- store 的 migration 由 plugin 自己帶，engine 不寫任何 SQL。
- 一個技術一個套件：`sqlite`、`jira-cloud`、`claude-cli`、`codex-cli`。不按角色切，因為同一個技術可能同時提供多個角色。
- `core` 是公開契約。plugin 只相依 `core`，不 import `server` 或其他 plugin。ports 與它們引用的型別都是公開 API，改簽名是 breaking change。
- `testkit` 提供契約測試（tracker、store、runner、source）。source 的契約要 fixture 會像人一樣開 issue、在背後關 issue，`list` 斷言會等它追上（最多 20 秒）。內建與第三方的實作都要通過同一組。runner 的契約對著一支假的 CLI 跑，假 CLI 由 runner 自己提供，演 `succeed`、`hang`、`no-session` 三種行為（D101）。它跟 `core` 一起發佈到 npm，依賴同一個確切版本的 `core`，測試框架是 peer 的 `vitest`（D96）。
- 第三方 plugin 把 `@tasuki/core` 寫成 `peerDependencies`，用 engine 那一份。engine 用 `instanceof` 認 port 丟的錯誤，plugin 自己帶一份的話 class 對不上（D96）。
- plugin 宣告 `apiVersion`，engine 載入時檢查。
- plugin 是受信任的程式碼，沒有沙箱，見 security-and-auth.md。

## 套件關係

```mermaid
flowchart LR
  server --> core
  server -. "import() at startup" .-> sqlite
  server -. "import() at startup" .-> jira["jira-cloud"]
  server -. "import() at startup" .-> claude["claude-cli"]
  server -. "import() at startup" .-> third["third-party plugin"]
  sqlite --> core
  jira --> core
  claude --> core
  third --> core
  testkit --> core
  sqlite -. "tests" .-> testkit
  third -. "tests" .-> testkit
```

實線是編譯時的相依，虛線是執行時才載入或只在測試用到。`server` 不在編譯時相依任何 plugin。

## 匯出形狀

套件的 default export 是 `core` 提供的 `definePlugin(...)` 的結果。每個角色是一個工廠函式，engine 呼叫它建立實例。簽名細節以程式碼為準。

```ts
// packages/sqlite/src/index.ts
export default definePlugin({
  name: '@tasuki/sqlite',
  apiVersion: 1,
  tracker: (ctx, options) => createSqliteTracker(ctx, options),
  store: (ctx) => createSqliteStore(ctx),
})
```

- 有提供的角色才寫那個 key（`tracker`、`store`、`runner`、`auth`），一個套件可以寫多個。
- `store` 工廠回傳 `StorePort`，engine 啟動時呼叫一次。資料放哪裡、migration 怎麼跑都是 plugin 的事；內建的 sqlite 開 `<dataDir>/store.db`，跟 tracker 的 `tracker.db` 分開；postgres 連 `options.url`，表建在連線落到的那個 schema（D130）。Run 的 log 不歸 store 管，engine 自己寫在 `<dataDir>/logs/`。StorePort 沒有 `close()`：store 可以把連線一直開著，`tasuki pause` 這類短指令做完會自己結束，不等 event loop 清空（D146）。
- `runner` 工廠回傳 `RunnerPort`。engine 對 Agents 頁上的每個 agent 呼叫一次工廠，存檔時重新呼叫，`options` 是那個 agent 的 `options`（D107）。內建的 `@tasuki/fake-runner` 是最小的例子：它跟真的 agent 一樣用 HTTP 打 MCP facade（D63）。`@tasuki/claude-cli` 是第一個真的 runner（S8，D76）：spawn `claude -p`，自己一個 process group，`terminate` 對整個 group 送訊號。
- `ctx` 是 engine 注入的東西：`Clock`、config 所在的資料夾 `configDir`（options 裡的相對路徑對它解析）、解析成絕對路徑的 `dataDir`（tracker 與 source 拿到的是它服務的那個版子的資料夾 `<dataDir>/boards/<id>`）、選填的 `board`（版子 id；自己存卡片的 tracker 要讓每個版子各存各的，借 store 資料庫的 postgres、MySQL、SQL Server、MongoDB 把 schema 或 database 加上 `_<版子 id>`，D155）、`statuses`（邏輯名與 tracker 端 status key 的雙向對照）、選填的 `gitAccess(url)`（網址落在 Repositories 頁上有 SSH key 的一列底下時，回那一列的網址與只帶那把 key 的 ssh 指令，plugin 從 git 拉東西時放進 `GIT_SSH_COMMAND`；沒有就照這台機器的登入，D120）。plugin 不自己取時間，也不自己決定資料放哪裡。port 進出的 status 一律是邏輯名，翻成 tracker 的 key 是 plugin 的事。logger 等第一個需要它的切片再加。
- `options` 是 config 裡該 plugin 的 `options`，`${VAR}` 已經展開；tracker 與 runner 的 `options` 從 store 來，不展開，secret 已經解開。
- 工廠用函式而不是 class，因為注入點就是參數，第三方不用繼承 `core` 的任何東西。
- `forms.tracker` 選填，描述 Tracker 頁要畫的表單（D111）：`fields` 每一欄是 `key`（options 裡的點路徑，例如 `issueTypes.item`）、`label`、`type`（`text`、`textarea`、`secret`、`secrets`、`select`、`list`、`json`、`boolean`；`boolean` 是勾選框，沒勾就不放進 options；`list` 是字串陣列，頁面上一行一個，`json` 是任意 JSON，離開欄位就檢查格式、排版；`secrets` 是名字由人取的一組 secret，`key` 底下每個名字對到一個值，頁面上一列一組，D117）、`required`、`description`、`placeholder`、`choices`（不用查就知道的 `select` 選項）、`multiple`（`select` 可以選好幾個，options 裡存成陣列；必填的在查回來還空著時全部勾起來，D152）、`showWhen`（`{ key, value }`，另一欄是這個值時才顯示、才算必填，藏起來時已存的值照留）、`add`（`list` 或名字對設定的 `json` 物件改成一列一個，`add` 是新增按鈕上的字，例如 `Add plugin`；頁面可以在每列下面放自己的狀態）；`secret` 的欄位與 `secrets` 底下的每個值，engine 都會加密存放、不再顯示（D106）。`forms.runner` 一樣，畫在 Agents 頁上（W7）。`forms.store` 也一樣，畫在 Store 頁上（D131、D132）。欄位標 `narrows` 表示它只縮小 engine 接哪些 item，例如 Jira 的 `assignee`，改它不用清空看板；選填的 `select` 在頁面上多一個清空的選項，文字是它的 `placeholder`，查回來時也不會自動選（D133）。所以選填的 `select` 只用在空著有自己意思、沒有哪個選項等於空著的時候，例如 `assignee` 空著是每個人的卡；空著其實就是某個選項時，例如 claude 的 `auth` 空著就是本機登入，改成必填、把那個選項放進 `defaults`，不然清空的選項會跟那個選項同名、重複出現。表單可以帶 `defaults`，是新加一個時表單的起始值；內建的 claude 與 codex 在 store 沒存過時也用它（D110）。`expand(key, value, ctx)` 選填，`list` 欄位（有 `add`）的一列裝的是一整組時，回傳可以勾來換掉那一列的選項（`value`、`label`、`description`、`unavailable` 寫不能勾的原因），不是就回 `undefined`，例如 claude 的 marketplace（D118）。`choices(options)` 選填，用填到一半的 options 查出 `select` 欄位的選項，例如 Jira 用網址、token 與 project 查 issue type；查不到就丟 `Error`，訊息給填表的人看。存檔時 engine 也用它檢查存的值還查得到（D139）。查回來時，還空著的必填欄位，頁面直接選第一個選項，人還能改（D129）；必填的 `select` 只查到一個選項時，填好就不顯示，沒有東西好問（D152）。沒有 `forms.tracker` 的 tracker plugin，Tracker 頁沒有欄位可填，只能用預設的 options。

## config 怎麼指定

tracker 在 Tracker 頁、其他角色在 config 用 npm 套件名指定 plugin，engine 從 config 所在的資料夾解析套件（跟那個資料夾的專案解析自己的相依一樣），找不到再從 engine 自己安裝的位置解析，再用 `import()` 載入。也可以填 build 好的 plugin 資料夾路徑，不用發佈到 npm；開頭的 `~` 會換成使用者的家目錄，相對路徑從 config 所在的資料夾算，沒有 config 時是家目錄（D112）。內建的 plugin 是 CLI 的依賴，全域裝 CLI 就一起裝好；官方與第三方的裝在 config 旁邊，同名時 config 旁邊的優先（D98）。`tasuki plugin add <套件>` 用 npm 裝進那個資料夾：`--config` 的資料夾，沒帶就是家目錄（D112），沒有 `package.json` 就建一份。Store 頁與 Tracker 頁列出官方 plugin 與這台有沒有裝，沒裝的給安裝指令（D146）。

每個 plugin，內建的也一樣，把 `@tasuki/core` 寫成 `peerDependencies`。npm 會把 peer 一起裝進 config 旁邊，plugin 因此拿到自己的一份 core；core 的錯誤 class（`NotFound`、`StatusConflict` 這些）用 `Symbol.for` 的記號認身分，不靠原型鏈，所以 engine 那份的 `instanceof` 照樣認得（D146）。plugin 自己的設定放在同一層的 `options`，engine 不看內容，原封不動交給工廠。

```jsonc
"tracker": {
  "plugin": "@tasuki/jira-cloud",
  "options": { "baseUrl": "https://example.atlassian.net", "apiToken": "${JIRA_API_TOKEN}" }
}
```

`statuses` 不放進 `options`。規則比對與自動復原是 engine 在讀邏輯名，不是 tracker 私有的設定。

## 載入失敗

套件找不到、default export 不是 `definePlugin` 的結果、`apiVersion` 不相容、缺少 config 要求的角色、工廠丟錯，任何一種都拒絕啟動，錯誤訊息指出是哪個 plugin、哪一步。不跳過，因為少了 tracker、store 或 runner，engine 沒有任何事可做，跳過只會讓人以為它在跑。

## 待定

這些文件裡完全沒有，也沒有被確認過，實作前要先問作者。

1. （已定，D96）plugin 的 options 由 plugin 在工廠裡自己驗，不對就丟錯，走「載入失敗」。給編輯器補全的 JSON Schema 跟 config 的一起決定（plan.md 待釐清 13）。
2. （已定，D95）`doctor` 怎麼把檢查委派給 plugin：`TrackerPort` 與 `RunnerPort` 各有選用的 `doctor`，回傳 `{ level, message, fix? }[]`，`fix` 是讓人自己複製去跑的指令，例如 CLI 的安裝指令（D108）。tracker 拿到規則會走的轉移（邏輯名），自己判斷 workflow 允不允許；runner 自己檢查 CLI 與 `requires`。前綴（哪個 plugin、哪個 agent）由 engine 加。沒實作就是沒東西要檢查。心跳也是 tracker 的選用方法（`readHeartbeats`、`writeHeartbeat`），sqlite 不實作；每顆心跳帶它接誰的 item，判斷撞不撞在 core（D133）。
3. （已定，D96）`apiVersion` 要求完全相等。
4. （已定，D96）第三方套件取 `tasuki-plugin-<名字>` 或 `@<scope>/tasuki-plugin-<名字>`，`@tasuki/` 留給內建的。
5. （已定，D89）`auth` 的內建實作是 `@tasuki/auth-builtin` 與 `@tasuki/auth-http` 兩個套件；不登入是省略 `auth`，不是一個套件。builtin 讀寫 store 裡的帳號與密碼 hash，所以 `auth` 工廠拿到的 `ctx` 多一個 `store`（`AuthContext`）。
6. plugin 的錯誤怎麼回報成 `system` comment 或 log，哪些資訊不能外洩（secret）。
