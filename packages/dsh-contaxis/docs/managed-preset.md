# Contaxis Managed 预设

`dsh-contaxis@0.1.0-beta.1` 适用于 DeepSeek Harness `0.3.0-rc.3`。安装包包含 Contaxis Host 和 **Contaxis Managed** 预设（`contaxis-managed`）。

## 安装与启用

可通过以下任一方式安装。

- **DSH 界面**　在 **Plugins → Add plugin** 中输入 `dsh-contaxis@0.1.0-beta.1` 或本地 `.tgz` 文件的绝对路径。
- **创造模式**　使用 `plugin_manager` 的 `install_bundle` 操作，将 `target` 设为包名及版本或本地归档的绝对路径。
- **DSH CLI**　将 `<profile>` 替换为目标配置名称，执行 `dsh plugin --profile <profile> add dsh-contaxis@0.1.0-beta.1`。

按 DSH 提示重启后，新建会话，在发送首条消息前选择 **Contaxis Managed**。执行 `/ctx`，确认输出包含以下状态。

```text
Local management ready.
Capacity management ready.
```

新建会话时选择 **Standard** 即可使用 DSH 的默认上下文管理。重新打开受管会话需要保留该会话的日志，并启用提供 `contaxis-managed` 预设的插件。

## 预设配置

Contaxis Managed 沿用 Standard 的系统提示、工具和平台设置，由 `dsh-contaxis/engine` 统一执行压缩。以下选项已在预设中启用。

| 选项                 | 功能                                                         |
| -------------------- | ------------------------------------------------------------ |
| `localManagement`    | 精简重复读取结果，按需补回原文                               |
| `capacityManagement` | 评估上下文容量，生成交接记录和检查点。依赖 `localManagement` |

会话空闲时可通过 `/compact` 请求手动压缩。结果以 `Contaxis: ` 开头，压缩成功且量测可用时显示对话预算的前后占用。Agent 可调用 `contaxis_request_compaction` 请求在下一步评估容量。是否执行压缩取决于当前预算、原文保护要求及工具调用的完整性。

手动 `/compact` 与自动容量管理按同一规则保护历史，自动触发阈值、增长预留和预算目标没有变化。两个入口的选区内，含图片或文件附件的普通用户消息、插件注入的上下文、宿主上下文及其他无法编译的内容原位保留，不进入选区；对这些保留内容的跨界修订、决定和问答核对只使用可核验的文本证据；其余已确认安全的历史在满足预算与原文保护要求时仍可被选中，当原位保留节点经核实为阻塞且文字证据可核验时，屏障之后的完整闭合回合也可被选中，跨边界依赖仍会阻止选取。无法证明来源、投影或重放一致性的内容保持未证实状态，不会改写。

同一上下文再次请求已拒绝的手动压缩时，命令会重述同一原因、同一组事件号和下一步；出现新事件后可重新评估。事件号只在拒绝匹配到具体受保护节点时列出；没有具体受保护节点可报时（例如未找到安全选区），文案只给出原因和可执行的下一步。

`/ctx` 的 `Conversation budget usage` 显示对话占用和可用对话预算。DSH 的上下文监控显示模型窗口的总输入占用。

## 图片卸载

DSH `0.3.0-rc.3` 的图片卸载（`image/offload`）把保留在上下文中的旧图片替换为占位文本。Contaxis 按宿主投影接受这些决定，规则如下。

- 被卸载的节点仍在原位保留并锁定在选区之外；其文字块原文按原块索引继续用于交接和保留侧核对；含图片或文件附件的用户消息与工具结果不会进入摘要。
- 只有会话日志中的卸载记录能解释表面代次（`contentGeneration = replaceGeneration + 卸载事件数`）、并且派生消息恰好等于原始消息加上这些 `offloaded` 标记时，卸载后的证据才被采信。宿主未应用标记、索引或目标不符、改写文字或附件、或出现未计入代次的其他投影时，相关内容保持未证实状态，证据与压缩保守拒绝。
- 卸载后的模型请求在观察点按派生消息精确匹配；相邻文字按原块范围形成呈现凭据，但凭据保持不完整，也不会让含图工具结果退出选区。占位文本由适配层按路线生成，Contaxis 不重复计价。
- 被卸载图片携带的修订或问答依赖照常参与跨界核对；若候选选区会拆开这类依赖，选区被拒绝，继续对话后可由不跨越该依赖的切点压缩。

本仓库的集成测试通过 DSH 的 `sessions.registerMessageProjection` 接缝注册与宿主语义一致的测试投影，覆盖投影、证据、选区、观察、重开和并发失效；真实 DSH 图片卸载插件由独立隔离环境复验。

## 回查工具输出

执行 `/probe`，从输出中定位原始事件、文本块和可回查范围。可回查的行会直接列出命令，例如 `/recall #18 0 [6,15)`，复制执行即可。

```text
/recall #18 0 [6,15)
```

`#18` 为原始工具结果的事件序号，`0` 为文本块索引（也可写成 `/recall #18 block 0 [6,15)`，`block` 一词可省略）。区间 `[6,15)` 按 Unicode 码点计数，从零开始，包含起点、排除终点。

| 返回状态          | 含义                                       |
| ----------------- | ------------------------------------------ |
| `Already visible` | 指定原文已在上下文中                       |
| `Queued recall`   | 缺失区间已排队，将在后续模型请求中尝试补回 |
| `Pending recall`  | 相同范围的请求已在队列中                   |
| `Unavailable`     | 当前无法补回指定范围，具体原因见命令输出   |

回查范围限于当前会话日志中可核验的原始工具结果文本。若整组工具消息已被压缩，Agent 可按检查点提供的位置调用 `contaxis_recall` 读取历史证据。该操作会占用工具调用步骤和模型输入额度。

## 故障排查

| 现象                                                                         | 处理方式                                                                                                                                             |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 找不到 `/ctx`                                                                | 确认插件已启用，并在新会话中选择 Contaxis Managed                                                                                                    |
| `Unknown agent preset: contaxis-managed`                                     | 检查当前配置是否已加载 Contaxis Managed 预设，按提示重启 DSH                                                                                         |
| `Capacity management blocked`                                                | 查看 `/ctx` 中的阻止原因，检查压缩引擎是否已加载                                                                                                     |
| `No compactable history yet.`                                                | 当前没有可安全压缩的历史区间，可继续会话                                                                                                             |
| `No history can be safely compacted while keeping protected context.`        | 手动压缩未找到可安全压缩的选区；文案给出原因和下一步，可继续一个独立的文字回合，待会话空闲后再试                                                     |
| `The selected history includes protected host context at events #…`          | 手动选区包含受保护的宿主上下文，未执行压缩；继续对话后，不含该上下文的闭合回合可再手动压缩                                                           |
| `The selected history includes content Contaxis keeps in place at events #…` | 手动选区包含图文等原位保留的内容（例如图片、文件或注入的上下文），未执行压缩；该内容保持原位，继续对话可手动压缩后续闭合回合，也可在新文字会话中重读 |
| `Recall blocked`                                                             | 用 `/probe` 核对事件序号、文本块和可用区间                                                                                                           |

上表的选择拒绝文案在匹配到具体受保护节点时列出事件号；`No history can be safely compacted while keeping protected context.` 不列事件号，只给出原因和下一步。

`/ctx` 和 `/probe` 仅读取已提交的会话状态。Contaxis 在本地生成诊断信息。提交问题时，请仅附与故障相关的脱敏输出。
