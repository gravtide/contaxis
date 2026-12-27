# M4-A 问答夹具

从 `test/support/question-fixture.ts` 导入 `withQuestionFixture`，使用 `create(id, capacityPresets.managed)` 创建受管 Agent。默认装载 `timed` 模式，官方 `tool-ask-user` 在预设内注册，模拟客户端接入真实 `userQuestions` 服务。使用 `{ placement: 'root' }` 切换到根工具注册，或用 `{ mode: 'legacy' }` 复查旧版阻塞式问答。可传入 `composition` 以回放待验收的预设和引擎。

- `questions.ask(agent, items, batch)` 让脚本化模型发出工具调用。`items` 使用模型端的 `multi_select` 字段。空选项数组且省略 `custom` 表示跳过。
- `'defer'` 走宿主一秒前台超时。`'cancel'` 模拟客户端撤销问答。使用 `questions.answer(agent, callId, batch)` 提交迟答，`questions.state(agent)` 读取实际投影。取消排队中的迟答时，可在调用 `answer` 后、等待前调用 `agent.cancel({ kind: 'user' })`。
- `storageRoot` 位于夹具临时目录，和 JSONL 会话文件分开。用 `mountQuestionStorage(ctx, storageRoot)` 在另一个宿主上下文打开同一后端。调用方负责关闭已打开的域。夹具结束时释放宿主与临时数据。

运行 `pnpm run test:contract test/contract/dsh-questions.test.ts` 复核工具、迟答和存储契约。
