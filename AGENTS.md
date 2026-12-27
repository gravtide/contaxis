# Contaxis 协作规范

## 工作范围与沟通

- 聊天与会话间沟通用简体中文。新工程文档用简体中文，代码标识、API 名、配置键、日志、错误消息及 Conventional Commits 提交信息用英文。引用既有诊断时保留原文。
- 审查、分析和规划默认只读，按任务授权修改或保存交付物。正式实现落在本仓库。独立研究仓库的 `design/engineering-architecture.md` 提供架构依据，`design/implementation-plan.md` 维护阶段计划。工程任务将研究资料作为只读输入。
- 保留用户现有改动和有效兼容承诺。优先复用项目代码和 DSH 已有能力。向用户说明影响其选择的取舍。破坏性、特权或生产操作，以及对外共享敏感数据，须事先取得明确授权。

## 工具链与验证

- Contaxis 是 TypeScript 单包仓库，发布为 `dsh-contaxis` DSH Bundle。根 `package.json` 为 private 的 workspace 根，只放聚合脚本与工具链依赖；唯一发布包在 `packages/dsh-contaxis/`。Node 版本以 `.node-version` 为准，支持范围和 pnpm 版本见根 `package.json`。本地可通过 fnm 选择 Node，使用 Corepack 提供仓库固定版本的 pnpm。依赖版本由根 `pnpm-workspace.yaml` 的 catalog 管理：默认 `catalog` 放共享工具链，`catalogs.dsh` 放 `@deepseek-ai/*`；`peerDependencies` 保持 semver 兼容范围，不换成 catalog。
- 新检出或 worktree 执行 `pnpm ci`，按锁文件安装并由 `prepare` 初始化当前工作树的 Husky。提交时保持钩子启用。`pre-commit` 通过 lint-staged 检查暂存文件，`commit-msg` 通过 commitlint 校验提交信息。
- 按影响选择检查。文档核对内容和格式，局部逻辑运行对应测试，涉及跨模块集成、宿主契约、打包或发布时运行 `pnpm check`，再按变更补充宿主回放。`pnpm check` 包含类型、lint、格式、Vitest 和 tarball 冒烟。Vitest 提供 `test:unit`、`test:contract` 和 `test:integration`，分别覆盖规则、依赖契约和宿主集成。
- `test:tarball` 使用 tsdown 的构建产物验证实际包的隔离安装与宿主加载、释放。涉及入口、导出、随包文件或依赖的改动要核对打包产物。宿主实验使用隔离组合、临时数据目录和可复核夹具。操作真实桌面配置、用户会话或数据前按授权范围执行。

## CI 与发布

- `.github/workflows/test.yml` 为 `main` 的推送和 PR 配置 Linux、Windows、macOS 验证，也支持手动触发。配置、本地验证和远端运行分别报告，远端结论以实际运行记录为准。
- 正式版在根执行 `pnpm run release`，预发布用 `pnpm --filter dsh-contaxis run release --prerelease rc`，也可将 `rc` 换为 `alpha`、`beta` 或 `next`。命令在包目录更新版本和 changelog。创建标签前运行 `node packages/dsh-contaxis/scripts/validate-release.ts "dsh-contaxis@<version>"`（替换为包清单版本）和根 `pnpm check`。发布工作流复核标签和打包产物，以 `latest` 或对应的预发布频道发布通过验证的 tarball，再创建 GitHub Release。试运行用 `cd packages/dsh-contaxis && pnpm exec commit-and-tag-version --path . -t dsh-contaxis@ --dry-run`，不要用 `pnpm run release -- --dry-run`。
- 若 npm 已发布而 GitHub Release 创建失败，先核对注册表上的包名和版本、provenance 对应的仓库及提交，以及 `dist.integrity` 与该次发布的 tarball 是否一致。确认后按授权从已有标签单独补建 GitHub Release，避免重跑 npm 发布。
- 在授权范围内执行本地验证与发布准备。推送、触发正式发布、修改 GitHub 或 npm 发布设置分别遵循用户的明确授权。npm Trusted Publishing 需要为对应仓库和工作流配置 OIDC 信任。只读核查使用公开或已授权的元数据。

## 架构与行为边界

当前宿主入口在 `packages/dsh-contaxis/src/dsh/host.ts`，提供 Bundle 加载与释放骨架。新增业务能力按设计归属逐步落地。

- `dsh/` 管宿主注册、作用域、事件映射、命令与工具入口、宿主操作和回执。`session/` 管事件归并、来源、修订和已提交快照。
- `context/` 协调保留、精简、预算和组装。`compaction/` 负责切点、交接与收束。`memory/` 决定记忆待遇。`recovery/` 核实证据、回访和纠偏范围。
- 插件在 DSH 进程内运行，沿用宿主会话日志、协议、计量、持久化和压缩事务。关键判断使用可独立回放的普通数据。主线程协调管理和提交，执行前复核版本和保护条件。Host 统一观察，按会话和实际预设修订认领请求。每个受管会话只走一条自动改写路径，常规观察与管理以零额外模型调用为基线。
- 权限、用途和受众在可信入口确定。模型输出、工具正文和历史引用沿用原角色。`status`、`inspect` 等只读入口只展示已提交快照及缺口，不修改业务状态、计数、采样或模型可见内容。若宿主记录命令和回显，按可信事件身份隔离。
- 来源按会话谱系、事件、版本、块与原文范围核实，同文重申和事件重放保留各自语义。恢复先沿宿主定位取原件，必要且无法可靠重建时按实际用途保全最小同版原文。缺少覆盖、修订关系或恢复保障时保留未知与原件，撤回依赖该保障的改写。
- 持久改写须在当前请求未获接纳或最终未发送时仍成立。按独立证据确认排队、宿主采用、持久化、实际呈现与明确使用。呈现依赖匹配到含对应范围的实际请求及正常返回，使用依赖可核实的独立引用或业务结果。取消、刷新失败、回执迟到或操作结果未知时按实际日志和范围对账，避免重复执行或覆盖较新的事实。

## 独立会话与验收

- 主会话明确基线、工作树、可写范围、输入契约和验收条件，负责编排、共享契约裁决和合入验收。工程会话自主决定模块内部实现、局部重构、测试数据和常规修复。共享类型、跨模块边界、规则依据、重要运行时依赖、额外模型调用和持久化保障的变动交主会话裁决。产品承诺、权限或显著体验变化由用户决定。
- 并行写入使用独立 worktree 和分支。共享契约由一名负责人先交付，依赖方从包含该契约的共同基线开始。共享配置、锁文件、公共夹具和跨模块集成指定单一负责人。实施会话在分配范围内自测、修复并按任务约定提交。
- 交付时说明基线、候选提交、变更文件、关键取舍、实际运行的验证及剩余缺口。遇宿主行为与契约冲突，给出最小反例、影响和已试方案。集成及独立审查使用明确的候选提交。涉及保护、恢复和采用的验收按风险回放错版、重试、取消、重开或乱序回执，并核对宿主实际结果。
