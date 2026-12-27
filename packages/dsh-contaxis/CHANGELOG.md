# Changelog

## [0.1.0-beta.3](https://github.com/gravtide/contaxis/compare/dsh-contaxis@0.1.0-beta.2...dsh-contaxis@0.1.0-beta.3) (2026-12-27)

**更新重点 Highlight**

本版改进 **Contaxis Managed** 会话中 `/ctx` 与 `/compact` 的反馈，并收紧手动压缩对受保护上下文的保护。

This release refines `/ctx` and `/compact` feedback in **Contaxis Managed** sessions and strengthens manual compaction's protection of host context.

- `/compact` 成功时显示压缩前后的对话预算占用，失败时给出可读原因，重试时重述同一原因。
- Manual compaction shows conversation budget usage before and after success, reports readable failure reasons, and repeats them on retry.
- 手动压缩尊重受保护的宿主上下文：没有安全候选或选区包含宿主上下文时拒绝压缩，不改动可见历史。
- Manual compaction respects protected host context: when no safe candidate exists or the selection includes host context, it refuses without changing visible history.

---

### Features

- refine /ctx and /compact feedback and guard manual compaction ([3ffe7b2](https://github.com/gravtide/contaxis/commit/3ffe7b2516be7e04d65806f570474bbf607469bf))

### Documentation

- update architecture paths for the monorepo layout ([385811a](https://github.com/gravtide/contaxis/commit/385811a3e11e07b708838cfef7f19afe6f16aba5))

### Miscellaneous Chores

- centralize dependency versions with pnpm catalogs ([d049500](https://github.com/gravtide/contaxis/commit/d04950064206805a6c004ad5d25fad86c2bc932e))
- move the plugin package to packages/dsh-contaxis ([6f0522a](https://github.com/gravtide/contaxis/commit/6f0522a291e280e4ee069e63bf8dd7a950e09f3a))

### Tests

- narrow the DSH surface contract to published artifacts ([9890631](https://github.com/gravtide/contaxis/commit/9890631b2cb71fe26fe3786b7b51c5121308655c))

## [0.1.0-beta.2](https://github.com/gravtide/contaxis/compare/dsh-contaxis@0.1.0-beta.1...dsh-contaxis@0.1.0-beta.2) (2026-12-22)

**更新重点 Highlight**

在 **Contaxis Managed** 会话中提供四条顶级命令：`/ctx` 查看状态与上下文占用，`/probe` 查看依据与可回查位置，`/recall` 按区间回查原文，`/compact` 手动压缩历史。

Adds four top-level commands to **Contaxis Managed** sessions: `/ctx` for status and context usage, `/probe` for evidence and recallable ranges, `/recall` to restore an original text range, and `/compact` for manual compaction.

- 用 `/probe` 查看节点依据、可回查范围与记忆，并逐行给出可直接复制的 `/recall` 命令。
- Inspect node evidence, recallable ranges, and memory with `/probe`, which prints copyable `/recall` commands one per line.
- 在 `/ctx` 中查看上下文占用与预算（`Context usage U of B (P%)`），量测不可用时回退为估算 Token 数。
- Check context usage against budget with `/ctx` (`Context usage U of B (P%)`), falling back to the estimated token count when the budget is unavailable.
- 用 `/recall` 按区间回查原文，`#18 block 0 [6,15)` 与 `#18 0 [6,15)` 两种写法均可，命令结果统一带 `Contaxis: ` 前缀。
- Restore an original text range with `/recall`, accepting either `#18 block 0 [6,15)` or `#18 0 [6,15)`; command results carry the `Contaxis: ` prefix.

---

### Features

- provide /compact from the managed preset ([b9a3457](https://github.com/gravtide/contaxis/commit/b9a345748157630556778fa5a330979c287e377f))
- replace the /contaxis command with /ctx, /probe, and /recall ([e1558f6](https://github.com/gravtide/contaxis/commit/e1558f6cee3ff82e93bc700a63afbbd71eae69dc))

### Bug Fixes

- widen the capacity smoke window for host path lengths ([144ec52](https://github.com/gravtide/contaxis/commit/144ec527cb6e7f2ab73ae6f9eacb0521247a92b8))

### Miscellaneous Chores

- align TypeScript and build targets with DSH ([55e780a](https://github.com/gravtide/contaxis/commit/55e780aa1a78e526a3113c5740960bbb750e0da3))

### Code Refactoring

- refine the /ctx, /probe, and /recall output copy ([791805b](https://github.com/gravtide/contaxis/commit/791805b30f6ce6aa564dfb65c5f9015d4a657fdf))
- reorganize source modules and test layout ([4bbcd32](https://github.com/gravtide/contaxis/commit/4bbcd32708b79d2bf9d77bbf413e662d72a99957))

## 0.1.0-beta.1 (2026-12-22)

**更新重点 Highlight**

Contaxis 首个公开测试版为 DeepSeek Harness `0.3.0-rc.3` 提供自适应上下文管理。在新会话中选择 **Contaxis Managed** 即可启用。

The first public beta of Contaxis adds adaptive context management to DeepSeek Harness `0.3.0-rc.3`. Select **Contaxis Managed** when starting a new session.

- 自动精简重复的工具输出，根据近期输入增量调整压缩时机。
- Deduplicate tool output and adjust compaction timing based on recent input growth.
- 在本地生成带来源的交接记录，跟踪指令修订和未决事项。
- Compile local handoffs with source references, revised instructions, and unresolved tasks.
- 通过会话检查点回查原始工具输出，按需补回缺失的文本区间。
- Retrieve original tool output from session checkpoints and restore missing text ranges on demand.
