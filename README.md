# Contaxis Workspace

本仓库是 [Contaxis](packages/dsh-contaxis/README.md) 的 pnpm workspace。根 `package.json` 为 private，只放聚合脚本与工具链依赖；唯一发布包是 `dsh-contaxis`，位于 `packages/dsh-contaxis/`。

## 目录

| 路径                                 | 说明                                                                                          |
| ------------------------------------ | --------------------------------------------------------------------------------------------- |
| `packages/dsh-contaxis/`             | DSH 自适应上下文管理插件，发布为 [`dsh-contaxis`](https://www.npmjs.com/package/dsh-contaxis) |
| `pnpm-workspace.yaml`                | workspace 成员与依赖版本 catalog                                                              |
| `docs/`、`scripts/`、`src/`、`test/` | 随发布包位于 `packages/dsh-contaxis/` 下                                                      |

## 开发

Node 版本以 `.node-version` 为准，pnpm 版本见根 `package.json` 的 `packageManager`。

```sh
pnpm ci        # 按锁文件安装依赖
pnpm build     # 构建发布包
pnpm check     # 类型、lint、格式、预设、Vitest 与 tarball 冒烟
```

依赖版本由 `pnpm-workspace.yaml` 的 catalog 统一管理：默认 `catalog` 放根与包共享的工具链，`catalogs.dsh` 放 `@deepseek-ai/*`；升级时只改 catalog 条目。

## 发布

正式版在根执行 `pnpm run release`，预发布执行 `pnpm --filter dsh-contaxis run release --prerelease rc`。发布流程与排查见 `AGENTS.md` 与 [`packages/dsh-contaxis/docs/managed-preset.md`](packages/dsh-contaxis/docs/managed-preset.md)。

## 许可

[Apache-2.0](LICENSE)
