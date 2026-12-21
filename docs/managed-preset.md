# 受管试用预设

`scripts/managed-preset.mjs` 从 `@deepseek-ai/dsh-web-app@0.3.0-rc.3` 的 `presets/standard.patch.yml`
生成可独立安装的配置型 bundle：包名 `@local/dsh-contaxis-managed`、版本 `0.0.0`、Loader 行
`preset-contaxis-managed`、预设 ID `contaxis-managed`、显示名 `Contaxis Managed`，固定输出到
`.cache/contaxis-managed/`。

生成器只使用 Node 内置模块，不安装依赖、不修改 profile，也不求值任何 Loader 表达式。它只接受该版 Standard
补丁的原始内容（LF 或 CRLF），并按 SHA-256 固定校验；畸形 YAML、重复行或未知组合都会在写入前被拒绝。
原 Standard 的系统提示、工具、团队、平台条件和表达式保持不变；仅替换 compaction 组中的压缩引擎、移除原生
`tool-result-pruner`，并在预设插件末尾追加一次 `dsh-contaxis/preset`。

## 生成

先从安装包提取 `presets/standard.patch.yml`，然后在本仓库运行：

```sh
node scripts/managed-preset.mjs path/to/standard.patch.yml
```

也可以从 stdin 读取；显式 `-` 同样表示 stdin：

```sh
node scripts/managed-preset.mjs < path/to/standard.patch.yml
node scripts/managed-preset.mjs - < path/to/standard.patch.yml
```

重复运行相同输入会确认已有内容完全一致并成功返回，不重写文件。若目标目录中有额外文件、符号链接或内容不同的文件，
生成器拒绝写入，不删除也不覆盖这些文件；需要重新生成时请先确认并自行移除该目录。

## 安装与验证

在已安装可提供 `dsh-contaxis/engine` 与 `dsh-contaxis/preset` 的主插件的同一 profile 中，用 `plugin_manager`
的 `install_bundle`，把 `target` 设为 `.cache/contaxis-managed/` 的绝对路径即可安装。生成器本身不执行安装，
也不声明会触发额外依赖安装的依赖项。

独立验证不需要改动仓库 CI 配置；样本路径由调用方显式传入，脚本只读取该文件：

```sh
node scripts/managed-preset-smoke.mjs path/to/standard.patch.yml
```

脚本先校验样本的 SHA-256 与长度，再把生成器复制到临时目录运行，检查官方解析结果、仅有的组合改动、`!!js` 保留、
重复运行一致性以及拒绝写入保护。
