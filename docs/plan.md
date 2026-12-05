# Plan

狀態：草稿。

## 範圍

這份 plan 描述整個產品，不分版本。實作的順序只看下面的切片清單。

- engine：Poller、規則比對、Run 管理（lease、取消、復原）、結果驗證與轉移。
- plugin：tracker、store、runner、auth、source 五個角色都可以由第三方套件擴充。內建的 sqlite、Jira Cloud、claude-cli、codex-cli 走同一條路（D44，見 plugins.md）。
- MCP facade（http）。
- REST API、auth（不登入、`auth-builtin`、`auth-http`）與 access（`admin`、`maintainer`、`member`）。
- 前端：kanban（讀取與拖拉移動）、item 詳情（task、comment、Run）、Run log、Stop 按鈕。
- CLI：`init`、`doctor`、`start [-d]`、`stop`、`status`、`pause`、`resume`。
- 預設規則與預設 prompt。
- engine 依賴圖排程 task、單張 task 的 kill（M2，見 glossary）。

## 刻意不做

- engine 內建任何 git、GitHub、GitLab 功能，包含自動開 MR（見 workspace-and-git.md）。GitHub Issues、GitLab Issues 的 source plugin 不算：它們只讀 issue、留言、開關 issue，不碰 repo 與 MR（D146、D154）。
- sqlite tracker 的看板不往完整的 tracker 長。它是不用 Jira 也能試用的入口，也是開發時的場地，做到能走完整條流程就停（D146）。

## 還沒決定要不要做

沒有排進切片，做不做、何時做都還沒決定。

- 多 instance、高可用。一個 tracker project 只接一個 engine，要更多 agent 往 runner 擴（D66）。
- sqlite 模式的指派與使用者系統。
- Jira Data Center 的 tracker。plugin 機制出來後，也可以由第三方提供。
- webhook 驅動端（待釐清 10）。
- 卡片就緒檢查：refine 時讓 agent 先看卡片夠不夠清楚，不夠就列問題送 `needs-answers`。先只調 split 的預設 prompt（不清楚就先問、不硬拆）；成效數據顯示 split 常常跑到一半才停下來問時，再用流程設定多開一站，應該不用寫程式（D146）。
- 成效數據：每種卡一次過的比例、rework 幾次、每張花多少 token，用來回答哪種卡適合丟給 engine（D146）。

## 切片

文件描述整體設計，切片只決定做的順序。做法：一次做一個功能，從畫面一路做到 DB（web、REST、use case、port、sqlite），做完作者能在瀏覽器裡操作，再做下一個。core 只長出該切片需要的型別與規則，不預先寫整層。順序的原因與 M1 水平切層被丟掉的經過見 D41。

每個切片的 tracker 部分 sqlite 與 Jira Cloud 一起做，用同一組契約測試驗兩邊，兩邊都能在瀏覽器操作才算完成（D47）。

切片清單是草稿，做到再調。

| # | 切片 | 作者能看到的 |
|---|---|---|
| S0 | 骨架：web、server、sqlite、CI（已完成） | 瀏覽器開頁面，顯示 server 回報的 DB schema 版本 |
| S1 | 建立 item，在看板上看到。含最小的 config 載入、`.env`、plugin 載入（tracker 角色），內建的 `sqlite` 與 `jira-cloud` 都走這條路（已完成） | 新增 item，重新整理後還在，出現在 `refining` 欄；sqlite 與 Jira 測試 project 各做一次 |
| S2 | 人移動 item 的 status（已完成） | 拖拉或按鈕移動；兩邊同時改時顯示衝突 |
| S3 | item 詳情與 comment，含編輯 title 與 body、markdown、附件（已完成，D61） | 點開 item 看內容、改內容、貼圖、留言 |
| S4 | 規則命中，假 runner 跑 split（已完成，D63） | `ready-to-split` 被認領、顯示 Run、結果轉移；lease 過期會復原 |
| S5 | task 與 `split-review` 放行（已完成，D65） | 看到拆出的 task，人放行或打回 |
| S6 | execute：task 狀態與 verdict 驗證（已完成，D69） | item 一路走到 `in-review`、`done` |
| S7a | task 詳情（內文與 comment，含 D67 的原因）、人改 task status（接手、交回、manual 做完）、在 `split-review` 編輯與刪除 task（已完成，D70） | 點開 task 看內容與原因；不用重拆就能修 task |
| S7b | blocked 自動接回、規則 C rework、`in-review` 打回 `ready-to-rework` 的按鈕（已完成，D71） | manual 做完後 item 自己回 `in-progress`；打回後重拆、再進 `split-review` |
| S7c | Stop（hard）、hold（soft）、人移走 item 視為接手、`RUN_CANCELLED`、soft 與 hard 的寬限升級（已完成，D72） | 按 Stop 後 Run 變 cancelled；貼 hold 後 engine 不碰它 |
| S7d | 全域 pause 與 `pause --kill`（已完成，D73；CLI 指令在 S12a，D98） | 暫停後不再起新的 Run |
| S7e | 作者試用 S7 後的回饋：預設規則不用 claim status、刪除 item、人可以改回 done 的 task、人的操作留紀錄、看板與詳情的使用性、沒有回饋的 rework 不開跑（已完成，D74、D75） | 卡片留在原欄掛 Running；按錯能改回；詳情秒開、跟著看板更新 |
| S8 | 真的 claude runner（plugin）、規則的 prompt 與 session、預設 prompt（MCP facade 與 run token 在 S4 就有了）（已完成，D76）。之後補了 prompt 三層與 agent 自帶 plugin、MCP（D77） | 在玩具 repo 上用真的 claude 跑一次 |
| W1 | status 自訂與角色、`handledBy`、站上給人的 `outcomes`，還在檔案裡設定（已完成，D78、D81，custom-workflow.md） | config 加一站，看板多一欄，眼睛和雷達標對 |
| W2 | 規則宣告 `outcomes`（`on` 併進來）、`review` mode（已完成，D84） | 加一站 AI review，agent 依結果把 item 送到不同地方 |
| W3 | store 變成 plugin 角色，sqlite 搬過去，`testkit` 加 store 契約（已完成，D88） | 行為不變，契約測試多一套 |
| S9a | `auth-builtin`、access 與帳號管理、setup token、session cookie 與 CSRF、登入防暴力、`Host` 檢查、`/mcp` 的個人 API token（已完成，D60、D89） | 用 log 裡的 setup token 建第一個 admin、建帳號、改 access、ttl 過期或改 ttl 被踢回登入頁、沒登入打 API 被拒；產生 token 貼進 Claude Code，撤銷後 401 |
| S9c | `auth-http`、開放非 loopback 綁定（`publicUrl`、`allowInsecure`）（已完成，D89、D90） | setup 連結建第一個 admin；admin 貼一串 username 加人，名單上的人用外部帳號登入，刪掉的進不來 |
| W4a | 流程設定（站、角色、task status 對照、規則與 prompt、hold label）進 store，設定頁用表單（只給 `admin` 與 `maintainer`）、熱重載；agent、poll、limits 留在檔案（已完成，D91） | 在網頁上加一站、改規則的 prompt，下一輪就生效；存檔不合法時看到錯在哪 |
| W4b | 流程設定的修改歷史、回到任一版（已完成，D91、D94） | 看得到誰在什麼時候改了什麼，能回到前一版 |
| S10 | `doctor`，含擋第二個 engine 的心跳（已完成，D66、D95） | 啟動前列出 config、plugin、Jira workflow 的問題；同一個 project 已經有別的 engine 在跑時拒絕啟動 |
| S11 | plugin 開發套件：`testkit` 對外發佈、範例 plugin、開發文件（已完成，D96；真的 `npm publish` 在 S14） | 照文件寫出一個第三方 tracker 並通過契約測試 |
| S12a | `tasuki` CLI（`start`、`doctor`、`pause`、`resume`）、內建 plugin 跟著 CLI 裝、engine serve 看板、本機從 tarball 裝得起來（已完成，D98） | 只放一份 config 的資料夾裡 `tasuki start`，瀏覽器開 8787 就是看板 |
| S12b | 互動式 `tasuki init`：選 tracker、agent、要不要登入，Jira 的 issue type 與 link type 向 Jira 查好寫進 config 並附上名稱（D50）；status 對照照舊在設定頁（已完成，D99） | 空資料夾 `tasuki init` 答完問題，直接 `tasuki start` 跑得起來 |
| S12c | container image（本機 build，在 OrbStack 跑），claude-cli 加 `api-key` 與 `oauth-token` 認證（已完成，D100） | `docker run` 起來後用 token 真的派一次 claude |
| S12d | codex runner 與 testkit 的 runner 契約，做到契約測試會過（已完成，D101；作者沒有 Codex 帳號，真的跑留在待驗證） | config 寫 codex 的 agent，`doctor` 與契約測試通過 |
| S13 | engine 依賴圖排程 task、單張 task 的 kill（M2）：`dispatch` mode，跟 `execute` 並存（已完成，D102；Jira 2026-12-05 驗過） | 規則換成 `dispatch`，沒有互相等待的 task 一起跑，task 詳情按 Stop 只停那一張 |
| W5 | 幾站共用同一個 tracker status，item 在哪站記在 store（已完成，D104） | 設定頁把 `refining` 與 `split-done` 都設成 To Do，卡片在兩站之間移動時 Jira 不動、重新整理後還在原站；在 Jira 把卡拖走，看板跟著 Jira |
| W6a | 啟動設定縮到開機必要的第一半：`poll`、`limits` 進 store（實例設定，General 頁只給 admin）、config 檔選用、`dataDir` 預設 `~/.tasuki`、環境變數、齒輪改成下拉選單（已完成，D105） | 空資料夾直接 `tasuki start` 起得來；在 General 頁改 poll，不用重啟就生效 |
| W6b | tracker 進 store、Tracker 頁的表單由 plugin 描述、加密金鑰、secret 只寫不讀、`init` 不再問 tracker（已完成，D105、D106、D111；W7 把 agent 也搬走，`init` 只剩登入與 port） | 在設定頁接上 Jira，token 存完只看得到「已設定」 |
| W7 | Agents 頁：agent 進 store、權限三段、settings JSON、認證三選一、偵測 CLI 給安裝指令、預設 claude 與 codex（已完成，D107、D108、D110） | 不碰檔案，在 Agents 頁把 claude 切成 auto，派一次 Run |
| W8 | 被擋與核准：`--permission-prompt-tool` 接 tasuki MCP、看板的 Approve 與「以後都允許」、不會問人的被擋數到 3 次就停、`permission_denials` 掛在 Run 上、契約多一條（已完成，D107；只有 claude，codex 白名單外照舊拒絕） | 白名單外的指令讓卡片亮「等你核准」，按 Approve 後 agent 接著跑 |
| W9 | 拿掉 mode：規則全部等於 `custom`、`dispatch` 變開關、預設 prompt 變範本（已完成，D109；rework 的行為變成 `needsFeedback` 開關） | 新增規則時從範本選 split，存完的規則沒有 mode 欄位，照樣跑完 |
| T1 | 作者自測的回饋：`init` 問家目錄、指令不看工作目錄（D112）；預設流程最前面多一站 To Do（D113）；預設流程帶 split、execute、rework，`init` 選 agent，全新的 engine 先暫停（D114）；表單欄位的 `showWhen`（D111 後續）；General 頁對齊、textarea 封頂可拉、卡片換欄時飛過去而且舊位置不留殘影、新 agent 從 plugin 的 `defaults` 開始、同一欄可以拖拉排序而換欄的卡排到最下面（D115）、Tracker 與權限的選項改用大家熟的名字、plugin 可以填資料夾路徑與 `~`、換 tracker 被擋時講清楚原因、lease 續約跟著 General 頁改的值（已完成） | 新卡落在 To Do；Agents 頁只看到選中的登入方式要填的那格 |
| T2 | 拿掉 `ready-to-rework`：打回與回答都是留言再移回去，agent 開跑前讀整張卡；dispatch 有新 note 時先起一個 Run 把它變成 task（已完成，D123） | 在 In Review 留言後按 → In Progress，agent 開一張新 task 做完，卡片回到 In Review |
| T3 | 作者跑真的 claude 後的看板回饋：Activity 一行一筆、留言用編輯器、刪自己的留言、看得出誰在講、工具列加標題層級與 link（已完成，D125）；Needs Answers 與 Blocked 都能回覆並繼續（已完成，D124）；改到一半點外面不會關掉設定類視窗（已完成） | 在 Blocked 的卡上留言按一下就送回去，留錯的留言刪得掉 |
| T4 | engine 丟到背景跑：`tasuki start -d`、`stop`、`status`，pid 檔與 log 放在 data dir（已完成，D127） | `tasuki start -d` 回到提示字元，看板照樣開得起來，`tasuki stop` 之後 port 放掉 |
| P1 | postgres store：`@tasuki/postgres` 提供 store 角色，自己帶 migration，通過 `testkit` 的 store 契約。`init` 多問 store 用 sqlite 還是 postgres，postgres 問連線，密碼寫進 `.env`。已經有 config 時重跑 `init` 改成三選一：取消（預設）、只改設定資料留著、清掉這台的本機資料（`secret.key` 與 `.env` 留著）。契約測試讀到 `POSTGRES_URL` 才跑（已完成，D130） | `init` 選 postgres 後 `tasuki start`，帳號與設定都存在 postgres；`init` 改回 sqlite 再改回 postgres，原本的帳號與設定還在 |
| P2 | postgres tracker：同一個 package 提供 tracker 角色，連線沒填時用 store 那條，通過 tracker 契約；Tracker 頁的內建選項多一個 Postgres（已完成，D130） | Tracker 頁選 Postgres，新增的卡重新整理後還在，資料在 postgres 裡 |
| P3 | store 的表單：plugin 多一個 `forms.store`，postgres 用它描述連線；`init` 的 Store 改成通用的問答（sqlite、postgres、Another plugin 填套件名稱 → 照它的 `forms.store` 一格一格問 → 先連一次，連不上重問），secret 欄位的值寫進 `.env`；tracker 沒存過時預設用 store 的 plugin（它有 tracker 的話），Tracker 頁的選項不跟著 store 過濾（已完成，D131） | `init` 選 postgres，起來後 Tracker 頁預設就是 Postgres；寫一個帶 `forms.store` 的第三方 store，`init` 照它的欄位問完就跑得起來 |
| P4 | 在介面上換 store：齒輪底下多一頁 Store，表單是 plugin 的 `forms.store`；存檔先連一次，指標寫進 `dataDir`，比 config 的 `store` 優先，所有 CLI 指令都認它；換過去就是那個 store 自己的世界，空的就跟剛 `init` 完一樣，要建 admin 時先在畫面上給 setup 連結；存完 engine 自己重開（已完成，D131） | 在介面上把 store 從 SQLite 換成 Postgres，照畫面給的連結建 admin，看板起來是新的；換回 SQLite，原本的帳號與設定還在 |
| T5 | `init` 不再問 store：一開始一律是 sqlite，要換到 Store 頁換；config 的 `store` 照樣可以手寫（已完成，D132） | `init` 只問家目錄、登入、port、agent，起來後在 Store 頁換成 Postgres |
| T6 | 只接某個人的卡：Jira 的 Tracker 頁選 assignee，engine 只認領與接回他的 item，看板列他的與沒指派的、切「Everyone's」看全部；詳情頁與使用者 MCP 改指派；跑到一半被改指派視為人接手；心跳照 assignee 分開記（已完成，D133） | Tracker 頁選自己，兩張卡都進 In Progress 只有自己的開跑；詳情頁把它改成沒人，Run 收掉，把另一張指派給自己，它開跑 |
| T7 | 從 Jira 補站：Workflow 頁一鍵把沒對到任何一站的 Jira status 各補一站，照 Jira 看板欄位的順序；流程多一個角色 `unmapped`：沒對到的卡放哪一站，預設跟新卡一樣（已完成，D134） | Jira 有 4 個 status、tasuki 只對到 3 個，沒對到的卡出現在 To Do；按一下補成 4 站，存檔後卡跑到新的那一欄 |
| T8 | 把站推到 Jira：team-managed 的 project 照 tasuki 的站補上 status 與轉移，先預覽要人確認，看板欄位用內部 API 排成站的順序、排完重讀確認，排不好就列出順序請人自己拖；沒有站用到的 status 只列出來，Jira 的公開 API 刪不掉（已完成，D135） | tasuki 多一站 AI Review，按一下 Jira 多一個 status，看板順序跟 tasuki 一樣，卡片拖得過去 |
| T9 | 看板依人篩選：看板上方選要看誰的卡，可多選，含 Unassigned，預設全部，選擇存在瀏覽器；跟 engine 接誰的卡分開；使用者 MCP 的 `list_board` 一樣能篩（已完成，D144） | Tracker 頁設了 assignee，看板照樣列全部；只選 Unassigned 時只剩沒指派的；重新整理之後選擇還在 |
| PL1 | 官方 plugin 要用再裝：CLI 只帶 `sqlite`、`jira-cloud`、`claude-cli`、`codex-cli`、`auth-builtin`、`auth-http`，`postgres` 與之後的官方 plugin 移出 CLI 的依賴；所有 plugin 的 `@tasuki/core` 改成 `peerDependencies`（D96 對第三方的同一條，class 才對得上 `instanceof`）；新指令 `tasuki plugin add <套件>`，裝進這台 instance 的家目錄（跟其他指令找 config 的規則一樣：`--config` 的資料夾，沒帶就是 `TASUKI_DATA_DIR` 或 `~/.tasuki`，D112），沒有 `package.json` 就建；Store、Tracker 頁列出沒裝的官方 plugin，選了給安裝指令，跟 Agents 頁偵測 CLI 一樣；plugins.md、architecture.md 的內建清單一起改（已完成，D146） | 乾淨安裝的 CLI 沒有 `pg`；`tasuki plugin add @tasuki/postgres` 之後 Store 頁換得到 Postgres；同一台機器兩個家目錄，裝在其中一個，另一個的 Store 頁顯示沒裝 |
| PL2 | GitHub Issues 來源（官方 plugin `@tasuki/github`）：新的 plugin 角色 `source`，卡片放在 store 那個 plugin 的 tracker（沒有就 sqlite），core 包一層同步：open issue 拉進 `entry`、`get` 現場讀 issue 與留言當 `sections`、進 `done` 留摘要再關、issue 那邊關或重開跟著動；StorePort 多一組同步紀錄；testkit 多 source 契約（已完成，D154） | Tracker 頁選 GitHub、填 repo 與 token，指派給自己的 open issue 出現在 To Do；拖到 Ready to Split 開跑，agent 讀得到 issue 底下的留言；走到 Done 後 GitHub 上多一則摘要、issue 關掉；在 GitHub 上關掉另一張，卡片跑到 Done |
| PL3 | GitLab Issues 來源（官方 plugin `@tasuki/gitlab`），同步那層與 PL2 共用（已完成，D154） | 同 PL2，對 GitLab project |
| PL4 | MySQL tracker 與 store（官方 plugin），跟 postgres 一樣兩個角色，通過 tracker 與 store 契約（已完成），讀到 `MYSQL_URL` 才跑契約測試（同 D130）（D146） | Store 頁換成 MySQL，帳號與設定存在 MySQL；Tracker 頁選 MySQL，新增的卡重新整理後還在 |
| PL5 | SQL Server tracker 與 store（官方 plugin），兩個角色（已完成），讀到 `MSSQL_URL` 才跑契約測試（D146） | Store 頁換成 SQL Server，帳號與設定存在 SQL Server；Tracker 頁選 SQL Server，新增的卡重新整理後還在 |
| PL6 | MongoDB tracker 與 store（官方 plugin），兩個角色（已完成），讀到 `MONGODB_URL` 才跑契約測試；lease 與 D104 的 compare-and-set 用單一文件的原子操作，跨文件的 transaction 要 replica set，連單機時 Store 頁存檔先連一次就要講清楚（D146） | Store 頁換成 MongoDB，帳號與設定存在 MongoDB；Tracker 頁選 MongoDB，新增的卡重新整理後還在；連到沒開 replica set 的 MongoDB 時看得到原因 |
| PL7 | issue 來源跟 Jira 一樣分「看」跟「做」：open issue 全部上看板，`assignee` 只決定 agent 接誰的，看板可以篩人；移到 Done 時跳框，人決定 issue 上留什麼，AI 的 summary 只是草稿（已完成，D158） | 兩張 issue 一張指派給自己、一張沒指派，都進 To Do，篩自己只剩一張；移到 Done 跳出 Close #N，換成自己的字送出，GitHub 上只有那則 |
| B1 | （已完成，D155）多版子：一台 engine 帶多個版子、header 切換、全部同時跑；tracker、流程、對照、看板文件跟著版子，帳號、Agents、Repositories、Store、poll、limits 整台共用；「從別的版子套用」先列差異再寫入；D66 改成一個 tracker project 一個版子（D155） | 一台 tasuki 同時開 Jira 與 GitHub 兩個版子，切換時各看各的卡、兩邊都在跑；從 Jira 版子把規則套到 GitHub 版子，先看到差異再存 |
| S14 | 對外發佈：每個 AGPL 套件的 tarball 帶上 `LICENSE`、README 加授權段落（D138）、套件名稱查撞名（D23）、版本號與依賴範圍（D62、D96）、`npm publish`（core、testkit、內建與官方 plugin、CLI）、container image 推到 registry、給使用者看的 README（含訂閱帳號與 API key 的條款）（D97）。版本：所有套件從 `0.0.0` 一起改成 `1.0.0`，彼此的依賴與 peer 範圍跟著改；先發 beta（`1.0.0-beta.N`，npm 的 dist-tag `beta`，image 的 tag 也是 beta，`latest` 不動），作者用過、沒問題才發 `1.0.0` 到 `latest`（D147） | 在一台乾淨的機器上從 npm（`@beta`）與 registry 裝起來，照 README 跑得起來，`tasuki plugin add` 裝得到同一版的官方 plugin；`npm i -g` 不帶 tag 時還裝不到 beta |

S13 做完、進 S14 之前，作者自己把整個產品測過一輪並調整。調整照 S7e 的方式插成切片，全部定了才進 S14（D97）。所有對外發佈的事只放在 S14，前面的切片做到本機裝得起來為止。

## 測試策略

- 狀態機與 verdict 驗證是純函式，用表格驅動測試，直接對應 state-machine.md 與 agent-contract.md 的表格。
- TrackerPort 與 StorePort 寫成契約測試，tracker 的 sqlite 與 Jira、store 的 sqlite 各自通過同一套。Jira 用測試 project 或錄製的 fixture。
- RunnerPort 用假 runner（腳本化的 agent 行為）做端到端，不呼叫真的 LLM。
- 時間一律走 `Clock`，lease 與 session ttl 用假時鐘撥快。
- 真 LLM 的測試只做手動煙霧測試，不進 CI。
- 五個核心情境各有一套 E2E，`pnpm e2e:core` 依序全跑（D156）：sqlite store 加 sqlite tracker（`pnpm e2e`）、Jira 每站各有自己的 status（`pnpm e2e:jira-direct`）、Jira 幾站共用一個 status（`pnpm e2e:jira`）、GitHub issue 來源（`pnpm e2e:github`）、GitLab issue 來源（`pnpm e2e:gitlab`）。store 都是 sqlite。

## 風險

| 風險 | 影響 | 對策 |
|---|---|---|
| orchestrator 在 LLM 手上排程（M1） | 依賴順序與平行度不保證 | 驗證 verdict 時檢查 task 圖；M2 留好路 |
| Jira 的 workflow 不允許某些轉移 | 規則跑到一半失敗 | `doctor` 啟動前驗證 |
| headless 權限設定錯誤 | agent 卡住或權限過大 | 預設白名單加問人，被擋的掛在 Run 上（D107），雲端用容器 |
| ticket 內容夾帶指令 | agent 被誤導 | 見 security-and-auth.md |
| 訂閱帳號用在雲端服務的條款 | 帳號風險 | 雲端預設 API key，README 寫清楚 |
| 改到一半的 workspace | 續跑時狀態髒 | agent 要能接受，見 stop-and-recovery.md |
| Jira 附件的 media id 靠下載轉址網址取得，不是公開 API（D61） | Atlassian 改了格式，就不能在 body 插新圖 | 存檔時報錯、不寫入，資料不會壞；契約測試每次都走這條路，改了會先在本機發現 |

## 待釐清（設計）

1. （已定，D136）規則 schema 的最終欄位：`id`、`watch`、`claim`、`agent`、`dispatch`、`maxAttempts`、`outcomes`、`prompt`、`session`，跟 config-and-rules.md 一致，其他欄位存檔時拒絕。
2. （已定，D61）Jira 上 comment 的 author、kind：agent 與 engine 的 comment 帶 comment property 加一行看得見的標記，沒有 property 的是人寫的。
3. （已定，D38）`attempt` 的歸零規則：只有 `abandoned` 之後累計，`max_attempts` 也記成一筆 Run，人拉回來就從 1 重算。
4. item 層的成本上限怎麼算、放哪裡。等成效數據（還沒決定要不要做）有了再定，現在沒有數字可以依據（作者 2026-12-04）。
5. （已定，D57）sqlite 模式下，互動式 agent（refine 階段）怎麼寫回 tracker：engine 在 `/mcp` 提供綁使用者身分的 MCP，Claude Code 與 Codex 都能接。
6. （已定，D30、D76）splitter 遇到 item 底下已經有 task 時的冪等準則：engine 不判斷，預設 prompt 叫 agent 保留現有的 task、只補缺的。
7. （已定，D137）Run 記 agent 的 process group 與電腦名稱，engine 啟動時把上一個 engine 留下的結束掉。
8. （已定）UI 的細節範圍：kanban 直接改 status（S2）；task 在 `split-review` 能改 title、body 與刪除，blockedBy 不能改（D70）。
9. （已定，D138）license：主體 AGPLv3，`@tasuki/core` 與 `@tasuki/testkit` 用 Apache-2.0，外部貢獻要同意可重新授權。
10. webhook 驅動端。webhook 只是外部系統打 tasuki 的一支 API，測試時自己送請求就能模擬，跟測假 Jira 一樣；限制在真的 Jira Cloud 打不到本機，要公開網址或 tunnel 才收得到。換到的是比 poll 快、對 Jira 的請求少，poll 照樣要留著補漏掉的事件（作者 2026-12-04）。
11. （已定，D69）不變量 3：Run 結束（`cancelled` 除外）或被 `abandoned` 時，engine 把殘留的 `in-progress` task 送回 `to-do`，每張留一則原因。
12. （已定，D70，D74 改）engine 與 agent 不重開 `done` 的 task。人可以改回 `to-do` 或 `manual`，但只在 item 沒有存活的 Run 時。
13. （不做，D136）config 的 JSON Schema：config 檔只剩 `server`、`store`、`auth`、`dataDir`、`version`，其他設定都在 store、由各頁的表單描述，寫 schema 換不到什麼。
14. config 與 Jira 的 workflow 不同步。sqlite 的 status 完全由 config 決定，改 config 就生效；Jira 的 status、轉移、issue type 在 Jira 那邊，config 改了 Jira 不會跟著變。`doctor` 已經會列出 workflow 不允許的轉移，與沒有放進任何一欄的 status（D95）；還沒做的是下面的代為去改與欄位順序。方向：`init` 或 `doctor` 發現對不上時，問使用者要不要代為去改 Jira。改的是別人的 Jira workflow，按下去之前要讓使用者清楚看到會改哪些 status 與轉移、確定他知道自己在做什麼（作者 2026-11-23）；tracker 搬進設定頁之後（W6b），這個入口也跟著搬過去。補 status 與排看板已在 T8 做完（D135），刪 status 公開 API 做不到，維持請人在 Jira 刪；`init` 與 `doctor` 發現對不上時的提示還沒做。team-managed 的 workflow 可以用 `POST /workflows/update` 改，S2 設定 KAN 時用過（D59）。Jira 看板的欄位也要一起檢查：`doctor` 用公開的 `GET /rest/agile/1.0/board/{id}/configuration` 比對，tasuki 用到的 status 沒有出現在任何一欄就警告（那些卡片在 Jira 看板上會看不到），欄位順序跟 state-machine.md 不同也提示。公開 API 不能改看板欄位，所以順序對不上時問使用者要不要「試著」自動排：用 Jira 網頁自己用的內部 API `PUT /rest/greenhopper/1.0/rapidviewconfig/columns`（2026-11-20 在 KAN 的 team-managed 看板上試過，回 500 但順序已經存進去），排完重讀一次確認；失敗或結果不對，就退回列出正確順序請使用者自己拖。內部 API 沒有文件、隨時會變，不能當成唯一的路。 作者 2026-12-04 同意做：`init` 與 `doctor` 發現對不上時提示，可以從 Workflow 頁一鍵推過去（T8）。

15. （已定，D150）看板大量 item 的效能：Done 欄有一顆清空，清掉的卡記在 store 的 `board` 文件，看板不列，按 Show 全部回來。不限張數，也不做虛擬滾動：慢的是每次重讀把 Done 的卡從 tracker 撈回來，不是畫卡片；一欄真的有幾百張、拖拉跟著卡時再看。Jira 看板有 sprint 時，sprint 結束的卡本來就不會出現（D140）。

16. （已定，D146）MySQL、SQL Server、MongoDB 跟 postgres 一樣，tracker 與 store 兩個角色都提供，不接 Jira 時看板的資料也能放在那裡。
17. （已定，D154）GitHub、GitLab 不當 tracker，當 issue 來源：卡片放在本地，issue 只在拉進來與做完時進出。Projects 的 Status、sub-issue、issue dependencies 2026-12-05 查過都有 API，留給要讓團隊在 GitHub 上看站的那天。
18. （已定，D146）container 部署帶非內建的 plugin：使用者自己 `FROM` tasuki 的 image，再 `tasuki plugin add`。
19. （已定，D147）beta 不算「已經上線」：beta 期間 config、DB schema、API、MCP tool 照舊直接改，不寫轉換，beta 的使用者升版自己重來。
20. （已定，D155）多版子的 access：每個版子一份「誰看得到」，access 等級照舊整台一個。

## 待驗證（動手前對現行文件確認）

這些在設計時是憑印象寫的。

- `claude -p` 用 `--resume` 接回一段快滿的對話時，會不會自己壓縮（auto-compact）。`session: per-item` 的規則接了很多次之後要靠它；不會的話，要讓 runner 在 token 用量太高時改開新對話，或同一張卡接了 N 次就重開（作者 2026-11-22 提出）。

- codex 真的叫模型時的行為（D101，作者沒有 Codex 帳號）：`exec` 模式下 `approval_policy="never"` 能不能直接呼叫 tasuki 的 MCP tool，還是要另外設 tool 的批准；`workspace-write` 的 sandbox 預設不給網路，agent 能不能 `git push`；`api-key` 用的 `CODEX_API_KEY` 是從官方 SDK 的原始碼讀到的，沒實際打過。headless 的參數、`thread.started` 的 session、resume 找不到時的訊息、`-c` 注入 http MCP 都已經用 0.169.0 實際驗過。claude 的部分已在 S8 與 S12c 驗過（D76、D100）。
- Claude Code 的 Channels（MCP server 主動推事件進正在跑的 session）能不能給 `execute` 當比較快的 soft stop（D102）：它是 stdio、要 `--channels` 指名、還在 research preview，2.1.323 的 `--help` 裡沒有這個旗標，`claude -p` 底下收不收得到沒查。tasuki 的 facade 是 stateless 的 http，現在推不了。就算推到了，停不停 subagent 還是 orchestrator 自己決定，仍然是 soft。codex 有沒有類似的沒查。
- agent 讀附件（D103）：真的 claude 收到 `read_attachment` 回的 image content 看不看得到圖、resource blob（PDF 這類）會不會讀；codex 兩種都沒查。
- 通知（D122）：Chrome 與 Safari 在背景分頁照樣發桌面通知、點了會帶回分頁並開卡；背景每 30 秒讀看板對 Jira 的 rate limit 有沒有影響。
- agent 照契約自己讀 repo 的說明（D121）：真的 Run 在 midas 這種有 CLAUDE.md 與 local skill 的 repo 上，會不會先讀、會不會在對的時候讀 skill 全文、寫出來的有沒有照著做。
- 長時間工具呼叫（例如跑測試）期間 CLI 有沒有輸出，決定 `idleTimeoutMinutes` 的預設值（D34）。
- agent preflight：怎麼偵測某個 CLI 裝了哪些 MCP server 與 skill。claude 已在 S10 做成 `doctor` 第 9 條（D95）：stream-json 的 `init` 列出 `skills` 與帶 `status` 的 `mcp_servers`，不一定是第一行。codex 還沒查，codex agent 目前不收 `requires`（D101）。
- 使用者 MCP 接 Codex（D57）：2026-11-16 用 codex-cli 0.169.0 驗過 `initialize` 與 `tools/list`（中間放 proxy 記錄請求），`tools/call` 沒驗，因為手上沒有 Codex 帳號，模型叫不起來。Claude Code 2.1.311 已實際呼叫 `create_item` 與 `list_board` 成功。
- Jira Cloud：API token 的 rate limit。transitions API 已在 S2 實際走過（D59）；ADF 轉換（marklassian 加自寫的反向）與 comment property 已在 S3 實際走過（D61）。
- Sortie 的 adapter 介面與 SQLite schema（決定 D20 的待辦）。
- mermaid 圖在實際預覽下是否渲染正常（目前沒有在本機渲染驗證過）。
- `--permission-prompt-tool`（D107）：claude 2.1.323 的 `--help` 只在 `--permission-prompts` 的說明裡提到它，沒列出來。要實際接一支 MCP tool 跑一次，確認收到什麼、要回什麼格式，以及人半小時沒回時 MCP 的呼叫會不會 timeout、CLI 會不會自己放棄。
- auto 的 classifier 擋下的工具會不會寫進 `permission_denials`（D107）。2026-11-23 試了兩輪都沒輪到 classifier 出手：prompt 叫的它全放行，檔案叫的模型自己先拒絕。
- codex 的 `--approve-for-me` 跟 runner 寫死的 `approval_policy=never` 能不能一起用（D107）。never 不發審核，自動審查可能沒東西可接，八成要改 `on-request`；白名單那段在 codex 要怎麼翻也一起看。
- Repositories 的 SSH key 實際 push（D120）：設定與 `core.sshCommand` 有單元測試，沒有用貼上去的 key 對 GitHub push 過；`SSH_AUTH_SOCK` 對只放在 agent 的 key（1Password、硬體金鑰）也沒驗到；帳號（`owner/*`）與 plugin 用 Repositories 頁的 key 拉 private repo，也只有假的 ssh 指令的單元測試。codex 的 `--add-dir` 加 `workspace-write` 沙盒能不能在 `<dataDir>/repos` 開 worktree，也沒跑過真的（作者沒有 Codex 帳號），而且沙盒預設不能連網，fetch 與 push 可能本來就不行。
- Codex 的條款（Claude 的已對過原文，見 security-and-auth.md）：Codex authentication 頁的逐字原文（2026-12-03 只拿到摘要），以及 OpenAI Terms of Use 對用 ChatGPT 登入跑自動化的條文。S14 寫 README 前要查（D97）。
