# Contaxis

[![DSH Compatibility][dsh-badge]][dsh-link]
[![npm Beta][npm-badge]][npm-link]
[![License][license-badge]][license-link]

> Contaxis 是 DeepSeek Harness（DSH）的自适应上下文管理插件。它在长会话中精简重复的工具输出，跟踪任务要求的修订，并在接近上下文上限时生成可追溯的交接记录。

## 核心特性

- **渐进式去重**　即使上下文空间充足，也会核对连续读取的文件版本、作用域、调用参数和正文。对已呈现且无需保护的重复结果，以指向完整原文的引用替代。
- **自适应容量管理**　根据近期输入增量的滑动中位数调整压缩时机。独立设置触发阈值与压缩目标，减少连续触发。
- **确定性交接编译**　在本地按规则整理用户指令、助手报告、工具证据和未决事项，记录各项来源，无需额外调用模型生成摘要。
- **多维会话记忆**　按用途、版本、作用范围和生效时间记录保留依据。要求变更时，独立的保留依据仍然有效。
- **按需恢复原文**　按区间差集计算缺失内容，优先在原工具结果中补回。整组消息已压缩时，Agent 可通过检查点回查当时的工具输出。

## 快速开始

适用于 DeepSeek Harness `0.3.0-rc.3`。

1. 在 DSH 的 **Plugins → Add plugin** 中输入 `dsh-contaxis@0.1.0-beta.1` 或本地 `.tgz` 文件的绝对路径。
2. 按 DSH 提示重启。新建会话，在发送首条消息前选择 **Contaxis Managed**。
3. 执行 `/ctx`。以下两项表示局部管理和容量管理均已启用。

```text
Local management ready.
Capacity management ready.
```

Contaxis 仅管理使用该预设的会话。安装后，DSH 的默认预设仍为 Standard。

## 会话命令

| 命令                   | 功能                                                 |
| ---------------------- | ---------------------------------------------------- |
| `/ctx`                 | 查看管理状态、Token 估算、请求计数和最近的检查点     |
| `/probe`               | 查看事件来源、替换关系、已呈现的原文范围和可回查位置 |
| `/recall #18 0 [6,15)` | 请求补回事件 `#18` 第 0 个文本块中指定的原文区间     |
| `/compact`             | 在会话空闲时尝试压缩历史（受管预设提供该命令）       |

[预设配置、原文回查与故障排查](docs/managed-preset.md)

## 工作原理

### 动态预算与双阈值

模型窗口扣除系统提示、工具声明、协议开销、输出预留和安全余量后，得到对话预算 `B`。Contaxis 取最近三次有效输入增量的中位数作为增长预留量 `G`，上限为 `B / 4`。样本不足三次时，`G` 取零。

常规自动管理在占用超过 `B − G` 时评估压缩，优先将占用降至 `B − 2G` 以内。例如，预算为 100,000 Token，最近三次增量分别为 2,000、30,000 和 3,000 Token，则触发阈值为 97,000 Token，压缩目标为 94,000 Token。单次大幅增长对预留量的影响由中位数限制。[预算计算](src/context/budget.ts) · [增长估计](src/compaction/pressure.ts)

### 安全切分与增量交接

Contaxis 优先按完整对话轮次切分历史。超过窗口上限时，还可选择已完成的工具调用组，保持调用与结果配对。含图片或文件附件的用户消息、插件注入的上下文和无法编译的内容原位保留，不进入选区；当这些原位节点被识别为阻塞且其文字证据可核验时，屏障之后满足预算与原文保护要求的完整闭合回合仍可被选中，跨边界的修订、决定和问答依赖仍会阻止选取。只有在满足原文保护要求、计入交接记录后仍能释放空间时，才会提交压缩。[切点选择](src/compaction/selection.ts)

后续压缩会核验已有检查点的来源。相互独立的记录可直接复用。若新回答解决了先前的未决问题，或新指令修订了已有要求，Contaxis 会依据原始事件重新编译相关记录。[交接编译](src/compaction/handoff.ts) · [跨段合并](src/compaction/consolidation.ts)

宿主把旧图片换成占位文本时（DSH `image/offload`），Contaxis 只在会话日志能解释相应代次、且每个可见节点的实时投影等于原始消息加上这些卸载标记时采信卸载后的投影。被卸载的节点继续原位保留，文字块原文用于交接与保留侧核对，图片不会进入摘要；证据、选区、呈现或重开中任何一环无法解释时按未证实处理，保守拒绝压缩。证据入口与压缩提交从进入、异步核验到交付复核同一基底，日志折叠固定到入口游标，期间追加即拒绝且下次从已核实前缀续读；观察器把匹配到的请求保持为内部待定项，正常返回且原件与基底核实后才发布一次呈现凭据，待定项不因步骤事件本身被清除，但下一条主请求进入适配器即被丢弃，后续步骤的步骤事件不为旧项背书。卸载后本地工具结果替换与首页结果分页沿用严格视图，投影未证实时保守拒绝。分叉会话可观察继承节点，但证据入口拒读继承原件，记录了卸载的分叉对继承前缀保守拒绝；重开时不受支持或与日志不一致的投影同样拒绝。[投影核对](src/session/projection.ts) · [卸载记录](src/session/offloads.ts) · [完整证明](src/dsh/verified-ledger.ts)

### 修订追踪与证据恢复

同一段原文可以有多个保留理由。例如，某行日志既是验收依据，也记录了一次失败。验收依据变更后，失败记录仍可作为独立证据保留。回查原文也不会使已撤销的要求重新生效。[记忆选择](src/memory/selection.ts)

恢复时，Contaxis 从请求范围中扣除同一来源已经可见的区间。例如，核对第 16–20 行时，若第 16、17、20 行已可见，则只需补回第 18、19 行。[原文区间差集](src/session/sources.ts)

## 反馈

请通过 [GitHub Issues][issues-link] 提交问题，附上 DSH 与插件版本、复现步骤、预期结果及实际结果。分享诊断信息前，请隐去私有路径、会话标识和业务内容。

## 致谢与许可

分段交接与历史回查借鉴了 [pi-blackhole][blackhole-link]，预算内选材参考了 [pi-vcc][vcc-link]。Contaxis Managed 基于 DeepSeek Harness 的 Standard 预设派生。[第三方声明](THIRD_PARTY_NOTICES.md)

Contaxis 采用 [Apache-2.0][license-link] 许可。

[dsh-badge]: https://img.shields.io/badge/DSH-0.3.0--rc.3-5278ce
[dsh-link]: https://github.com/deepseek-ai/deepseek-harness
[npm-badge]: https://img.shields.io/badge/npm-0.1.0--beta.1-cb3837
[npm-link]: https://www.npmjs.com/package/dsh-contaxis
[license-badge]: https://img.shields.io/badge/license-Apache--2.0-25a296
[license-link]: LICENSE
[issues-link]: https://github.com/gravtide/contaxis/issues
[blackhole-link]: https://github.com/k0valik/pi-blackhole
[vcc-link]: https://github.com/sting8k/pi-vcc
