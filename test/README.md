# 自动化测试结构

原 156 项测试曾全部堆在单个 `test-matrix.mjs`（8478 行 / 547 KB），改一个模块要读整份文件。
现按**被测源码模块**拆分为 18 个套件，保留原有用例执行顺序。

## 目录

```
test/
├── harness.mjs              宿主 mock（localStorage / window / 上下文）+ 用例注册表 + 执行器
├── test-matrix.mjs          入口：按全局序号串起全部套件
└── suites/
    ├── 01-state-core.mjs            36 项  状态机 / 持久化 / 事务 / 生命周期      src/state.js (store/settings/memory-ops)
    ├── 02-migration-io.mjs          13 项  迁移载入 / 导入导出 / 备份兼容        src/migration.js
    ├── 03-acl-pov.mjs               35 项  权限路由 / 知情范围 / POV 双向校验    src/acl.js (participants/ingress/egress)
    ├── 04-injector-budget.mjs       16 项  注入引擎 / 模板 / Token 预算 / 唤醒    src/injector.js (format/select) + prompt.js
    ├── 05-semantic-retrieval.mjs     9 项  向量检索 / 融合打分 / 分词            src/semantic.js (vector/embedding/retrieval)
    ├── 06-extraction-pipeline.mjs   25 项  提炼 / 回溯 / 归并 / 落盘              src/extractor.js + backlog.js + consolidator.js + apply.js
    ├── 07-scene-timemachine.mjs      6 项  现场快照 / 时光机 / 回滚              src/scene.js
    ├── 08-worldbook.mjs             10 项  世界书关联 / 差量写回 / 升格           src/lorebook.js
    ├── 09-parser-schema.mjs          8 项  文本清洗 / JSON 容错 / Schema 准入     src/parser.js + schema.js
    ├── 10-api-network.mjs            8 项  网络请求 / 降级 / 超时 / 鉴权           src/api.js
    ├── 11-ui-commands.mjs           14 项  界面组件 / 指令 / 悬浮球 / 状态栏     src/ui.js + src/ui/* + commands.js
    ├── 12-sdk-contract.mjs           5 项  外部 SDK 契约 / 状态所有权            src/sdk.js
    ├── 13-packaging-integrity.mjs    4 项  打包 / CRC / 版本一致性 / 零环守卫  scripts/pack-zip.mjs + 全仓拓扑
    ├── 14-integration-e2e.mjs        1 项  全链路集成总成                       index.js
    ├── 15-closeout.mjs               6 项  会话归属 / 摘要窗口 / 游标           src/session.js + digest-window.js + backlog.js
    ├── 16-chapter-events.mjs        12 项  章节转述 / 旧楼替换 / 切档 / 定时器  src/chapter-*.js + event-projection.js
    ├── 17-trace-graph.mjs            8 项  生成痕迹图谱 / 因果 DAG / Mermaid    src/trace.js + src/ui/modal-trace.js
    └── 18-channel-observability.mjs  5 项  真实通道遥测 / 双轨诊断 / HUD 横幅  src/channel-status.js + api/embedding/diag
```

拆分当时合计 156 项（T1–T156，与拆分前逐项对应，无删改、无合并）。此后每个版本持续追加
回归用例，**当前全量 221 项**。单独运行章节与旧楼回归可使用 `node test/test-matrix.mjs --suite chapters`，生成痕迹与通道可观测性可使用 `--suite trace` / `--suite observability`。

> 项数以 `npm test` 末行输出为唯一权威口径。本文件里的数字若与实际不一致，说明文档没跟上，
> 应以实跑为准并顺手更新这里——不要反过来怀疑测试。

## 关于用例编号

编号是**全局执行序号**，一旦分配就不再重排，因此会随历史出现跳号与追加并存：

- **T168 不存在**，且从未在 git 历史中出现过（`git log -S "T168"` 为空）。它是编号预留后直接跳过的空位，
  不是被删除、合并或遗漏的用例。
- 新增用例取"当前最大编号 + 1"（如 v0.1.57–0.2.0 依次追加至 T222，因 T168 跳号共 221 项），所以编号不连续属正常现象。

## 运行

```bash
npm test                          # 全量 221 项（权威口径）
node test/test-matrix.mjs --suite acl      # 只跑单个套件
node test/test-matrix.mjs --list           # 列出全部用例与归属
```

`--suite` 模式会先执行 `resetHost()`（清空宿主元数据、localStorage 与状态缓存）再跑，
可用套件模式单独诊断。但**验收仍以全量为准**：用例共用一条累积的会话时间线，
个别用例（例如依赖前序注入、前序注册的监听器）在全量序列下的覆盖更完整。

## 为什么拆分没有改变结果

- **执行序不变**：每条用例末尾的第三个参数是它在原矩阵中的全局序号，harness 按序号升序执行，
  与拆分前的 156 项顺序逐条一致。拆分只改变"代码放在哪个文件"，不改变"什么时候跑"。
- **没有闭包泄漏**：原 `runTests()` 内没有任何局部变量被多个用例共享（仅共享宿主的
  `mockContext` / `mockLocalStorage`），因此搬到独立模块不会丢引用。
- **宿主绑定升为 globalThis**：原 `let mockContext` / `let mockLocalStorage` 改为 `globalThis` 属性，
  用例里既有的 `mockContext = null`、`mockLocalStorage = {}` 写法在 ESM 严格模式下依然成立。
- **import 按套件裁剪**：每个套件只保留自己用例真正用到的符号，路径从 `../src/` 改为 `../../src/`。

## 新增用例的约定

1. 选中套件文件后 `useSuite('<id>')` 已在文件顶部声明，直接 `test(...)` / `testAsync(...)` 即可。
2. 必须传第三个参数（全局序号）。新增用例取 `当前最大值 + 1`，追加在末尾，**不要插队**——
   插队会改变已验证的执行序列。
3. 如用例读写宿主，请自觉用 `try/finally` 还原 `mockContext.chatId` / `chatMetadata` / 注入设置，
   否则会污染后续用例（T153 曾因此只在全量下通过）。
4. 用例依赖的 settings（预算、模板、条数上限）应在用例内显式设定，不要继承前序用例的残留配置。
