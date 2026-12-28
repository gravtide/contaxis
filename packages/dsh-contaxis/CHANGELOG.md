# Changelog

## [0.1.0-beta.4](https://github.com/gravtide/contaxis/compare/dsh-contaxis@0.1.0-beta.3...dsh-contaxis@0.1.0-beta.4) (2026-12-29)

**更新重点 Highlight**

改进图片卸载后的来源核验与证据回查，让自动和手动压缩能在确认投影一致后安全处理历史内容。

Improve source verification and evidence lookup after image offload, so automatic and manual compaction can safely handle history when its projection is confirmed.

- 修复并发卸载期间的核验竞态，并确保呈现凭据只归属于实际返回的请求步骤。
- Fix verification races during concurrent offloads and bind presentation receipts to the request step that actually returned.
- 图片卸载后继续核实证据来源，并在会话重开后恢复检查点回查。
- Preserve evidence source verification after image offload and restore checkpoint lookup after reopening a session.
- 自动压缩保留多模态上下文；手动压缩遇到受保护内容时明确拒绝。
- Keep multimodal context during automatic compaction and refuse manual compaction when protected content is in the selection.

---

### Features

- lock verified offloaded nodes in place during selection ([d2e17e4](https://github.com/gravtide/contaxis/commit/d2e17e40e4160fa99b421f10d4b06377f9125537))
- consume the verified offload ledger in the evidence gates ([5754447](https://github.com/gravtide/contaxis/commit/57544473301f0fd70f0fc243c9778e372b067e9e))
- fold verified image offload projections into the snapshot ([5a9b0c5](https://github.com/gravtide/contaxis/commit/5a9b0c5dedc13611abb20da27c36b72fdcf59522))

### Bug Fixes

- keep in-place content and name manual refusal blockers ([27b24e9](https://github.com/gravtide/contaxis/commit/27b24e9193889d38e2253785ae11468302b5ff5c))
- keep multimodal context in place during automatic cuts ([53ad79e](https://github.com/gravtide/contaxis/commit/53ad79e7a8677eb149bf8567cc91a499de8d27c6))
- name a next step when no safe manual candidate exists ([9cc53e4](https://github.com/gravtide/contaxis/commit/9cc53e4079e6c75fdd9e48ab3c2de5a3d5013a5d))
- verify both sides of interior automatic cuts ([4748e79](https://github.com/gravtide/contaxis/commit/4748e798e1d65cabb557601899168868ac06021f))
- prove the live surface on one basis and publish once ([be46b54](https://github.com/gravtide/contaxis/commit/be46b5433d0c88bf960e650dbb7e4df18644c430))
- bind pending proofs to their step and pin the ledger basis ([a9185ec](https://github.com/gravtide/contaxis/commit/a9185ecb0d6dbed5018bc070611564e8e1295a3d))

### Documentation

- describe image offload scope and conservative refusals ([a416830](https://github.com/gravtide/contaxis/commit/a416830f7fea0c604fa883c4f245f05feb96d3bd))
- scope manual compaction locks and refusal notes ([f27242b](https://github.com/gravtide/contaxis/commit/f27242bca2035af1b2f51d0485dccdcfc5c37a28))

### Tests

- cover managed offload paths and the concurrency matrix ([8dfdace](https://github.com/gravtide/contaxis/commit/8dfdace2a08102b916bbee98b0381bc25ca24dae))
- pin the conservative verification gate with an offload ([ec8cc89](https://github.com/gravtide/contaxis/commit/ec8cc8915d934a05db6ec35eac39e89ee8f5b93f))
- serve history checkpoint readback after offload and reopen ([31c04da](https://github.com/gravtide/contaxis/commit/31c04da563692a36046e5fc5f9c8145b5e51e6a9))
- pin exact request matching and placeholder handling for offloaded images ([2bf38da](https://github.com/gravtide/contaxis/commit/2bf38da1dd071a5dd0e5a5522ae9e0735843d027))
- pin proof races, fork scope and presentation timing ([0ac6f55](https://github.com/gravtide/contaxis/commit/0ac6f551ae03bdccb5524c079b458897dead7cd0))
- wait for the published presentation before reading receipts ([9de1fe1](https://github.com/gravtide/contaxis/commit/9de1fe149ee6d23450ff371bfcc6854668974e66))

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
