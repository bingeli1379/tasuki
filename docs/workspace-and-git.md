# Workspace and git

狀態：已確認。

## 分工

git 策略算實作，會因人而異，所以 engine 不管 git 策略：branch 怎麼開、要不要 merge、開不開 MR，都是 agent 照 prompt 做。engine 負責的是每張 item 一個獨立的工作目錄，以及 Repositories 頁上的 repo 有一份抓得到的 clone（D120）。

| | engine | agent / skill |
|---|---|---|
| 建立 `<workspace.root>/<ITEM-KEY>/` | ✓ | |
| 當成 Run 的 cwd，並用 `TASUKI_WORKSPACE` 傳給 agent | ✓ | |
| 記錄在 `Run.workspace` | ✓ | |
| item 到了 `done` 角色那站或已經不在 tracker，刪掉工作目錄與它的 worktree、本地 branch | ✓ | |
| Repositories 頁上的 repo：留一份 clone、Run 前 fetch、在 prompt 列出來 | ✓ | |
| 決定要改哪些 repo | | ✓（item 內容寫 repo 的名字） |
| 開 worktree、開 branch、commit、merge、push | | ✓ |
| 不在 Repositories 頁上的 repo：自己 clone | | ✓ |
| 開 MR | | 可選，不強制 |

## Repositories（D120）

- 每個 repo 一份 bare clone：`<dataDir>/repos/<名字>.git`，遠端的 branch 抓成 `origin/*`。存檔時與 engine 啟動時 fetch，每個 Run 開始前，超過一分鐘沒 fetch 的再 fetch 一次。同一個 repo 一次只有一個 fetch，平行的 Run 不會搶 git 的 lock。
- Run 的 prompt 在 engine 契約後面列出每個 repo 的名字、網址、clone 的路徑與預設 branch，叫 agent 在工作目錄裡開 worktree，例如 `git -C <clone> worktree add <工作目錄>/web -b feature/PROJ-123 origin/main`。worktree 共用 clone 的 objects，第二張 item 起不用再下載整個 repo。worktree 的紀錄寫在 clone 裡，所以 runner 用 `--add-dir` 讓 agent 能寫 `<dataDir>/repos`，env 是 `TASUKI_REPOS`。
- agent 的 cwd 一律是工作目錄，不進 worktree，單一 repo 跟跨 repo 一樣。repo 給 agent 的 CLAUDE.md、AGENTS.md、`.claude/skills` 因此不會自動載入，engine 契約叫 agent 動 repo 前自己讀，skill 先看描述、用到才讀全文（D121）。sdd 這類 plugin 也就一律走多 repo 模式，它的文件放在工作目錄、不進 repo。
- 不用使用者自己的 clone（例如 `~/Project/web`）：從那裡開 worktree，`feature/*` 會長在他的 repo 裡，被 worktree 佔住的 branch 他自己也 checkout 不了。
- 登入兩種，每個 repo 各選：這台機器的，或一把 SSH key。
  - 這台機器的：ssh-agent、`~/.ssh`、credential helper。engine 自己 fetch 用它的環境，runner 多放行 `SSH_AUTH_SOCK` 給 agent push 用。
  - SSH key：Repositories 頁上方的清單，每把有名字、存一次，repo 選要用哪一把。帳號的 key 一把給很多 repo，deploy key 一個 repo 一把；不讓 ssh 一把一把試，是因為別的 repo 的 deploy key 先被 GitHub 接受，就會被拒絕存取這個 repo。engine 寫成 `<dataDir>/repos/keys/<名字>`，設在 clone 自己的 `core.sshCommand`（`ssh -i <key> -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`）。worktree 共用 clone 的 config，agent push 也用這把，乾淨的機器上也一樣。
- 帳號：網址結尾是 `/*` 的一列（例如 `git@github.com:acme/*`）代表那個帳號底下所有的 repo，不用一個一個加。存檔時不 clone；prompt 列出 `<名字>/<repo>` 這種寫法，agent 要哪個就呼叫 `open_repository("acme/web")`，engine 用那一列的登入第一次 clone 到 `<dataDir>/repos/<名字>/<repo>.git`，之後一分鐘內不重 fetch，回傳路徑與預設 branch。clone 交給 engine 不交給 agent，是因為 key、快取、同一個 repo 不同時 fetch 都只有 engine 管得到。帳號那一列拿掉，它底下的 clone 跟單一 repo 一樣等沒有 worktree 時刪。
- 不是只給 agent 用：Agents 頁的 plugin 從 git 拉的時候，網址落在哪一列底下（單一 repo 網址相同，帳號是在它底下，https 與 ssh 寫法視為同一個地方），就用那一列的網址與 SSH key 拉，例如 private marketplace 放在加了 key 的帳號底下就拉得到。沒有 key 的列不改寫，照這台機器的登入。
- 抓不到的 repo 照樣存，Repositories 頁寫著 git 說了什麼，Run 照上次 fetch 到的跑。不擋規則：engine 不知道哪張 item 要用哪個 repo。

## 清掉工作目錄（D120）

不給選，一律刪：agent commit 過的在遠端或 clone 的 branch 上，Run 的 log 另外留著，跟著資料夾消失的只有沒 commit 的半成品，人收進 done 就是不要了。engine 每十分鐘（啟動後第一輪就看）找一次工作目錄底下的資料夾，沒有存活 Run 的，符合其中一個就刪：

- item 在流程 `done` 角色那站。流程沒設 `done` 就不看這條。
- tracker 說這張 item 不存在（`NotFound`）：被刪了、Jira 上移出 project、或換了 tracker。request 失敗不算，網路斷一下不會刪掉人的東西。

刪之前先把資料夾裡的 worktree 從每份 clone 拆掉（`git worktree remove`），它們的本地 branch 一起刪，遠端的 branch 不動，所以 clone 不會越積越多 `feature/*`。Repositories 頁拿掉的 repo，key 當下刪，clone 等上面沒有 worktree 時刪（存檔當下沒有就當下刪）。rework 還要接著用，所以 Run 結束時不刪；刪過之後 item 又被拉回來，下一個 Run 從遠端的 branch 重開 worktree。

這樣能撐住兩件事：一張 item 會動到多個專案，以及多張 item 平行跑時不會在同一份 checkout 上互相踩到。

## 預設的 branch 慣例

這是 skill 的預設行為，不是 engine 的功能。

- item branch：`feature/<ITEM-KEY>`，例如 `feature/PROJ-123`。
- task branch：`task/<TASK-KEY>`，例如 `task/PROJ-124`。
- task 做完 merge 回 item branch。`execute` 由 orchestrator 執行；`dispatch` 由做那張 task 的 agent 自己 merge 回去再 push，下一張從 item branch 開始，前面做的都在（D102）。一個 branch 同時只能在一個 worktree checkout，平行的 task 都 checkout item branch 會撞，所以 prompt 叫它在自己的 worktree 切到 `origin/feature/<ITEM-KEY>` 的 detached HEAD 上 merge，再 `push HEAD:feature/<ITEM-KEY>`（D120）。
- `dispatch` 的 agent 發現 item branch 還不存在就建一個。平行的 task 每張開自己的 worktree，不在同一份 checkout 上切 branch。
- 平行之後要整合的，splitter 可以多開一張 blockedBy 那幾張的整合 task。engine 不知道它是整合用的，它只是一張普通的 task。
- 一張 item 動到多個 repo 時，每個 repo 都用同樣的 branch 名稱。
- 不開 MR 也可以。agent 預設只做兩件事：把各 repo 的 item branch push 上去，並在 item 上留一則 comment 列出 branch 名，供人 review。item 完成後工作目錄會被刪（D120），沒 push 的就沒了，所以 execute 的 prompt 明講回報前要 push。

兩個限制：

1. 不能巢狀命名。git 不允許 `feature/PROJ-123` 與 `feature/PROJ-123/PROJ-124` 同時存在，因為 ref 是檔案，不能同時又是目錄。所以 task 用 `task/` 前綴，不放在 item branch 底下。
2. task 各開 branch 又要平行跑，每個 task 都需要自己的 worktree，同一份 checkout 切不了兩個 branch。不用 worktree 的話 task 只能循序執行。

merge 衝突要有固定的出路：orchestrator 回報 `blocked_manual`（或 `failed`），item 進 `blocked`，engine 寫一則 `system` comment 說明哪個 task 與誰衝突。`dispatch` 底下兩張平行的 task 同時 push 時，後到的被拒（non-fast-forward），agent 拉回來解衝突再 push；解不掉就回報 `needs_input`，question 寫跟哪張衝突，task 轉 `manual`。

## 目錄示意

```
<workspace.root>/
  PROJ-123/                     # cwd for every Run of this item
    repoA/                      # worktree on feature/PROJ-123
    repoA.task-PROJ-124/        # worktree on task/PROJ-124
    repoB/
```

Repositories 頁上的 repo，worktree 從 `<dataDir>/repos/<名字>.git` 建出來；不在頁上的，原始 clone 放哪裡是 skill 的事。上面的目錄命名只是建議。
