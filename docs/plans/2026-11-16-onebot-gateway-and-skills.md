# OneBot 网关工具 + NapCat 文档 skill

> 计划日期：2026-11-16 · 目标：让 router 能用一整个 OneBot 接口面，并且知道怎么用。

---

## 0. 结论

一个工具 `super110_onebot(action, params)`，透传 NapCat 的 action；一份随包走、分目录的 skill 文档，让模型知道每个 action 要什么。

> **落地时的三处取舍（§6 的三问）**
>
> 1. **黑名单 5 个**，不是 6 个：`bot_exit` / `set_restart` / `clean_cache` / `delete_friend` / `set_group_leave`。`_set_model_show` 去掉了——它只是改个展示，删掉它更像是凭印象凑数。
> 2. **`super110_group_files` 留着**。删它是另一个问题（“有了万能工具，专职包装还该不该存在”），和这次要回答的“把整个接口面交给模型”不是一回事，不该混在一个提交里。
> 3. **`skill` 只给 router 开**（`SUPERVISOR_ALLOW`）。worker 本来就看得见全局工具层，它那份 catalog 自动就有我们注册的 provider，不需要额外动作。

不需要改镜像，不需要碰 DSH 源码：`context.skills` 这个缝已经在生产里跑着（`dsh-base` bundle 挂了 `skill` / `skill-filesystem` / `tool-skill` 三行），只是没人往里注册过东西。

三个点要你拍板，见 §6。

---

## 1. 现状（已核实）

| 事实 | 出处 |
|---|---|
| OneBot 现在只有三个专门工具：`super110_reply` / `super110_history` / `super110_forward`（core）、`super110_group_files`（适配器） | `packages/core/src/tools/`、`packages/adaptor-onebot/src/tools.ts` |
| `OneBotTransport.call(action, params)` 本来就是通用网关，但 `OneBotSource` 把它关在 private 里 | `source.ts:99`、`transport.ts` |
| 容器里的 NapCat 有 **174** 个 action（`get_*` 59、`set_*` 31、`send_*` 16、其余 68） | `docker exec napcat sed -n '39853,40160p' /app/napcat/napcat.mjs` |
| `ctx.skills` 服务、`skill` 工具、`skill-filesystem` provider 三件套已在镜像里（dsh 0.2.2-rc.1 自带 330 个包） | `dsh-base/cordis.patch.yml:312-319` |
| router 的工具边界 = preset 装配 + `tools.restrict` 一次 deny，`SUPERVISOR_ALLOW` 是**精确名字**白名单 | `core/src/service.ts:438-479` |
| router 没有 `read`（故意的：`read` 能打开 `local.patch.yml` 里所有凭据） | `SUPERVISOR_ALLOW` 注释、`core/cordis.patch.yml:82-108` |

第二条和第六条决定了整个方案：**工具必须在适配器层**（平台独有能力，不进 `Source` 契约），**文档必须自足**（router 读不了 references 子文件）。

---

## 2. 方案

### 2.1 工具

```ts
super110_onebot({
  action: string,                    // 'set_group_ban'
  params?: Record<string, unknown>,  // 原样透传给 NapCat
})
```

返回：

```ts
{ ok: true, retcode: 0, data: <按体积裁剪后的 data>, ...(note) }
{ ok: false, retcode: N, reason, message }
```

三件事工具自己做，不交给模型猜：

- **action 拼错时给建议**。清单里没有 `get_group_member_lists` → 回 `{ ok: false, reason: 'unknown-action', suggestion: 'get_group_member_list' }`。**只建议，不拦**：NapCat 升级后新 action 不在清单里，硬闸会把可用变成不可用。
- **image / file 段过一遍编码**。`{type:'image', data:{file:'/srv/.../x.png'}}` 里那个路径 NapCat 读不到（它在自己容器里），`source.ts:397-426` 已经踩过这个坑并用 base64 解决了。工具复用同一个 `payloadOf`。
- **返回值按体积裁**。`get_group_member_list` 一个 500 人群能吐几百 KB。超过 24 KB 就截断并明说截了（`note: '返回 312KB，只给了前 24KB；用 count / 更具体的 action 缩小' `）。

### 2.2 三层分工

| 层 | 加什么 | 为什么在这层 |
|---|---|---|
| `OneBotSource.call(action, params)` | 新增公共方法。发送类 action（`send_*` / `upload_*`）过既有 `throttle`，成功的 `send_*` 记进 `ownMessageIds` | 风控和「自己发的消息」这两件事只有 source 知道。工具直连 transport 会绕过两者：一是群里被风控，二是别人回复机器人用工具发的那条时不认成「在跟它说话」 |
| `packages/adaptor-onebot/src/onebot-tool.ts` | `defineTool` + 参数校验 + 裁剪 + 人话错误 | 平台独有能力，按 AGENTS.md 走适配器工具，`ctx.tools.register` 全局注册 |
| `packages/core/src/service.ts` | `SUPERVISOR_ALLOW` 加 `'super110_onebot'`、`'skill'` | 全局注册的工具，router 默认看不见。`'skill'` 这一条同时开两样东西：工具本身，和跟着它一起发布的 skill catalog（`dsh-tool-skill` 只在调用方解析到它那**一份**注册时才发 catalog） |

依赖方向不变：core 不认识 NapCat，适配器自己长出一个工具，白名单给 router 开一道门。Telegram 将来要同类能力时，加 `super110_telegram`，core 一行不动。

### 2.3 危险动作

一个万能工具 = QQ 账号的全部权限。`SUPERVISOR_ALLOW` 连 `generate_image` 都舍不得给 router，现在直接给一把总钥匙，这个取舍要有明确的边界。

**建议：短黑名单 + 配置可调**。默认拒绝 6 个「做了就回不来」的动作：

```
bot_exit  set_restart  clean_cache  delete_friend  set_group_leave  _set_model_show
```

理由：其余 168 个要么只读，要么可逆（禁言能解、撤回的消息群主还能看、踢了能拉回来），要么影响面小到一眼能看见。而上面这 6 个会让 bot 消失、丢缓存、或断掉一段人际关系，且没有第二次机会。

配置字段 `deniedActions`（默认就是上面 6 个），两次部署不同的话能自己改。

**不建议做成「默认只读 + 想写先改配置」**：那等于把 120 个 action 列进白名单，就是 AGENTS.md 里说的「要人记着补」的反面教材。

### 2.4 skill 文档

```
packages/adaptor-onebot/skills/
├── onebot/
│   └── SKILL.md            # 通则：怎么调工具、action 命名、params 形态、retcode、常见坑
├── onebot-message/
│   └── SKILL.md            # 发消息 / 撤回 / 表情回应 / 合并转发 / 消息段全集
├── onebot-group/
│   └── SKILL.md            # 群管理：踢、禁言、管理员、名片、群名、公告、精华、待办、相册
├── onebot-member/
│   └── SKILL.md            # 查人：群列表、成员列表、成员信息、好友、陌生人、申请处理
└── onebot-file/
    └── SKILL.md            # 群文件：列、上传、下载、链接、文件夹
```

**为什么是 5 个 skill 而不是 1 个 skill + references/**：catalog 只在 prompt 里放 name + description（几十字节），加载哪个才付哪个的 token。分目录在这里的落点就是「分 skill」——一个 skill 一个目录一份正文。references 要 `read` 才读得到，而 router 没有 `read`，写了等于没写。

每个 SKILL.md 的前置元数据只要求两个键（`dsh-skill-filesystem` 的解析器缺一个就整个文件丢弃，并 warn 一行）：

```markdown
---
name: onebot-message
description: 十一个灵发 QQ 消息、撤回、贴表情、合并转发的用法与消息段格式
---
```

`name` 要过 `isSkillName`，`description` 是要进 catalog 的那一行——它就是模型决定「要不要加载」的全部依据，写成目录名等于没写。

**provider 写在 `adaptor-onebot` 里，用 `ctx.inject(['skills'], ...)` 动态挂**：

```ts
ctx.inject(['skills'], (scope) => {
  scope.effect(() => scope.skills.registerProvider(() => ({
    name: 'super110-onebot',
    async list() { /* 扫 skills/ 目录，读 frontmatter */ },
    async get(candidate) { /* 读正文，resourceBase 指向目录 */ },
  })))
})
```

三个理由：
- 不能用 `inject: ['skills']`。那样 skills 服务不来，整个 OneBot 适配器就不激活——一次可选功能的缺席把收消息一起带走。`ctx.inject` 是有作用域的旁路，本仓库已经用了三处（`panel`、`tool-md2img`、`settings-slot`）。
- 文档和工具同一个包。改工具时文档就在旁边，漂不了。
- `import.meta.dirname` 定位，零配置。换成 `skill-filesystem` 的 `customSkillDirs` 也行，但那要在 dev 和 prod 各写一条绝对路径（`D:/Projects/...` vs `/opt/super-110/...`），多一个「两次部署会不同」的值。

---

## 3. 文档从哪来

不手写。手写 174 个 action 的参数表必然出错，而且错的那条会被模型当真。

1. **action 清单**：`docker exec napcat sed -n '39853,40160p' /app/napcat/napcat.mjs` —— 那是 NapCat 自己的 enum，`GetGroupMemberList: "get_group_member_list"` 一条一行，174 条。落成 `src/actions.ts` 一个常量数组。
2. **参数签名**：同一个文件 74346 行起是每个 action 的 handler（`{...}` 解构参数名），对照 GitHub 上 `NapNeko/NapCatQQ/packages/napcat-onebot/action/**` 的 TypeScript 类型。
3. **交叉验证**：`napneko.github.io/onebot/api` 的分类和返回字段。

只写 router 真会用的那部分到 SKILL.md 正文；清单里其余的在 `onebot/SKILL.md` 里按命名规律交代（`get_*` 查询、`set_*` 改设置、`send_*` 发出去），并说明「没写到的 action 照样能调，参数按 OneBot 11 惯例猜，错了看 retcode」。

---

## 4. 验收

- **单测**：`params` 校验、裁剪、`payloadOf` 转发、发送类过 throttle、own message 记忆、unknown-action 建议、黑名单拒绝。
- **文档测试**：遍历 5 份 SKILL.md 里出现的反引号 action 名，每一个都必须在 `actions.ts` 里。文档写了个不存在的 action 就红。
- **真机**（部署后）：
  1. `get_group_member_list` 拿回群成员 —— 换一行真数据
  2. `set_group_ban` 禁言 60 秒再解 —— 「可逆」这个判断要真兑现一次
  3. router 的会话里出现 skill catalog，`skill({name:'onebot-message'})` 返回正文
  4. router 主动调一次工具（不是 worker 替它调）

---

## 5. 提交拆分

1. `feat(onebot): 一个工具调完整套接口` —— source.call + 工具 + 白名单 + 测试
2. `feat(onebot): NapCat 的文档随包走` —— skills/ 五份 md + provider + 文档测试
3. `refactor(onebot): 群文件列表不必自成一个工具` —— 删 `super110_group_files`（它是 `get_group_root_files` 的排版包装），白名单同步删

第三个是顺手清理，不能并进第一个：它回答的是另一个问题（有万能工具之后，专职包装还该不该存在）。

---

## 6. 风险与待拍板

**要你拍板的三件事：**

1. **危险动作黑名单**（§2.3）：同意那 6 个吗？还是想更宽/更窄？
2. **`super110_group_files` 删不删**（§5.3）？删了群文件列表就只剩原始 JSON（`file_size: 1288490` 而不是 `1.2 MB`）。
3. `skill` 工具要不要顺便也给 **worker** 用（它本来就看得见全局层，现在只是 catalog 是空的）。给了，worker 也能查 NapCat 文档，派单时不用把参数抄进任务文本。

**风险清单：**

- **权限面**。这是本仓库第一次让 router 拥有不可撤销的对外动作。黑名单只是把一个 174 全集的洞缩小到 168，不是收口。真出事时的止损手段是 `administrators` 和群里的人，不是代码。
- **`get_*` 的体积**。24 KB 截断是拍脑袋的数，第一次真撞上时按实际情况调。
- **NapCat 升级漂移**。清单是快照；工具的「只建议不拦」和文档测试会各挡一半，剩下的一半靠 retcode 说话。
- **和 `super110_reply` 的关系**。reply 走 `deliver`，有 md2img、长文拆分、审计；工具直接 `send_group_msg` 什么都没有。两条发消息的路并存是隐患——但把 reply 的能力塞进网关工具是另一种错误（那是回答的形状，不是平台的能力）。先并存，等真出现「模型偏好用工具发长文」再收。
