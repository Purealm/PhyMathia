# 参与 PhyMathia 开发

这份文档写给要动手改代码的人，汇总了在公开仓库内完成开发、构建与验证所需的全部硬规则与常用门禁（外部贡献者按本文件即可完成完整开发与提交流程；维护者本机额外的私有工作笔记位于 `.gitignore` 排除的 `AGENTS.md` / `docs/` 中，不作为外部贡献前置条件）。

## 硬规则

1. **启动**：`node scripts/ops/py.mjs src/main.py -p 5050`（自动用项目虚拟环境
   `.venv-windows/Scripts/python.exe` / `.venv-linux/bin/python`；别直接用 PATH 里的 `python3`，
   WorkBuddy 沙箱会把它顶成自带的 3.13 裸环境，没有项目依赖）。服务**不带 `--reload`**，改完 `src/main.py` 或后端 `.py` 要杀掉旧进程重启。
   提示词是代码内常量（`src/server/prompts.py` 与 `src/harness/prompts.py`，两份别改混；
   旧的 `src/system prompt.md` 已退役）。冒烟：`curl -s localhost:5050/health`。
2. **前端是打包产物**：页面只加载 `/dist/app.js`。改 `src/static/js/*.js` 后
   `npm install && npm run build:js` 再刷新页面（服务端已发 no-cache + ETag，普通刷新即得新 JS，
   硬刷新兜底）；只改查看器子集（`viewer-*.js` 及其 entries）另跑 `npm run build:viewer`。
   **改 CSS 或 `/phi/phi-pet.*` 后同样要跑一次 `npm run build:js`**——页面实际加载的是构建压出的
   `src/static/dist/*.min.css`（`index.html` / `viewer.html` 的链接由构建改写指向 min 版），源 CSS
   的注释是设计文档，**绝不原地压缩**；`?v=` 缓存版本号由构建按压缩产物内容哈希自动刷新。
   `dist/` 下的 `app.js` / `viewer.js` / `*.min.css` 都是产物，**不要手改**；
   `scripts/build/build_frontend.mjs` 里的文件顺序 = 脚本加载顺序，改组必改它。
3. **localStorage 键统一 `phymathia_` 前缀**（常量集中在 `config.js`）。带会话后缀的键
   （`msgs_` / `graph_` / `graph_history_` / `harness_history_` + sid）按会话隔离，切会话时别混用。
   前端是原生 JS 顶层脚本，全局函数与 `window.*` 跨模块可调；写共享工具前先看 `utils.js` 里有没有。
4. **拆通道 / 删入口 / 改发送链的改动，收尾必须真发一次**：在配置了可用模型（mock 上游也行）的状态下，
   把每条幸存通道都真跑通并逐条记录——完整清单见 `scripts/gates/verify_send_channels.mjs`（当前 ①–⑩）。
   静态检查全绿不等于真机能发，回归沙箱没配模型是走不到发送段的。

## 验证

```bash
node scripts/ops/py.mjs -m pytest tests/ -q          # 后端单测
node scripts/gates/frontend_smoke.mjs      # 前端冒烟（需先 npm install）
```

**基线数字以最近一次全量实跑为准，勿照抄旧值。**

下面是隔离回归脚本，改到对应领域时一起跑：

| 脚本 | 覆盖 |
|---|---|
| `scripts/gates/review_stage0_frontend.mjs` | 冻结契约（改预期前先确认契约意图） |
| `scripts/gates/review_stage1_clear.mjs` | 清空画布 |
| `scripts/gates/review_stage1_undo.mjs` | 撤销 |
| `scripts/gates/review_stage2_frontend.mjs` | 阶段 2 交互 |
| `scripts/gates/review_f3b_frontend.mjs` | Φ 改图的应用判定 |
| `scripts/gates/review_badge_frontend.mjs` | 画像角标快照 |
| `scripts/gates/review_tasks_frontend.mjs` / `scripts/gates/review_tasks_e2e.mjs` | 任务列表 |
| `scripts/gates/review_viewer_readonly.mjs` | 查看器只读模式 |
| `scripts/bench/continent_regression.mjs` | 知识大陆 |

性能数字用 `node scripts/ops/py.mjs scripts/bench/perf_profile_baseline.py` 现测。

给 `scripts/gates/frontend_smoke.mjs` 加用例时，共享 localStorage 键且会 `await` 的用例必须放在文件末尾的
「串行边界」段，否则会与在途的异步用例互踩。改完跑全量再收尾。

## 前端类型检查与加载顺序契约

`npm run verify` 链首已接入三道静态门禁（`tsc --noEmit`、`check_ts_ratchet.mjs`、`check_load_order.mjs`），改动 `src/static/js/` 或 `scripts/build/build_frontend.mjs` 时必须全绿：

- **类型检查口径（`tsconfig.json`）**：
  - `module: "none"` 是必需项：前端把 `entries` 里全部脚本拼成一个 `<script>` 共享全局作用域，跨文件裸名调用依赖「脚本模式」；改成 `esnext` 会令文件互不可见、检查失效。
  - `checkJs: false` + `// @ts-check` 渐进点亮：只对首行带 `// @ts-check` 的文件做类型检查（不开启 `checkJs: true` 或 `strict: true`），避免对存量无类型代码一次性炸出海量报错。
  - 全局类型声明放在 `src/static/types/globals.d.ts`（`tsconfig.json` 的 `include` 已纳入，不参与构建打包）：`window.*` 导出、`PhySession`/`PhyGraphNode` 等核心结构跨文件共享；新增跨文件全局符号时补这里，别写进业务 JS。
  - 棘轮门禁（`npm run check:ts-ratchet`）：`src/static/js/` 下任何**新增** `.js` 文件必须在首行写 `// @ts-check` 并通过 `tsc --noEmit`；已点亮文件不得回退去掉标记。新点亮或拆出文件后跑 `node scripts/gates/check_ts_ratchet.mjs --update` 锁定进 `scripts/gates/ts_ratchet_baseline.json`。
- **加载顺序门禁（`scripts/gates/check_load_order.mjs`）**：
  - 判定口径：按 `build_frontend.mjs` 的 `entries` 顺序扫描每个文件的**顶层 TDZ 声明**（`const`/`let`/`class`）与**加载期顶层引用**，**只报一定错的前向引用**（B 在 A 之前加载期读 A 的顶层 TDZ 声明，运行时必抛 `ReferenceError`）；函数体内的运行期引用不误报，IIFE 体内的加载期引用为已知静态边界，不强行追进。
  - 反查用法：
    ```bash
    node scripts/gates/check_load_order.mjs --why CONTINENT_HUE_COUNT  # 反查某符号的声明位置与加载期引用链
    node scripts/gates/check_load_order.mjs --edges                    # 列出全部真实加载顺序约束边
    ```

## 结构速览

- `src/harness/` Φ 助手后端 Python 包（包名 `harness.*`），路由挂 `/api/harness`。**它有自己的 `prompts.py`，
  与 `src/server/prompts.py` 是两份，别改混。**
- `src/server/` 后端模块包；`src/static/js/` 前端模块；`src/static/vendor/` 是
  KaTeX / Marked / Mermaid / DOMPurify 的本地副本（零 CDN 依赖，别换成线上引用）。
- `data/` 运行时数据（服务首次启动自动创建，已在 `.gitignore` 里）：账号化后按
  `data/users/<账号>/` 分目录存 `sessions.json` / `messages/` / `kv/` / `models.json` /
  `knowledge.json` / `formulas.json` 等；`data/users/accounts.json` 是账号表，
  `data/backup/`、`data/usage/`、`data/profiles/` 等是全局共享数据。
- `scripts/` 构建与测试；`tests/` 后端单测。

## 常见问题

- **公式速查没内容？** 公式由对话自动收集（AI 输出 `<formula>` 标签）。旧库脏数据
  （单字符 / 无效 LaTeX）会被过滤不显示。
- **改难度等级？** `LEVEL_PROMPTS` 在 `src/server/config.py`，改后重启。
- **搜索前端代码时注意**：`app.js` / `viewer.js` / `*.min.css` 是压缩产物，
  `grep` 搜它们会刷出海量无关输出，记得排除。
