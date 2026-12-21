# Changelog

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
