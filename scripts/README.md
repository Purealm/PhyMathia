# scripts/ 索引

2026-12-25 起，顶层脚本按用途分到五个目录；根目录只留共享基础设施与索引：

- `lib/`：共享工具（`test_server.mjs` 隔离实例、`chromium.mjs`、`css_entry.mjs` 等）
- `frontend_smoke/`：前端冒烟用例（入口在 `gates/frontend_smoke.mjs`）
- `README.md`：本索引

> 历史文档（`docs/日志/2026/*`、`docs/archive/*`、`docs/backlog-archive.md`）里仍可能出现迁移前的 `scripts/<名>` 路径；按下文分类表或 `scripts/{build,gates,ops,bench,archive}/<名>` 对应即可（`.mjs`/`.py` 扩展名不变）。现役配置、测试、手册和 CI 已全部改用新路径。`scripts/frontend_smoke.mjs` 入口现在 `scripts/gates/frontend_smoke.mjs`；`scripts/viz_spec_golden/` 在 `scripts/gates/viz_spec_golden/`；`scripts/utopia_opener/` 在 `scripts/ops/utopia_opener/`；`scripts/spike_viz_check/` 与 `scripts/spike_viz_phi/` 在 `scripts/archive/`。

## 1. build/（构建脚本）

| 脚本 | 用途 | 对应 npm 命令 |
|---|---|---|
| `build_frontend.mjs` | 将 `src/static/js/` 入口打包为 `dist/app.js` (+sourcemap)、`dist/viz-preview-phi.js` 及 `*.min.css`，并刷新 HTML `?v=` 哈希 | `npm run build:js` |
| `build_muya.mjs` | 构建按需懒加载的 Muya 编辑器包 `dist/muya.js` / `dist/muya.css` | `npm run build:muya` |
| `build_viewer.mjs` | 构建只读分享查看器包 `dist/viewer.js` | `npm run build:viewer` |
| `bump_version.mjs` | 同步递增项目版本号 | `npm run version:bump` |

## 2. gates/（自动门禁与现役回归）

### 自动门禁 / npm 命令

| 脚本 | 用途 | 对应 npm 命令 |
|---|---|---|
| `check_load_order.mjs` | 静态校验 `app.js` 脚本的全局符号加载顺序 | `npm run check:load-order` |
| `check_context_budget.mjs` | 检查 `AGENTS.md` / `backlog.md` / 日志摘要上下文字符预算 | `npm run check:ctx` |
| `check_daily_summary.mjs` | 校验当日日志与日志摘要块 | 收尾自检内部调用 |
| `check_ts_ratchet.mjs` | `@ts-check` 类型棘轮；基线 `ts_ratchet_baseline.json` 同目录 | `npm run check:ts-ratchet` |
| `check_source_assertions.mjs` | T221 丙：冻结 C 类脆弱源码字面断言新增（存量只减不增，`--self-test` 自测，`--report` 看明细） | `npm run check:source-assertions` |
| `check_quick_cards.mjs` | D-L6-9：三本主手册顶部唯一速查卡 ≤50 行/≤3000 字＋锚点＋历史节不删（无 `docs/dev` 跳过） | `npm run check:quick-cards` |
| `check_innerhtml.mjs` | 扫描 `innerHTML` 未转义动态拼接，默认报告模式 | `npm run check:innerhtml` |
| `style_debt.mjs` | CSS/JS 样式债务体检；`--check-important` 锁死 `!important` 上限 | `npm run check:important` |
| `finish_check.mjs` | 收尾自检：上下文预算＋日志/摘要＋暂存区与本轮声明文件比对 | `npm run finish:check` |
| `frontend_smoke.mjs` | 串联 `scripts/frontend_smoke/` 下全部前端冒烟用例 | `npm run verify` |
| `viz_spec_golden.mjs` | 可视化模板黄金快照回归；样例在 `viz_spec_golden/` | `npm run viz:golden` |
| `perf_gate.mjs` | 画布/渲染性能门禁（核心在 `scripts/lib/perf_gate.mjs`） | `npm run perf:gate` |
| `ob_smoke.mjs` | 引导段冒烟 | 按需 |
| `ts_ratchet_baseline.json` | `check_ts_ratchet.mjs` 基线数据 | — |
| `source_assertions_baseline.json` | `check_source_assertions.mjs` 各文件 C 类断言存量基线（只减不增） | — |

### 现役领域回归（`review_*` / 专项）

`review_stage0_frontend.mjs`、`review_stage1_clear.mjs`、`review_stage1_undo.mjs`、`review_stage2_frontend.mjs`、`review_f3b_frontend.mjs`、`review_badge_frontend.mjs`、`review_tasks_frontend.mjs`、`review_tasks_e2e.mjs`、`review_viewer_readonly.mjs`、`review_settings_panel.mjs`、`review_profile_eval.py`

### 现役真机档 / 发送链与专项验证

`verify_send_channels.mjs`、`verify_regen_channels.mjs`、`verify_phi_sessions.mjs`、`verify_generation_resume.mjs`、`verify_history_export.mjs`、`verify_image_send_chains.mjs`、`verify_source_image_send.mjs`、`verify_stream_interrupt_persist.mjs`、`verify_graph_merge_two_devices.mjs`、`verify_knowledge_undo_e2e.mjs`、`verify_load_defer.mjs`、`verify_muya_bundle.mjs`、`verify_node_fs_muya.mjs`、`verify_node_fs_edit_toolbar.mjs`、`verify_utopia_html_export.mjs`、`verify_viz_selection.mjs`、`verify_viz_node_stale_size.mjs`

（隔离实例统一走 `scripts/lib/test_server.mjs`；领域触发条件与耗时见 `docs/dev/testing.md`。）

## 3. ops/（运维与数据工具）

- `next_backlog_id.mjs`：backlog 取号（查 `backlog.md` 与 `backlog-archive.md` 最大编号）
- `compact_digest.mjs`：日志摘要压缩（配合上下文预算闸门）
- `decode_client_error.mjs`：基于 `dist/app.js.map` 离线还原客户端报错堆栈
- `capture_readme_shots.mjs`：拍真实页面截图（唯一允许连真实 5050 的浏览器脚本）
- `sync_phi_preview.mjs`：同步 Φ 预览产物
- `stop_servers.sh`：清理本地测试服务进程
- `backfill_history_archive.py`、`backfill_knowledge.py`：历史归档与知识库回填
- `clean_orphan_sessions.py`、`cleanup_knowledge.py`：孤儿会话与重复知识点清理
- `import_browser_messages.py`：导入浏览器导出的会话消息
- `utopia_opener/`：`.pmu` 文件系统级打开器（`open_pmu.py` 与 Linux/Windows 安装脚本）

## 4. bench/（评测、基准与诊断）

- 评测/演练：`harness_battery.mjs`、`harness_graphs.mjs`、`harness_metrics.py`、`harness_mine_feedback.mjs`、`harness_self_server.py`、`harness_test_server.py`、`knowledge_battery.mjs`、`continent_regression.mjs`、`quiz_loop_regression.mjs`、`visual_baseline.mjs`
- 测量/收资：`perf_profile_baseline.py`、`measure_task_queue.py`、`measure_viz_model_ab.py`、`inventory_viz_corpus.py`、`css_coverage.mjs`
- 探针/mock/诊断：`mock_upstream.mjs`、`prefix_cache_tree_probe.py`、`workflow_cache_race_probe.py`、`debug_canvas_flicker.mjs`（`npm run perf:layers`）、`debug_zoom_flicker.mjs`

## 5. archive/（归档一次性脚本）

历史工单/阶段留档与一次性工具：`debug-t313.mjs`、`spike_muya_roundtrip.mjs`、`verify_backlog570_viz_settle.mjs`、`verify_backup_quota.mjs`、`verify_del.py`、`verify_source_ports.mjs`、`verify_viz_background.mjs`、`verify_viz_phi_sessions.mjs`、`verify_viz_row_defer.mjs`、`test_socratic_fix.py`、`export_git_log_a4.py`、`finalize_deck_images.py`、`gen_devlog_docx.py`、`gen_photo_data.py`、`make_graph_video.py`、`md2pdf_judge_docs.py`，以及 `spike_viz_check/`、`spike_viz_phi/` 两个技术探针目录。

新增一次性脚本请直接放 `archive/` 或对应用途目录，别再堆到 `scripts/` 根；`archive/battery-results/` 存放本地跑出的 `battery-*.json`，已被 `.gitignore` 忽略，不入库。
