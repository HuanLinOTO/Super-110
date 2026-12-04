# AGENTS.md

面向在本仓库里工作的 agent 的开发约定。人类的说明见 [README.md](README.md)。

## 硬约束

1. **零源码 patch**：不修改 DeepSeek Harness checkout 里的任何文件。所有扩展都发生在 `ctx.*` 注册与拦截缝上。
2. **四件套齐全**：`typecheck` / `test` / `build` / `check` 必须能跑，PR 前 `pnpm check` 必须绿。
3. **不导出 default**：插件导出 `name` / `inject` / `Config` / `apply`。唯一例外是 `@super110/preset`：loader 要从插件**对象**上读 `EntryGroup.key`（symbol）和 `Service.init`（生成器），普通函数形状挂不住这两样，所以它沿用 dsh 官方的 `export default class` 形态。
4. **配置用 Schemastery schema**，默认值放在 schema 里；任何两次部署可能不同的值都必须是配置字段。
5. **DSH 包只在 `peerDependencies` + `devDependencies` 成对出现**，加 `peerDependenciesMeta.optional: true`。不要写进 `dependencies`。
6. **版本必须钉到运行时版本**：`@deepseek-ai/*` 的新版可能只挂在 `next` 或 `alpha` dist-tag，`latest` 仍指向旧线（如 `dsh` 的 latest 是 `0.2.2-rc.5`，而运行时是 `0.2.3-alpha.3`）。裸写包名或用 `latest` 会装到不兼容版本，dsh 的版本门禁会直接拒绝加载。写 `^0.2.3-alpha.3`（pin 到 `dsh --version` 的结果），并在 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 里给刚发布的版本开豁免。

7. **本地 dev 实例必须用独立的 `DSH_HOME`**（本仓用 `.dsh-dev/`，已 gitignore）。绝不把 Super-110 的 profile、state directory、credentials 或 server 端口塞进操作员自己的 `~/.dsh`：那会和他的日常 DSH 抢 credentials、抢端口、抢 state 目录，而且他删掉自己的 profile 时不会知道里面混了别人的东西。

## 重构

项目没有发布，没有下游用户，没有兼容包袱。**看到不合理的结构就改**：两层校验、两份配置、两条真理来源，该合并就合并，不要加个 warn 绕过。判据只有一条——改完更短、更清楚，不留技术债，不垒新屎山。行为变了就改测试；不要为了保住一条测试而保住一个坏设计。

## 提交

每实现一个功能提交一次。一个提交只回答一件事：改了什么、为什么改。不要把几件不相干的事攒在一起，也不要等「都做完」再提交一次大的。

## 每个包的骨架

```
packages/<name>/
├── package.json        # type:module + exports + files + dsh.bundle.patch + peers
├── tsconfig.json       # extends ../../tsconfig.base.json
├── cordis.patch.yml    # - insert: [ {id, name, config} ]
├── src/index.ts        # name / inject / Config / apply
└── tests/*.spec.ts
```

`packages/bundle` 是例外：它只有 `package.json` 与 `cordis.patch.yml`，不含编译产物，通过 `workspace:^` 依赖其余包。

## 测试约定

- 与代码同目录的 `tests/`，文件名 `*.spec.ts`。
- 只 mock 非确定边界（LLM、网络、时钟）。其余用真实实现。
- 断言「世界」而不是「自报」：要验证副作用就去读文件/查事件，而不是相信返回值里的一句话。

## 工具放哪一层

判据是「换一个平台，这件事还成立吗」，不是「现在有几个平台实现了」。

- **内核工具**（`packages/core/src/tools/`）：语义在每个平台都有等价物，只是实现可选。它们在 `Source` 契约里是一个可选方法（`history?` / `forward?`），内核把它包成一个永远存在的 `super110_*` 工具，平台不提供就回一句人话。发送（`deliver`）、翻聊天记录、展开合并转发都属于这一类。
- **适配器工具**：平台独有的动作——群文件列表、撤回、禁言、戳一戳。它们不进 `Source` 契约，由适配器用原生 `ctx.tools.register()` 注册，**全局注册**：worker 无配置地继承，router 默认一条也看不见（见下条）。自造的 per-session 注册缝两边都不对——只送到 router，worker 看不见，不要再用。
- **router 的工具集 = 它 preset 的装配**：dsh 的 preset 只能挂工具，不能把全局注册的工具拿掉，所以内核在 `setup` 里枚举全局层、一次 `deny` 掉 `SUPERVISOR_ALLOW`（默认空）之外的全部。这是白名单而不是一份要人记着补的黑名单：新来的全局工具默认被挡，要放宽就写进 allow。
- 内核不替平台开后门：每加一个平台特色就往 `Source` 加一个可选方法和一个 `super110_*` 工具，内核会慢慢长成某个平台的形状。

## 命名

- 包：`@super110/<leaf>`。
- patch 行的 `id`：`super110-<leaf>`。
- 面向模型的工具：`super110_*`（Super 侧）与各工具包自己的名字（worker 侧）。
