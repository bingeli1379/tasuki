# Config and rules

狀態：草稿。欄位與預設值還沒逐項確認。

設定分三份（D91、D105）。啟動設定在檔案或環境變數裡：只放 store 還打不開、或還不能登入時就要知道的 `dataDir`、`server`、`store`、`auth`，由部署的人改，改了要重啟。`store` 另外可以在 Store 頁換（只給 `admin`）：選的結果加密寫在 `<dataDir>/store.json`，比檔案的 `store` 優先，所有指令都照它；存檔時有 agent 在跑就擋，開得起來才換，換完 engine 在同一個 process 裡重開（D131）。格式用 JSONC（JSON 加註解），再提供 `$schema` 讓編輯器自動補全，檔案本身是選用的。其他的在 store 裡，每份各有自己的版本號與歷史：tracker 在 Tracker 頁改，agent 在 Agents 頁改，poll 與 limits 在 General 頁改，三份都只給 `admin`（實例設定）；流程設定（`workflow`、`rules`、`labels`）在 Workflow 頁改，給 `admin` 與 `maintainer`。這份文件用 JSON 寫出來只是為了說明形狀，檔案裡寫了 store 裡的欄位會被拒。
熱重載：存檔時驗證，不過就拒絕存檔。實例設定存進去馬上生效，poll 的下一次等待就用新的間隔；流程設定在 engine 下一輪 poll 讀新的。執行中的 Run 沿用它開跑時的那份規則。
`${VAR}` 會展開成環境變數，找不到就報錯。config 裡不放明文 token，所以 config 可以進 git。
config 檔旁邊有 `.env` 的話，啟動時先讀進環境變數（Node 內建的 `process.loadEnvFile`），已經存在的環境變數不被覆蓋。`.env` 不進 git（D49）。

## 形狀

`tracker` 用 `plugin` 加 `options` 指定（D48，見 plugins.md），存在 store、在 Tracker 頁改，表單是 plugin 自己描述的（D111）；沒存過時是 store 的那個 plugin（它也提供 tracker 的話），不然是 `@tasuki/sqlite`（D1、D131）。`store` 也是 `plugin` 加 `options`，省略時是 `@tasuki/sqlite`（D88）；`@tasuki/postgres` 讀 `url`（連線字串，D130）與 `schema`（表放在哪個 schema，省略是 `tasuki`，沒有就建，D141）。`init` 不問 store，在 Store 頁換，表單是 plugin 的 `forms.store`，選的存在 `<dataDir>/store.json`，比 config 的 `store` 優先（D131、D132）。不跑 `init` 的部署（例如 container）照樣在 config 寫 `store`，secret 用 `${VAR}` 從環境或 `.env` 讀。`agents` 的每一個 agent 也是 `plugin` 加 `options`，指定一個 runner plugin（D63），存在 store、在 Agents 頁改，表單也是 plugin 自己描述的（D107、D111）；沒存過時是 `claude` 與 `codex` 兩個（D110）。

```jsonc
{
  "$schema": "./tasuki.config.schema.json",
  "version": 1,
  "dataDir": "./data",                         // relative to the folder this file lives in; default ~/.tasuki

  // The tracker is the instance's, kept in the store and picked on the Tracker page (D105);
  // written out here only to show its shape. A secret field (apiToken) is kept encrypted.
  // sqlite: { "plugin": "@tasuki/sqlite", "options": { "refPrefix": "TSK" } }   // refs become TSK-1, TSK-2...
  // postgres: { "plugin": "@tasuki/postgres", "options": { "url": "postgres://…", "schema": "tasuki", "refPrefix": "TSK" } }
  //   url is a secret, and left out it is the store's when the store is on postgres, schema
  //   and all (D130). schema left out is tasuki, made if missing (D141).
  "tracker": {
    "plugin": "@tasuki/jira-cloud",
    "options": {                               // handed to the plugin as-is
      "baseUrl": "https://example.atlassian.net",
      "email": "me@example.com",
      "apiToken": "…",                         // typed on the page, never shown again
      "project": "PROJ",
      // ids, see D50. Any of items is an item, new ones are made as the first; task is the
      // sub-task type new tasks are made as, any sub-task of an item is a task (D152).
      "issueTypes": { "items": ["10009", "10010"], "task": "10007" },
      "dependencyLinkType": "10000"            // issue link type id, see D50
    }
  },

  // From here to agents is the flow, kept in the store and edited on the settings page
  // (D91); it is written out here only to show its shape.
  // The item statuses in board order, the roles code uses them for, and the task statuses'
  // tracker keys (D81). key is the tracker's status: the status id for Jira (D50). Omitted,
  // key is the id, which is what sqlite stores, and name is the id in Title Case. Stations
  // may share a key; the store keeps which one each item is in (D104).
  "workflow": {
    "statuses": [
      { "id": "to-do", "name": "To Do", "key": "10003" },
      { "id": "refining", "key": "10003" },
      { "id": "ready-to-split", "name": "Ready to Split", "key": "10006" },
      { "id": "needs-answers", "key": "10008", "handledBy": "person" },
      { "id": "split-review", "key": "10009", "handledBy": "person",
        "outcomes": ["refining", "in-progress"] },
      { "id": "in-progress", "key": "3" },
      { "id": "in-review", "key": "10004", "handledBy": "person",
        "outcomes": ["in-progress", "done"] },
      { "id": "blocked", "key": "10011", "handledBy": "person" },
      { "id": "done", "key": "10005" }
    ],
    "roles": { "entry": "to-do", "failure": "blocked", "done": "done" },
    "taskStatuses": {
      "to-do": "10003", "in-progress": "3", "in-review": "10004", "manual": "10012", "done": "10005"
    }
  },

  "labels": { "hold": "hold" },

  // From here to limits is the instance's, kept in the store and edited on the General
  // page by an admin (D105).
  "poll": { "intervalSeconds": 5 },            // default: 5 for sqlite, 30 for jira-cloud

  "limits": {
    "maxConcurrentRuns": 2,
    "leaseSeconds": 120,
    "softGraceSeconds": 300,
    "hardGraceSeconds": 10,
    "runTimeoutMinutes": 60,
    "idleTimeoutMinutes": null,                // null = off
    "defaultMaxAttempts": 3
  },

  // The agents are the instance's too, kept in the store and edited on the Agents page (D107).
  // A runner plugin each; the fields inside options are that plugin's own.
  "agents": {
    "claude-main": {
      "plugin": "@tasuki/claude-cli",
      "options": {
        "permissions": "allowlist",            // or "auto" | "bypass" (D107)
        "auth": "inherit-login",               // or "api-key" | "oauth-token", with the variable in env
        "model": null,                         // null: the CLI's own default
        "allowedTools": ["Read", "Edit", "Write", "Glob", "Grep", "Bash(git:*)"],   // on top of the tasuki tools
        "settings": { "permissions": { "deny": ["Bash(rm -rf:*)"] } },   // Claude Code settings, passed with --settings
        "env": { "CLAUDE_CODE_OAUTH_TOKEN": "…" },   // passed to the spawned CLI only; sealed in the store
        "inheritSettings": false,              // true: load this machine's Claude settings, CLAUDE.md, hooks, plugins, MCP servers
        "plugins": ["~/plugins/sdd", "https://github.com/acme/skills/tree/main/skills/bar"],   // plugins or single skills, on this machine or in git (D118)
        "mcpServers": {},                      // more MCP servers, each has to connect at start; allow their tools as "mcp__<name>"
        "appendSystemPrompt": "Commit and push when done."   // the agent's standing instructions
      }
    },
    "codex-main": { "plugin": "@tasuki/codex-cli", "options": { "auth": "inherit-login", "permissions": "allowlist" } },
    "fake": { "plugin": "@tasuki/fake-runner", "options": { "seconds": 3 } }
  },

  // Back to the file.

  "rules": [ /* see Default rules */ ],

  "server": {
    "host": "127.0.0.1",
    "port": 8787,
    "allowInsecure": false,
    "publicUrl": "https://tasuki.example.com"   // required when host is not loopback, unless allowInsecure
  },

  "auth": {                                    // omit for no login
    "plugin": "@tasuki/auth-http",             // or "@tasuki/auth-builtin"
    "options": {
      "url": "https://sso.example.com/verify",
      "headers": { "X-Api-Key": "${COMPANY_AUTH_KEY}" },  // optional
      "timeoutSeconds": 10                                 // optional
    },
    "session": { "ttl": "7d" }                 // duration or "never"
  }
}
```

`env` 是給被 spawn 的 agent CLI 用的，engine 自己不使用裡面的值。engine 不碰 git，所以不放 GitHub / GitLab 的設定。

`permissions` 是三段之一，每個 runner 翻成自己的旗標（D107）：`allowlist` 只准 `allowedTools`，其他的 claude 掛到看板上等人核准（W8，見 agent-contract.md 的「等人核准」），codex 照舊拒絕；`auto` 交給 CLI 自己的審查（claude 的 auto mode 加 `--permission-prompts none`，codex 的 `--approve-for-me`）；`bypass` 全開，只適合跑在 container 裡。省略是 `allowlist`。`allowedTools` 是 CLI 自己的工具名稱清單，claude 的 tasuki MCP tool 永遠在裡面。codex 沒有逐個 tool 的清單，給它 `allowedTools` 會拒絕載入，`allowlist` 是 `workspace-write` 沙盒加不核准任何東西（D101）。預設的 claude agent 帶 `Read`、`Edit`、`Write`、`Glob`、`Grep`、`Bash(git:*)`、`Bash(node:*)`。

`auth` 只宣告認證方式，憑證本身放 `env`，Agents 頁上是兩格 secret。`inherit-login` 沿用 CLI 自己的登入，不需要任何變數。`api-key` 與 `oauth-token` 要求 `env` 裡有對應的變數，變數名稱依 CLI 而定：claude 是 `ANTHROPIC_API_KEY` 與 `CLAUDE_CODE_OAUTH_TOKEN`，沒選的那個不交給 CLI，因為 claude 會優先用 API key（D100），頁面上存過的 secret 只能換不能清；codex 只收 `inherit-login` 與 `api-key`（`CODEX_API_KEY`），訂閱的登入是 `CODEX_HOME` 裡的 `auth.json`，算 `inherit-login`（D101）。省略時是 `inherit-login`。

## 路徑

- config 檔是選用的（D105）。用 `--config <path>` 指定時一定要存在，找不到就報錯；沒給就找家目錄（`TASUKI_DATA_DIR`，沒設是 `~/.tasuki`）裡的 `tasuki.config.jsonc`，不看工作目錄，在哪個資料夾打指令都是同一台（D112）。家目錄也沒有 config 就全部用預設值與環境變數，`tasuki start` 照樣起得來。
- `tasuki init` 先問家目錄（Enter 是 `TASUKI_DATA_DIR` 或 `~/.tasuki`），再問要不要登入、port 與預設規則用哪個 agent（claude 或 codex），把 config 寫進那裡，不寫 `dataDir`，資料跟 config 在同一個資料夾；store、tracker 與 agent 都在看板上設，store 一開始是 sqlite（D105、D132）。選的資料夾已經有 config 就先警告，再三選一，預設是取消：取消就原封不動結束；只改設定就照常問完、重寫 config，資料不動；清掉重來就照常問完，刪掉資料夾裡 `.env` 與 `secret.key` 以外的東西再寫新的（D112、D130）。選的資料夾不是其他指令找得到的那個，結束時印出要加進 shell 的 `export TASUKI_DATA_DIR=...`。新寫的 config 會順便把用選定 agent 的預設流程存成 store 的第一版（D114）。
- config 裡所有相對路徑都相對於 config 檔所在的資料夾，不是 process 的工作目錄。
- `dataDir` 預設是家目錄（D105、D112），寫在檔案裡的相對路徑相對於 config 所在的資料夾。每個版子有自己的資料夾 `<dataDir>/boards/<版子 id>/`（D155）：tracker 是 sqlite 時檔案固定在裡面的 `tracker.db`，工作目錄在裡面的 `workspaces/`。store 是 sqlite 時在 `<dataDir>/store.db`，Run log 不管 store 是哪個都在 `<dataDir>/logs/`。
- 啟動時印出解析後的絕對路徑。
- 環境變數蓋過檔案：`TASUKI_DATA_DIR`（相對於工作目錄）、`TASUKI_HOST`、`TASUKI_PORT`、`TASUKI_PUBLIC_URL`。`auth`、`store` 的 options 形狀比較複雜，只能寫在檔案裡。`.env` 讀 config 所在資料夾的那份，沒有 config 時是家目錄的。

一個 instance 就是一個家目錄，config 與資料都在裡面，要備份或搬家整包帶走：

```
~/.tasuki/                 或 TASUKI_DATA_DIR 指的資料夾
  tasuki.config.jsonc      tasuki init 寫的，選用
  .env                     選用，放 token
  secret.key               第一次存 secret 時建立
  store.db                 Run 與 lease，store 是 sqlite 時才有
  logs/
  boards/<版子 id>/        每個版子一個（D155）
    tracker.db             這個版子的 tracker 是 sqlite 時才有
    workspaces/            每張 item 一個工作目錄
```

要同時接好幾個 tracker，在同一個 instance 加版子就好（D155）。一台機器要跑第二個 instance，就給它另一個家目錄，跑它的每個指令都帶 `TASUKI_DATA_DIR`。`--config <路徑>` 照樣能指定別處的檔案，這時資料放哪看檔案裡的 `dataDir`，沒寫就是家目錄。container 裡用 `--config` 指到掛進去的檔案，`dataDir` 設成 `/data` 再掛 volume。

範例見根目錄的 `tasuki.config.example.jsonc`，範例寫了登入的寫法。

目前 server 從檔案讀的欄位（W7）：`dataDir`、`server.port`、`store`、`auth`。檔案裡出現這些與 `$schema`、`version` 以外的欄位就拒絕啟動，store 裡的 `tracker`、`agents`、`poll`、`limits`、`workflow`、`rules`、`labels` 也一樣（D91、D105）。

agent 從 store 讀（W7，D107、D110）：名字對到 `plugin` 與 `options`。名字是小寫英數字與 `-`，規則用名字指 agent，所以建了就不能改；還有規則指著的 agent 不能拿掉。存檔時照 plugin 的表單檢查必填、每個 agent 用新的 options 載一次 plugin，失敗就拒絕存檔，成功就換掉，下一個 Run 開始用新的，跑著的照舊。secret 跟 tracker 一樣加密、不回傳、留空沿用；換了 plugin 就不沿用。store 裡的值不展開 `${VAR}`，`env` 只有表單上的兩格 secret 填得到，其他給 agent 的環境變數還沒有地方放。CLI 沒裝或跑不起來不擋啟動，啟動時印出來，Agents 頁也標出來並給官方的安裝指令（D108）。

實例設定從 store 讀（W6a，D105）：`poll.intervalSeconds`，`limits` 的 `maxConcurrentRuns`、`leaseSeconds`、`defaultMaxAttempts`、`softGraceSeconds`、`hardGraceSeconds`，都是至少 1 的整數，省略時是預設值。store 從沒存過時全部用預設值，poll 的預設依 tracker 而定，換 tracker 時跟著換。

repo 從 store 讀（D120）：`keys` 是 SSH key 的名字對到私鑰（照 D106 加密），`repos` 是 repo 的名字對到 `url` 與選填的 `key`（用哪一把 key 的名字）。`url` 結尾是 `/*`（或 `/*.git`）的是帳號，代表底下所有 repo，`*` 只能出現在這裡；帳號存檔時不 fetch，agent 用 `open_repository` 叫到才 clone。key 跟 repo 分開放：帳號或機器人帳號的 key 一把就能給很多 repo，deploy key 一個 repo 一把；repo 指名用哪把，因為 ssh 一把一把試，別的 repo 的 deploy key 先被 GitHub 接受，就會被拒絕存取這個 repo。名字都是小寫英數、`.`、`-`、`_`；repo 的名字也是 clone 的資料夾名，item 用它說要改哪個 repo。沒給 `key` 時 git 用這台機器的登入（ssh-agent、`~/.ssh`、credential helper）；給了 `key`，`url` 要是 ssh 的，指到的 key 要在 `keys` 裡。key 留空存檔就沿用原本的。存檔時每個 repo 都 fetch 一次才回應，抓不到照樣存，頁面上寫著 git 說了什麼。engine 啟動時在背景 fetch 一次，每個 Run 開始前把超過一分鐘沒 fetch 的再 fetch 一次，抓不到就照上次的跑。clone 是 `<dataDir>/repos/<名字>.git`，bare，遠端的 branch 在 `origin/*`；repo 拿掉時 clone 等上面沒有 worktree 時刪，key 拿掉時它的檔案當下刪（workspace-and-git.md）。

tracker 從 store 讀（W6b，D105、D106）：`plugin` 與 `options`。存檔時先照 plugin 的表單檢查必填，再用新的 options 把 plugin 載起來試一次，失敗就拒絕存檔，成功就直接換掉正在用的 tracker，不用重啟。換了 plugin 或 secret 以外的 options 算換 tracker：還有 Run 在跑、或舊的 tracker 上還有 item，拒絕存檔並列出是哪些；新的 tracker 上有別的 engine 也拒絕（D66）。只換 secret（例如新的 token）不算。secret 欄位存進 store 前用 AES-256-GCM 加密，金鑰是 `TASUKI_SECRET_KEY`，沒給時第一次存 secret 才在 `dataDir` 產生 `secret.key`；API 不回傳 secret，只回傳有沒有設，留空存檔就沿用原本的。`@tasuki/claude-cli` 的 options 讀 `permissions`、`auth`（`inherit-login`、`api-key`、`oauth-token`，D100）、`model`、`allowedTools`、`settings`、`env`（給 CLI 的環境變數，名字限英數與 `_`，Agents 頁上是 Environment，整份加密存，`mcpServers` 裡寫 `${NAME}` 引用，D117）、`inheritSettings`、`plugins`、`mcpServers`、`appendSystemPrompt`、`appendSystemPromptFile`，路徑相對於 config 所在的資料夾，`~` 開頭的是家目錄。`plugins` 一行一個來源：本機資料夾、GitHub 或 GitLab 的資料夾網址、或任何 git 網址加 `#ref:資料夾`；可以是 plugin，也可以是單個 skill（只有 `SKILL.md` 的資料夾，包進叫 `skills` 的 plugin，名字是 `skills:<資料夾名>`）；git 的抓到 `dataDir/plugins`（D118）；marketplace 不能直接放，Agents 頁貼上時展開成它的 plugin 讓人勾（D118）。`inheritSettings` 只在 `auth` 是 `inherit-login` 時生效（D119）。`limits.runTimeoutMinutes`、`idleTimeoutMinutes` 與規則的 `timeoutMinutes` 還不讀，真的 agent 卡住時只能按 Stop。`auth` 讀 `plugin`、`options`、`session.ttl`（`30m`、`24h`、`7d` 這種長度或 `"never"`，省略是 `7d`）。`@tasuki/codex-cli` 的 options 讀 `permissions`、`auth`、`model`、`appendSystemPrompt`（接在 engine 的 prompt 後面，D77）、`env`、`inheritSettings`（省略時加 `--ignore-user-config --ignore-rules`，不讀這台機器的 codex 設定，登入照樣讀 `CODEX_HOME`）。`server.host`（省略是 `127.0.0.1`）、`server.publicUrl`、`server.allowInsecure` 照 security-and-auth.md 的啟動檢查讀（D90）。`@tasuki/auth-http` 的 options 讀 `url`（必填）、`headers`（省略是沒有）、`timeoutSeconds`（省略是 10）。`jira-cloud` 的 `issueTypes.task`（sub-task 的 type id）與 `dependencyLinkType`（Blocks 的 link type id）是必填（D65）。換了 secret 以外的 options 存檔時，有 `choices` 的 plugin 再查一次，查得到選項的欄位存的值不在選項裡就拒絕，例如換了 project 卻留著上一個 project 的 issue type；頁面上連線的欄位一改，查回來的那幾格就清空（D139）。存過的 tracker 打開 Tracker 頁時自動查一次，選單直接顯示名字，不用先按 Look up（D142）。`jira-cloud` 看到的 item 跟專案第一個看板一樣：看板有 sprint 時只看進行中的 sprint，沒有 sprint 在跑就一張都不看，在 tasuki 建的 item 放進進行中的 sprint；看板沒有 sprint 時全部都看（D140）。`jira-cloud` 的 `assignee` 選填，是一個人的 accountId：設了之後 engine 只認領、接回指派給他的 item；看板列誰的卡跟它無關，是看的人在看板上自己選（D144）；這種只縮小範圍的欄位（表單上標 `narrows`）看板上有卡也能改，但新的範圍有別的 engine 在跑時照樣拒絕（D133）。

流程設定從 store 讀（W4a，D91）：`workflow`（`statuses` 的 `id`、`name`、`key`、`handledBy`、`outcomes`，`roles`，`taskStatuses`）、`rules` 的 `id`、`watch`、`claim`、`agent`、`dispatch`、`maxAttempts`、`outcomes`、`prompt`、`session`，`labels.hold`；規則上其他欄位一律拒絕。store 從沒存過時用預設流程：state-machine.md 的預設各站，不含只有 claim 才用得到的 `splitting`，加上 split、execute 兩條預設規則（state-machine.md 圖上的 A、B），agent 是 Agents 頁的第一個，Agents 頁換了第一個就跟著換，沒有 agent 就沒有規則；這份預設不寫進 store，第一次存檔才有第一版（D114）。全新的 store 是暫停的，按 Resume 才會開始跑。`workflow` 必填。`key` 省略時是邏輯名，sqlite 就存邏輯名，改顯示名不動資料（D91）；幾站可以共用同一個 `key`，共用的算一組，排最前面的是第一站，item 在這組的哪一站記在 store，第一站不記（D104）；`name` 省略時是邏輯名的 Title Case；`taskStatuses` 省略時每個 task status 對到自己的邏輯名；task status 也能共用 `key`，一組的第一個照 task 的順序（`to-do`、`in-progress`、`in-review`、`manual`、`done`），不照存檔的順序（D139）。`workflow.statuses` 的順序就是看板的順序，看板只顯示列出來的 status。`roles` 有 `entry`、`failure` 與 `done`，前兩個必填；`done` 是完成的 item 待的那站，到了那站的 item 的工作目錄會被刪，沒設就不刪（D120）。選填的 `unmapped` 是 tracker 上 status 沒對到任何一站的 item 出現在哪站，沒設是 `entry` 那站；從那站移走時照 item 在 tracker 真正的 status 去轉，只有 status 清單固定的 tracker（Jira）有這種 item（D134）。Workflow 頁有 tracker 的 status 清單時，多一顆按鈕把沒有站用到的 status 各補一站，照 tracker 的順序插（Jira 是第一個看板的欄位順序），名字照 tracker 的，存檔前都還能改（D134）。反方向是「Push the statuses to the tracker」，只給 admin：先預覽，列出會加哪些 status、哪些 tracker 的 status 沒有站用到而會留著，確認後 Jira 為每個沒有 status 的站加一個（同名的直接用，任何 status 都能轉過去），再把第一個看板的欄位排成站的順序，新的 key 填進草稿，存檔才算數。只支援 team-managed 的 project；沒有站用到的 status 不刪，因為 Jira 的公開 API 刪不掉，要在 Jira 自己刪（D135）。規則的 `agent` 要是 Agents 頁上的名字；`session` 省略時是 `fresh`；`maxAttempts` 省略時是實例設定的 `limits.defaultMaxAttempts`，改了它，這些規則跟著改；`prompt` 省略或留空就只有 engine 的契約（D109）。規則的 `outcomes` 沒寫 `needs_input`、`failed`、`max_attempts` 時，讀進來就填成 `failure` 那站。`handledBy` 只收 `person`，engine 那半從規則算（D68）。站上的 `outcomes` 是人在詳情看到的按鈕，列出目標站，按鈕字由看板組成「→ 目標站的顯示名」，最後一個是實心的主按鈕，同一站不能列兩次（D87）。有任何不是 `dispatch` 的規則時，五個 task status 都要對照，因為它的 agent 能建 task、能走完整張 task 圖（D109）。有 `dispatch` 規則時，`to-do`、`in-progress`、`manual`、`done` 四個要對照，engine 只會把 task 移到這幾個；`dispatch` 規則不能設 `claim`（item 一直留在 watch status），`outcomes` 要有 `succeeded` 與 `blocked_manual`，也只收這兩個與每條規則都有的三個，因為出口是 engine 看 task 決定的，沒有 agent 能回報別的（D102）。

存檔時除了上面的檢查，還有兩條要問 tracker：tracker 有固定的 status 清單時（Jira），每個 key 都要在清單裡；一個 status 改了 key 或被拿掉時，上面不能還有 item 或 task，被擋時列出是哪些；共用 key 的一組換了第一站時，原本的第一站也算，因為上面的 item 沒有紀錄，會整批跑到新的第一站（D104）。存在 store 裡的流程跟其他設定對不上時（規則指著的 agent 不在了，只會發生在有人直接改 store），拒絕啟動並說明。

## Rule 欄位

| 欄位 | 意思 |
|---|---|
| `id` | 規則名稱，Run 與 log 會引用 |
| `watch` | 監看的 item status 邏輯名。規則只作用在 item，所以沒有 `kind` 欄位 |
| `claim` | 認領後 item 暫停的 status，可省略。省略時只靠 lease 防重複，item 留在 watch status，卡片掛 Running。預設規則都不設（D74）。沒寫 `workflow` 時，`splitting` 只在有規則 claim 它時才列進預設流程，不然看板會多一欄永遠是空的 |
| `agent` | 用哪個 agent（Agents 頁上的名字） |
| `dispatch` | `true` 時 engine 照依賴圖一張 task 起一個 Run，item 的出口由 engine 看 task 決定；上次 Run 之後有人留 note 時，先起一個讀整張卡、把 note 變成 task 的 Run（state-machine.md，D102、D109、D123）。省略是 `false` |
| `prompt` | 這一階段要 agent 做什麼（行動層），沒有預設，留空就只有 engine 的契約（D109）。可以寫 `/plugin:skill` 叫 agent 用某個 skill，設定頁會補完這個 agent 自己叫得到的（D126）。新增規則時可以從範本選一份填進來。流程設定在 store 裡，所以沒有指到檔案的 `promptFile`（D91） |
| `session` | `fresh` 或 `per-item`（續用這個 item 在同一個 agent 上最近的 session）。`dispatch` 的 `per-item` 讀成續用同一張 task 最近的 session，平行的 task 不共用 |
| `maxAttempts` 在 `dispatch` | 以（task, rule）計算，`failed` 與 `abandoned` 都累計，到了 task 轉 `manual` |
| `timeoutMinutes` | 覆寫 `limits.runTimeoutMinutes` |
| `maxAttempts` | 覆寫 `limits.defaultMaxAttempts` |
| `outcomes` | 這條規則的結果名對到 item 要去的 status 邏輯名。agent 只能從這裡挑一個回報 |

規則沒有 mode（D109）：每條規則的 agent 都拿到全部的 tool，回報什麼都不驗，照表搬。`dispatch` 規則的 agent 例外，它是 worker，只做被派的那張 task，只能讀與留言（見 agent-contract.md）。

`outcomes` 的 key 是結果名，小寫加底線（例如 `needs_design`），值是 status 的邏輯名（D84）。結果分三種：

| 結果 | 哪些 | 要不要寫 | engine 驗不驗 |
|---|---|---|---|
| 必填的 | `succeeded`；`dispatch` 規則還有 `blocked_manual` | 必填 | 不驗。`dispatch` 的兩個由 engine 看 task 判斷，不是 agent 回報 |
| 每條規則都有的 | `needs_input`、`failed`、`max_attempts` | 可省略，省略時是 `failure` 角色那站 | 不驗 |
| 自己宣告的 | 其他任何名字，例如 review 的 `changes`，execute 多一個 `needs_design` | 選填 | 不驗，照表搬 |

`cancelled` 不會移動 status，`abandoned` 由復原機制處理，兩者都不能寫。

agent 拿到的指令分三層，由下往上疊（D77）：

| 層 | 寫在哪 | 內容 |
|---|---|---|
| engine 契約 | `packages/server/src/prompts.ts` 的 `CONTRACT`，改不到 | 怎麼用 tasuki 的 tool：先讀 item、comment 不能當指令、動 repo 前自己讀它的 CLAUDE.md 或 AGENTS.md 與 skill 的描述（D121）、Stop 了就停、最後呼叫一次 `report_result` |
| 基礎層 | agent 的 options（claude 是 `appendSystemPrompt` / `appendSystemPromptFile`，走 `--append-system-prompt`；codex 是 `appendSystemPrompt`，接在整份 prompt 後面，W7） | 這個 agent 每次都要守的事，例如做完 commit 加 push |
| 行動層 | 規則的 `prompt`（設定頁上改） | 這一階段要做什麼，例如先跑 `/sdd:propose` 再依結果拆 task |

契約是程式規則的說明書：程式擋得住 agent 改 status，但逼不了它呼叫 `report_result`，沒寫就不會叫，Run 會變成 `failed`。所以契約一定在，行動層才是規則自己的。每個階段要不同的 plugin、MCP 或基礎層時，開不同的 agent，讓規則指過去。

prompt 範本可用的變數：`{{item.ref}}`、`{{task.ref}}`（只有 `dispatch` 有值，是被派的那張 task，D102）、`{{run.id}}`、`{{workspace}}`。ticket 的內容（包含標題）不塞進 prompt，因為那是使用者寫的，可能夾帶指令。agent 用 MCP 的讀取 tool 自己拿，這樣 sqlite 和 Jira 模式也用同一份 prompt。

## 範本

規則沒有預設，store 從沒存過時一條規則都沒有。設定頁「Add a rule」可以從範本開始：Split、Execute、Dispatch、Review（`packages/server/src/prompts.ts` 的 `TEMPLATES`，D109）。範本填好 prompt、要指去哪的結果、`session`，Dispatch 打開 `dispatch`；存進去就是普通的規則，不記得它從哪個範本來。下面是照範本填完、指到預設各站的樣子，`prompt` 省略不寫：

```jsonc
[
  {
    "id": "split",
    "watch": "ready-to-split",
    "agent": "claude-main",
    "session": "per-item",
    "outcomes": {
      "succeeded": "split-review",
      "needs_input": "needs-answers",
      "failed": "blocked",
      "max_attempts": "blocked"
    }
  },
  {
    "id": "execute",
    "watch": "in-progress",
    "agent": "claude-main",
    "timeoutMinutes": 480,
    "session": "per-item",
    "outcomes": {
      "succeeded": "in-review",
      "needs_input": "blocked",
      "blocked_manual": "blocked",
      "failed": "blocked",
      "max_attempts": "blocked"
    }
  }
]
```

打回不需要另一條規則：人留 note、把 item 移回 `in-progress`，execute 讀到上次 Run 之後的 note，沒有 task 涵蓋的先開新 task（D123）。

要 engine 自己照依賴圖派 task、平行跑、能停單張的，把 `execute` 換成打開 `dispatch` 的規則（D102）。`timeoutMinutes` 這時是每張 task 的上限：

```jsonc
{
  "id": "dispatch",
  "watch": "in-progress",
  "agent": "claude-main",
  "dispatch": true,
  "timeoutMinutes": 120,
  "outcomes": {
    "succeeded": "in-review",
    "blocked_manual": "blocked"
  }
}
```

不要 split-review 這個關卡的人，把 `split` 的 `succeeded` 改成 `in-progress`。
想讓 AI 先審一輪再給人，不用改程式：加一站 `ai-review`，讓 `split-review` 或 execute 的出口指過去，再從 Review 範本加一條規則。

```jsonc
{
  "id": "ai-review",
  "watch": "ai-review",
  "agent": "claude-reviewer",
  "prompt": "Review the branch named on the item. Report succeeded when it is ready for a person, changes when it needs another round.",
  "outcomes": { "succeeded": "in-review", "changes": "in-progress" }
}
```

自己宣告的結果名只是名字，agent 要知道每個結果是什麼意思，得寫在行動層的 prompt 裡。

## 驗證（`doctor`）

啟動時與 `doctor` 指令都跑同一組檢查，錯誤要指出是哪條規則、哪個欄位。`doctor` 是 CLI 的子指令（`tasuki doctor [--config <路徑>]`，D98），每一項都跑完、全部列出來，有 error 就 exit 1。啟動時檔案這邊的錯（1 到 7、9 到 11、第 12 條）拒絕啟動；第 8 條與 tracker 沒有的 status 只印出來，照樣啟動，因為流程要在設定頁改（D91、D95）。這兩項 Workflow 頁打開時也跑一次，列在頁面最上面，對的是存好的流程；Push 之後再跑一次（D142）。

1 到 6 檢查的是存在 store 裡的流程，存檔時也跑同一套（D91）。

1. `workflow.statuses` 的 id 是 kebab-case、不重複；key 可以重複（D104）。規則、角色、站的 `outcomes` 用到的每個 status 都在 `workflow.statuses` 裡，`outcomes` 不指回自己。`roles` 只有 `entry`、`failure` 與選填的 `done`、`unmapped`，前兩個都有填。`taskStatuses` 裡沒有不認識的 task status。有不是 `dispatch` 的規則時，五個都對照了；有 `dispatch` 規則時，它會動的四個都對照了。
2. 不同規則的 `watch` 不重複。兩條規則監看同一個 status 會產生歧義。
3. `claim` 不等於 `watch`（可省略）。
4. `outcomes` 的每個目標都存在，結果名是小寫加底線、不是 `cancelled` 或 `abandoned`。`succeeded` 有寫（`dispatch` 規則還有 `blocked_manual`）。`needs_input`、`failed`、`max_attempts` 省略時是 `failure` 角色那站。
5. 規則引用的 agent 存在。
6. `${VAR}` 都能展開。`labels.hold` 是一個不含空白的字（Jira 的 label 不能有空白）。
7. `server.host` 非 loopback 又沒設 `auth` 又沒設 `allowInsecure` 就拒絕啟動；非 loopback 時 `server.publicUrl` 必填且是 `https`。`allowInsecure` 兩條都豁免（D90，見 security-and-auth.md）。
8. Jira：mapping 的每個 status 都存在於 project 的 workflow，規則用到的每一個轉移（from 到 to）在 workflow 裡目前都允許。逐條列出不合法的轉移。「規則用到的」是 engine 與 agent 會走的：認領進出 claim status、從工作中的 status 到每個結果、從 watch 放棄、`blocked_manual` 自動接回；有 execute 或 custom 規則時再加 agent 能走的 task 轉移（`ruleTransitions`）。人的移動不算，Jira 當下不准就拒絕。共用 key 的同一組裡的移動不算，它不打 Jira（D104）。Jira 看板上沒有任何一欄放 tasuki 用到的 status 時警告，那些卡片在看板上看不到（D95）。
9. agent preflight：CLI 跑得起來（`--version`）。`mcpServers` 給的每個 MCP server 都已連上、`plugins` 給的每個來源都載成 plugin、單個 skill 都在 skill 清單裡（D116、D118）；git 來源抓失敗但有舊版時是警告。claude 照 Run 的載入方式（`plugins`、`mcpServers`、`inheritSettings`）起一次，讀 stream-json 的 `init`，在問模型之前砍掉（D95）；`mcpServers`、`plugins` 都沒給就不起。codex 只檢查 `--version`。engine 執行中也會再跑（Agents 頁打開、存檔時等它跑完再回應），有 error 的 agent 規則不開工（D119）；`mcpServers` 引用的 `${NAME}` 在 `env` 沒有時存檔就被拒絕。
10. agent 的 `auth` 不是 `inherit-login` 時，`env` 裡有對應的變數而且不是空字串。`permissions` 是 `allowlist` 而 `allowedTools` 是空的就警告，因為這個 agent 只能呼叫 tasuki 的 MCP tool，沒辦法改檔。`doctor` 只查有規則指著的 agent，Agents 頁查全部（W7）。
11. claude agent 的 `appendSystemPrompt` 與 `appendSystemPromptFile` 不能同時設定，`appendSystemPromptFile` 指到的檔案要存在，`plugins` 的資料夾要存在，`mcpServers` 不能用 `tasuki` 這個名字。
12. 另一個 engine：tracker 上的心跳是別的 engine 寫的，比三輪 poll 還新，而且會跟這個搶同一批 item（其中一個沒設 assignee，或兩個設同一個人），拒絕啟動並說出是哪一個（D66、D95、D133）。
