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

会话空闲时可通过 `/compact` 请求压缩。结果以 `Contaxis: ` 开头，压缩成功且量测可用时显示对话预算的前后占用。同一上下文再次请求已拒绝的压缩时，命令会重述原因。Agent 可调用 `contaxis_request_compaction` 请求在下一步评估容量。是否执行压缩取决于当前预算、原文保护要求及工具调用的完整性。

`/ctx` 的 `Conversation budget usage` 显示对话占用和可用对话预算。DSH 的上下文监控显示模型窗口的总输入占用。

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

| 现象                                                                  | 处理方式                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------------ |
| 找不到 `/ctx`                                                         | 确认插件已启用，并在新会话中选择 Contaxis Managed            |
| `Unknown agent preset: contaxis-managed`                              | 检查当前配置是否已加载 Contaxis Managed 预设，按提示重启 DSH |
| `Capacity management blocked`                                         | 查看 `/ctx` 中的阻止原因，检查压缩引擎是否已加载             |
| `No compactable history yet.`                                         | 当前没有可安全压缩的历史区间，可继续会话                     |
| `No history can be safely compacted while keeping protected context.` | 当前历史受保护，没有可安全压缩的区间，可继续会话             |
| `The selected history includes protected host context.`               | 选区包含受保护的宿主上下文，未执行压缩                       |
| `Recall blocked`                                                      | 用 `/probe` 核对事件序号、文本块和可用区间                   |

`/ctx` 和 `/probe` 仅读取已提交的会话状态。Contaxis 在本地生成诊断信息。提交问题时，请仅附与故障相关的脱敏输出。
