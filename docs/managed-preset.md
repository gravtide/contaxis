# Contaxis Managed 预设与 Beta 安装

本 Beta 面向 npm 的 `beta` 频道：`dsh-contaxis@0.1.0-beta.1`，宿主兼容范围精确限定为 DeepSeek Harness `0.3.0-rc.3`（清单 `engines.dsh = "0.3.0-rc.3"`）。只安装这一个 bundle，即可获得 Contaxis Host 入口和可选的 **Contaxis Managed** 预设；Standard 仍是新会话的默认预设，原有 `contaxis` 等预设及其行为不变。

## 一个 bundle 里有什么

- **Contaxis Host**：Loader 行 `contaxis`，包名 `dsh-contaxis` 的既有入口（`. / preset / engine / locale / icon` 导出全部保留）。它在宿主内观察会话，不替换宿主模型、工具或传输。
- **Contaxis Managed**：Loader 行 `preset-contaxis-managed`，`@deepseek-ai/dsh-agent-preset` 声明的预设，预设 ID 保持为 `contaxis-managed`，显示名 `Contaxis Managed`，排序 1。它由 DSH `0.3.0-rc.3` 的 Standard 预设样本派生，只做以下已核验改动：
  - 将隔离 `compaction` 组内的 `@deepseek-ai/dsh-compaction-basic` 替换为 `dsh-contaxis/engine`，并设置 `auto: false`；
  - 移除原生 `tool-result-pruner`，同一隔离组仍声明 `toolResultPruner: true`；
  - 保留 `@deepseek-ai/dsh-command-compact`（即 `/compact`）；
  - 在预设末尾追加一次 `dsh-contaxis/preset`，开启 `localManagement: true` 与 `capacityManagement: true`。

  Standard 的系统提示、工具、团队、平台条件和所有 `!!js` 表达式逐行保留。受管会话只有一个 Contaxis 压缩引擎，没有第二个裁剪器；四个 `/contaxis` 子命令 `status`、`inspect`、`recall`、`compact` 均可用。

生成逻辑在 `scripts/managed-preset.mjs`。它先规范化跨平台 CRLF 行尾，再校验内嵌上游样本的长度与 SHA-256（规范化为 LF 后为 `c218f397…6a2a`，7247 字节），然后按锚点生成与已验收 rc.3 受管声明逐字节相同的补丁（SHA-256 `fda5f945…7bb04`），最后与 Host 入口合并成 `cordis.patch.yml`。运行 `pnpm run managed-preset` 可重新生成，`pnpm run managed-preset:check` 只校验不写入。上游样本、来源说明与 DeepSeek MIT 许可分别保留在 `third_party/deepseek-harness/`、`third_party/deepseek-harness/NOTICE.md` 与 `third_party/deepseek-harness/LICENSE`，并随安装包一起提供。

## 安装

1. 如果此前装过本地试用 bundle `@local/dsh-contaxis-managed`，**先移除它**（见下一节），再安装本包。两者都会声明同一个预设 ID `contaxis-managed`，不能同时留在 profile。
2. 安装本包。使用 `plugin_manager` 时，`action: install_bundle`、`target: dsh-contaxis@0.1.0-beta.1`；也可以用 DSH CLI：

   ```sh
   dsh plugin --profile <profile> add dsh-contaxis@0.1.0-beta.1
   ```

   `dsh-contaxis@beta` 指向当前 beta 频道的最新版本；需要可复现验收时请固定到具体版本。安装会由 DSH 自己写入 profile，不要手工修改 profile 的清单或补丁文件。

3. 按提示重启。若宿主不支持热重载或提示需要重启，先完成任务空闲后再重启。
4. 新建会话（不要在老会话中途切换），在发送第一条消息前选择 **Contaxis Managed**。执行 `/contaxis status`，应看到：

   ```text
   Local management ready.
   Capacity management ready.
   ```

   若已产生检查点，第二行会带 `Latest checkpoint #…`。Standard 仍是默认，可随时新建 Standard 会话。

## 从旧试用 bundle 迁移

旧试用方式是主包加独立的 `@local/dsh-contaxis-managed`（`0.0.0`，用 `link:` 指向一个本地目录）。Beta 把这套受管声明收回主包，预设 ID `contaxis-managed`、显示名和引擎名称保持不变；旧受管会话保留同一个预设 ID 与既有检查点，升级后可冷重开，无需手工改写会话日志。

按以下顺序操作，避免两个 bundle 同时声明同一个预设 ID：

1. 保留旧主包 `.tgz` 和旧预设目录作为回退材料；它们不必继续留在 profile 中。确认没有正在运行的受管任务。
2. 用 `plugin_manager` 的 `list_bundles` 核对已安装项，再对 `@local/dsh-contaxis-managed` 执行 `remove_bundle`（或通过 DSH 的插件管理界面移除）。如果同一 profile 里还有旧版开发主包 `dsh-contaxis@0.0.0`，一并移除。
3. 确认列出中没有旧的受管 bundle，再按上一节安装 `dsh-contaxis@0.1.0-beta.1`。不要先装新包再删旧包，也不要同时保留两者。
4. 按提示重启后，在新会话选择 **Contaxis Managed** 并执行 `/contaxis status`；随后冷重开原受管会话，旧会话保留同 ID `contaxis-managed` 与原检查点，再次核对状态与 `/contaxis inspect`。

若同时加载了两个声明者，宿主可能报告重复的 `preset-contaxis-managed` 行或预设诊断。此时移除 `@local/dsh-contaxis-managed`，确认只剩 `dsh-contaxis`，再按提示重载或重启；不要通过手工编辑 profile 来并行保留两份声明。

## 回退与冷重开

- **不改 bundle 的退路**：新建 Standard 会话即可回到宿主默认行为；已有受管会话不会被删除，只是需要 `contaxis-managed` 预设才能继续压缩与回访。
- **完整回退**：在任务空闲时移除 `dsh-contaxis@0.1.0-beta.1`。如果需要回到旧试用流程，再安装旧主包与旧的 `@local/dsh-contaxis-managed` 目录（仍然只能保留一份 `contaxis-managed` 声明），按提示重启。回退前保留所需主包与预设目录。
- **冷重开**：受管会话依赖预设 ID `contaxis-managed` 和可用的 `dsh-contaxis/engine`。若出现 `Unknown agent preset: contaxis-managed`，说明预设未被宿主注册（检查 bundle 是否安装、是否启用、是否只声明了一次）；若预设已登记但引擎状态为 `never started`，检查预设诊断与引擎加载错误。移除预设后无法继续受管压缩；重新装回同 ID 的 Beta 主包并重启后可再次冷重开。

## 命令与工具

| 入口                               | 用途                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/contaxis status`                 | 只读状态：本地管理/容量管理就绪情况、可见节点与替换计数、请求/尝试/返回/失败/取消/未知数、最近检查点。                                                                                                                                                                                   |
| `/contaxis inspect`                | 只读检查：最近可见节点的角色、来源事件位置、被替换位置、已确认的呈现回执与原文范围，以及可用的回访范围。                                                                                                                                                                                 |
| `/contaxis recall #18 0 [6,15)`    | 请求回访一模一样的原始工具文本范围。`#18` 是原工具结果事件序号，`0` 是文本块下标，`[6,15)` 是该文本块内从 0 开始的码点偏移，含头不含尾。已核实范围来自 `inspect` 的实际输出，例如 `Recall ranges #18 block 0 [6,15).` 或 `Missing from the current tool evidence: #18 block 0 [6,15).`。 |
| `/contaxis compact`                | 请求立即尝试一次安全压缩；只有保护、记录与预算检查都通过才提交，无法安全切分时报告原因。没有可压缩历史时报告 `No compactable history yet.`。                                                                                                                                             |
| `/compact`                         | 宿主保留的原生命令；在受管预设中仍走当前隔离压缩引擎。                                                                                                                                                                                                                                   |
| `contaxis_recall` 工具             | 模型按已核实范围回访历史工具证据时使用；仅在 `capacityManagement` 的受管会话中注册。                                                                                                                                                                                                     |
| `contaxis_request_compaction` 工具 | 模型请求下一步做容量检查；不会强制压缩，仍受压力与保护检查约束。                                                                                                                                                                                                                         |

`recall` 成功后可能显示 `Queued recall` 或 `Pending recall`，内容会在下一次获接纳的模型请求中作为原文返回；当前查看的容量或保护条件不足时可能被推迟或报告不可用。`compact` 是本地交接与宿主的既有压缩事务，不改写普通文件，也不删除会话日志。

## 状态、诊断与隐私

`/contaxis status` 与 `/contaxis inspect` 不写入业务状态、计数或模型可见内容；它们读取已提交快照，未知时明确显示 `unknown`。反馈问题时只保留以下实际输出行（数字仅为格式示例，不代表真实会话）：

- 状态：`/contaxis status` 一般只有 6–8 行，可整段保留；至少保留 `Contaxis active. Agent idle. Estimated tokens 12345.`、`Local management ready.`、`Capacity management ready. Latest checkpoint #42 (confirmed).`，以及任何 `Capacity management blocked: …` 或 `Recall blocked: …` 行。
- 检查：保留 1–3 条实际节点行，例如 `#18 tool; sources #12; replaced #17; presented via reply #20; original block 0 [6,15) via reply #20.`；涉及回访时保留原文行，例如 `Replacement #18 from original #12. Recall ranges #12 block 0 [0,37).` 或 `Missing from the current tool evidence: #12 block 0 [6,15).`。
- 分享前自己再看一遍并脱敏：不要粘贴完整会话 JSONL、提示词、工具正文、文件路径、账号或密钥。诊断默认只在本地，Contaxis 不包含遥测、上报或自动上传；反馈完全由你自愿选择内容，通过项目的 GitHub Issues 提交脱敏后的最小摘录即可。

Contaxis 的观察、`status`/`inspect`、回访和压缩沿用宿主已有的会话记录、变更与计量；安装它不会默认新增模型调用，也不改压缩算法或模型选择。

## 已知限制

- 仅验证并接受 DSH `0.3.0-rc.3`；其他版本会被兼容性检查拒绝，需要重新核验后才能放宽。
- 回访只覆盖当前会话自身、已持久化且可核验的**原始工具结果文本块**。用户消息、系统提示、图片/非文本块、失败结果、继承历史和其他会话不在覆盖范围内；同文重申不等于同一原文。
- 压缩可能因首轮宿主注入、图像或呈现不完整、仍在保护期的读取、验证依赖和预算边界而被拒绝或推迟。容量管理显示 `blocked` 时按该行原因处理，不要假定一定能压缩。
- `status` 的估算 Token 来自宿主计量，只是估算；本 Beta 不承诺跨周节省、固定压缩比例或任意会话都能缩短。
- `recall` 的 `#event block [start,end)` 定位来自原文，不能凭猜测填写；一次 `inspect` 只展示最后 6 个可见节点和最多 3 个回访范围，其他位置需要通过 `inspect` 或宿主会话视图核实。

## 开发与验证

```sh
pnpm run managed-preset        # 从内嵌上游样本重建 cordis.patch.yml
pnpm run managed-preset:check  # 只校验已提交补丁是否与样本/生成器一致
pnpm run test:managed-preset   # 生成器、拒绝路径与补丁结构 smoke
pnpm run check                 # 类型、lint、格式、Vitest、受管声明 smoke 与实际 tarball 冒烟
```

这些验证不依赖本机 DSH 安装目录或仓库外路径：上游样本是仓库内文件，生成器只使用 Node 内置模块，安装包的 `third_party/` 携带样本、许可和来源说明。实际 tarball 冒烟会安装构建后的 `.tgz` 到临时目录，检查公开元数据与图标可加载、Host 入口可释放，以及打包文件清单。
