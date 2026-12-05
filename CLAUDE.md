# Tasuki

後端 engine 定時檢查 tracker（sqlite 或 Jira Cloud），命中規則就派 agent（claude / codex CLI）做事，結果寫回。規則、status 對照、agent 都在一份 config 裡。目前設計文件描述整個產品，不分版本。功能依 `docs/plan.md` 的切片清單，一次一個從畫面做到 DB，做到哪看 plan.md，套件怎麼分看 `docs/architecture.md`。

## 開發之前

先讀文件，理解架構，再動手。從 `docs/README.md` 開始，那裡有閱讀順序與每份文件的狀態。

依任務挑要讀的：

| 任務 | 必讀 |
|---|---|
| 任何任務 | `docs/glossary.md`、`docs/architecture.md` |
| 改 domain、狀態轉移、規則比對 | `docs/state-machine.md`、`docs/data-model.md` |
| 改 storage adapter、DDL | `docs/data-model.md`、`docs/architecture.md`（Ports） |
| 改 config、規則、`doctor` | `docs/config-and-rules.md` |
| 改 MCP tool、verdict 驗證、prompt | `docs/agent-contract.md` |
| 改停止、lease、復原 | `docs/stop-and-recovery.md` |
| 改 workspace 或 git 相關 | `docs/workspace-and-git.md` |
| 改 auth、token、secret、server 綁定 | `docs/security-and-auth.md` |
| 要做取捨 | `docs/decisions.md`（先看有沒有已經定過） |
| 排工作順序 | `docs/plan.md` |

文件沒講到的行為，不要自己編。先指出文件缺什麼，問過之後再補進文件。
標「草稿」的文件欄位還沒確認，標「待驗證」的事實是憑印象寫的，兩者都要先跟作者確認或對現行文件查證，不能當成定案。

## 怎麼開發

- 文件描述整體設計，不分版本（D45）。實作順序只看 `plan.md` 的切片。
- 作者說「已經上線」之前不顧兼容，發 beta 不算上線（D147）：config 欄位、DB schema、API、MCP tool 改了就直接改，不寫轉換、不保留舊路徑，也不寫專門偵測舊寫法的錯誤訊息，舊寫法撞到一般驗證就會報錯。
- 一次做一個功能（切片），從畫面一路做到 DB，做完能在瀏覽器操作再做下一個，不先寫完整層（D41）。
- 每個切片的人操作，看板與使用者 MCP（`packages/server/src/mcp.ts`）都要有，兩邊呼叫同一個 use case（D57）。
- 切片開始前先講清楚這個功能的場景（誰做什麼、畫面看到什麼、資料怎麼變），再往下實作。
- core 只長出該切片需要的型別與規則。DB 的表在用到的切片才寫成 migration。
- 本機跑：根目錄 `pnpm dev`，先整包 build，再同時起 server（`vp pack --watch`，改了自動重 build 重啟）與 web。要分開起：`pnpm build`，然後 `node packages/cli/dist/index.mjs start --config tasuki.config.jsonc`（加 `--host` 讓同一個 wifi 的機器打 IP 進來（D157），也有 `doctor`、`pause [--kill]`、`resume`；不帶 `--config` 讀的是 `~/.tasuki` 的那份，不是根目錄的（D112）；8787，資料在 config 的 `dataDir`，build 過的看板也在 8787 的 `/`）與在 `packages/web` 跑 `pnpm exec vp dev`（5173，要用 `localhost`）。
- Jira：`pnpm test` 與 `pnpm e2e` 不碰真的 Jira，Jira 的邏輯用假的 Jira 測（D145）。要驗 Jira 本身的行為才跑 `pnpm test:jira`（`jira-cloud` 的契約測試）與 `pnpm e2e:jira`（E2E 的 `jira` project），兩者都讀根目錄 `.env` 的 `JIRA_*`，打 KAN 測試 project。`pnpm e2e:jira` 的流程有幾站共用一個 Jira status（D104），`pnpm e2e:jira-direct` 每站各有自己的 status，只跑 board.spec；兩個都接 KAN，一次只能跑一個（D156）。五個核心情境（sqlite、Jira 兩種、GitHub、GitLab）的 E2E 用 `pnpm e2e:core` 依序全跑。跑之前先關掉接著 KAN 的 engine，兩個 engine 會搶同一張 item（D66）。這兩個也分開跑，同時打 KAN 時契約測試曾經等超過 10 秒還搜不到剛建的 item。`pnpm e2e:jira` 開跑前會刪光 KAN 上所有的 item（D83），手動放在 KAN 上的卡跑一次就沒了。
- GitHub：`pnpm test:github`（`github` 的 source 契約）與 `pnpm e2e:github`（E2E 的 `github` project）讀 `GITHUB_TOKEN` 與 `GITHUB_TEST_REPO`（`owner/name`，要有 issues 的寫入權限），打真的 repo。`pnpm test` 只跑假的 GitHub。`e2e:github` 開跑前會把那個 repo 所有 open issue 關掉，契約測試跑完也會關掉自己開的；測試 repo 是 `bingeli1379/test-tasuki-sdd`，token 用 `gh auth token --user bingeli1379` 拿得到（D154）。
- GitLab：`pnpm test:gitlab` 與 `pnpm e2e:gitlab` 一樣，讀 `GITLAB_TOKEN`（api scope）、`GITLAB_TEST_PROJECT`（路徑）與選填的 `GITLAB_URL`（空著是 gitlab.com）。測試 project 是 `bingeli1379/test-tasuki-sdd`（private），token 可以從 `glab auth status --show-token` 拿（D154）。
- postgres：根目錄 `.env` 放 `POSTGRES_URL`，`postgres` 的契約測試與 `init` 的 postgres 測試讀到就跑，讀不到就 skip（CI 不跑，D130）。契約測試每條開自己的 schema、跑完 drop 掉；經過 plugin 載入的那條在 `POSTGRES_URL` 那顆資料庫的 `tasuki` schema 建表、切暫停旗標（D141），所以指向一顆專門測試用的資料庫。本機用的是 `tasuki-postgres` container（55432）。
- MySQL：根目錄 `.env` 放 `MYSQL_URL`（帳號要能建 database），`mysql` 的契約測試讀到就跑，讀不到就 skip（CI 不跑，D146）。每條開自己的 database、跑完 drop 掉。本機用的是 `tasuki-mysql` container（53306）。
- SQL Server：根目錄 `.env` 放 `MSSQL_URL`，寫法是 `Server=host,port;Database=...;User Id=...;Password=...;Encrypt=false`，要加引號，不然 shell 讀 `.env` 會在分號斷掉。`mssql` 的契約測試讀到就跑，讀不到就 skip（CI 不跑，D146）。每條開自己的 schema、跑完 drop 掉。本機用的是 `tasuki-mssql` container（51433，裡面建好 `tasuki` database）。
- MongoDB：根目錄 `.env` 放 `MONGODB_URL`（要加引號，網址裡有 `&`），要是 replica set，單節點就行。`mongodb` 的契約測試讀到就跑，讀不到就 skip（CI 不跑，D146）。每條開自己的 database、跑完 drop 掉。本機用的是 `tasuki-mongo` container（57017，`--replSet rs0`，連線帶 `directConnection=true`）。
- 測試分三層（D55），寫能擋住功能壞掉的，不為了覆蓋率寫：單元測 domain 與 use case，整合測 plugin 契約（`testkit`）與 server（`app.request`、plugin 載入），E2E 每個切片一條主路徑。`pnpm test` 跑前兩層，`pnpm e2e` 要先 `pnpm build`，會自己起 server 與 web（8788/5180，Jira 是 8789/5181）。
- `pnpm check` 包含 `.vue` template 的型別檢查（D53）。`pnpm install` 會裝 pre-commit hook，對 staged 檔案跑 `vp check --fix`。

## 開發之後

有改動就回去更新文件，和程式碼放在同一個 change 裡。

| 改了什麼 | 更新哪份 |
|---|---|
| status、轉移、outcome、不變量 | `state-machine.md`，必要時連同 `config-and-rules.md` 的預設規則 |
| 實體、欄位、DDL | `data-model.md` |
| 元件、port、部署形態、技術棧 | `architecture.md` |
| config 欄位、預設值、驗證規則 | `config-and-rules.md` |
| MCP tool、verdict、Run 的輸入輸出 | `agent-contract.md` |
| 停止、lease、復原、迴圈控制 | `stop-and-recovery.md` |
| workspace、branch 慣例 | `workspace-and-git.md` |
| auth、token、secret | `security-and-auth.md` |
| 新增、推翻、修改一個決定 | `decisions.md`（寫下決定、理由、重新檢視的條件） |
| 新名詞 | `glossary.md` |
| 里程碑進度、待釐清或待驗證項目有了結果 | `plan.md` |

規則：

- 功能做完後，順手把根目錄的 `tasuki.config.jsonc`（作者本機用、不進 git）改成符合最新的格式：拿掉不再讀的欄位、補上新的必填欄位。存在 store 裡的流程設定要作者登入才能改，給他能直接貼的指令。
- 程式碼與文件不一致時，不要默默讓它們分岔。如果是文件寫錯，改文件並在 `decisions.md` 留紀錄。如果是程式碼偏離了設計，先確認設計是否要改。
- 程式碼出現之後，config 的 JSON Schema 與 TS 型別是唯一來源。文件只描述意圖與理由，不複製欄位清單，衝突時回頭修文件。
- 狀態機的每一列轉移與六條不變量都要有對應的測試。改了其中一個，兩邊一起改。
- 驗證完「待驗證」的事實，把結果寫進文件，並從 `plan.md` 的清單移除。
- 圖一律用 mermaid 寫在 markdown 裡。
- 狀態名用邏輯名（kebab-case），顯示名才是 Title Case。

## 慣例

- 文件的內文是繁體中文，識別字、status key、config key 是英文。程式碼註解用英文。
- 所有用到現在時間的地方從 `Clock` 取，不直接呼叫 `Date.now()`。
- item 的 status 只有人、規則的 outcome、自動復原三種來源能改，engine 派出的 agent 沒有任何改 item status 的 tool。使用者透過使用者 MCP 操作的 AI 算是人（D57）。
- 不要把 Jira 或 sqlite 的細節漏進 domain 或 MCP tool 的名稱。
- 檔案依概念命名（`work-unit.ts`、`run.ts`），不放 `types.ts`、`utils.ts` 這類依技術分類的雜物間。依賴只往內，`domain` 不 import `application`。
- 相對路徑 import 不寫副檔名（D43）。
- 下拉選單一律跟按鈕右邊對齊（`:content="{ align: 'end' }"`），碰到畫面左邊時元件會自己往內挪。表單裡的 select 跟欄位一樣寬，不另外設。
- 啟動與每輪 poll 路上的每一支 tracker 請求，都會直接變成人在等的時間。同一份資料在同一段路上只讀一次，例如 jira-cloud 的 `layout()` 與 `activeSprints()`；彼此不相關的請求同時打。新增會在啟動時讀 tracker 的檢查或方法，接到已經共用的那份上，並把它加進 jira-cloud 測試「reads on the way to a start」的流程，重複的請求會在那裡變紅。這個坑踩過兩次（f5535f8、D143）。
- tracker、store、runner、auth、source 都是 plugin。內建的與第三方走同一條載入路徑，不准內建的偷用 `core` 沒公開的東西（D44）。

## 設計取向

核心理念：降低人的認知負擔，但不能因此加重開發者的負擔。兩邊要平衡。

- 人看到的 status、卡片、畫面要合理到不用思考，看名字就知道現在輪到誰、在做什麼。
- 為了這一點，背後的程式可以多做一點事，例如自動復原、自動接回、由 engine 代為轉移。
- 但不為了讓畫面好看，就讓程式繞來繞去、多出一堆特例，那是技術債。
- 取捨時兩邊都算：前台省一次思考，值不值得後台多一個狀態、一條規則、一項要維護的驗證。前台省得多、後台只多一點，就做。後台代價大、前台只省一點點，就不做。
- 兩邊的例子：改名 `ready-to-rework` 前台一眼分得出輪到誰、後台只改命名，做（D32）。新增 `reworking` 要多一個 Jira status 與驗證，前台換不到什麼，不做（D33）。
