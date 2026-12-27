# DeepSeek Harness 上游样本来源

本目录保留 DeepSeek Harness（DSH）0.3.0-rc.3 的 `@deepseek-ai/dsh-web-app` bundle 中 `presets/standard.patch.yml` 原始内容，作为生成 `cordis.patch.yml` 中 **Contaxis Managed** 预设声明的唯一上游样本。

- 上游项目：<https://github.com/deepseek-ai/deepseek-harness>
- 上游包：`@deepseek-ai/dsh-web-app@0.3.0-rc.3`
- 上游文件：`presets/standard.patch.yml`
- 样本路径：`0.3.0-rc.3/standard.patch.yml`
- 规范化后 SHA-256：`c218f397bd59dc25064388c06e0940d21d6bf303bb8e2575c23eda283fbb6a2a`
- 规范化后字节数：7247（LF 行尾）
- 许可：MIT，全文见同目录 `LICENSE`

## 修改说明

`scripts/managed-preset.mjs` 读取此样本并校验长度与 SHA-256，然后仅做以下可复核修改：

1. 把 Loader 行 ID 改为 `preset-contaxis-managed`，预设 ID 改为 `contaxis-managed`，显示名改为 `Contaxis Managed`。
2. 在隔离的 `compaction` 组中，用 `dsh-contaxis/engine`（`auto: false`）替换 `@deepseek-ai/dsh-compaction-basic`。
3. 移除原生 `tool-result-pruner` 行。
4. 在预设插件末尾追加一次 `dsh-contaxis/preset`（`localManagement: true`、`capacityManagement: true`）。

保留 `/compact` 对应的 `@deepseek-ai/dsh-command-compact`，其余工具、系统提示、团队声明、平台条件与所有 `!!js` Loader 表达式逐行保持不变。生成器不会求值这些表达式。

生成后的受管声明 SHA-256 为 `fda5f9458a4a3de2e58c56d34f6796a50c1085d24fec68356092997aaeb7bb04`；主 bundle 的 `cordis.patch.yml` 把 Contaxis Host 入口与这份声明放在同一个补丁文件中。仓库不包含上游源代码或其依赖，消费者安装发布包不需要本机安装本样本来源。
