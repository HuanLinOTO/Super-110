---
name: onebot-message
description: 用 super110_onebot 发 QQ 消息、撤回、贴表情、戳一戳、合并转发的写法：消息段全集、CQ 码、message_id 从哪来
---

# 消息：发、撤、贴、转

发聊天内容这件事有两个入口，先把边界分清：

| 场景 | 入口 |
|---|---|
| 回答一个人（群里回一句、私聊回一句） | `super110_reply` —— 拆段、长文转图、审计，回执里有 message_id |
| 主动发一条平台消息、发纯图片/语音/文件、发合并转发 | 本 skill 的 `send_*` |

## 发一条消息

```json
{ "action": "send_group_msg", "params": { "group_id": "747348481", "message": [ { "type": "text", "data": { "text": "禁言 60 秒，别刷了" } } ] } }
```

| 动作 | 参数 | 发给谁 |
|---|---|---|
| `send_group_msg` | `group_id`, `message` | 一个群 |
| `send_private_msg` | `user_id`, `message` | 一个人 |
| `send_msg` | `message_type`（`group`/`private`）, `group_id` 或 `user_id`, `message` | 二选一，参数里两样都得对应 |

成功时 `data` 是 `{ message_id }`，记下来，撤回要用它。

## 消息段的写法

`message` 优先用**消息段数组**：结构清楚，参数不对时实现会明确拒绝。也可以用 CQ 码字符串（`"[CQ:at,qq=1234567] 看下这个"`），但混着引号和转义容易写错。

| type | data | 说明 |
|---|---|---|
| `text` | `text` | 纯文本 |
| `at` | `qq` | `qq` 传 `"all"` 是 @全体（先确认还有次数：`get_group_at_all_remain`） |
| `reply` | `id` | 引用一条消息，`id` 是消息 id；只能引用同一会话里的 |
| `image` | `file`, `sub_type?` | `file` 可以是 `http(s)` 链接、`base64://...`、本机绝对路径（工具会自己读成 base64） |
| `face` | `id` | 系统小表情，`id` 是数字编号 |
| `mface` | `emoji_id`, `emoji_package_id` | 商城表情/超级表情 |
| `record` | `file` | 语音，`file` 同上；转码由实现负责 |
| `video` | `file` | 视频，`file` 同上 |
| `file` | `file`, `name?` | 会话里的文件段（群文件另有 `upload_group_file`，见 skill `onebot-file`） |
| `json` | `data` | 卡片正文（JSON 字符串） |
| `node` | `user_id`, `nickname`, `content` / `id` | 合并转发的一个节点，只在 `*_forward_msg` 里用 |

**图片路径不用自己编码**：段里的 `data.file` 是本机绝对路径时，工具会在发出前读成 `base64://`，因为 NapCat 在它自己的容器里打不开这里的路径。10 MB 以上会被拒绝，改用链接。

**群里别裸发 @**：一条只有 `at` 段的消息读起来像踢馆。

## 撤回

```json
{ "action": "delete_msg", "params": { "message_id": 2002233 } }
```

`message_id` 从哪来：
- `super110_reply` 的回执、本工具 `send_*` 返回的 `data.message_id`；
- 别人那条：`get_group_msg_history` / `get_friend_msg_history` / `get_msg` 里带着；
- 平台推来的事件里也有，但那是 worker 侧的东西，router 侧看不到。

能撤的只有自己两分钟内发的；管理员/群主另有权限，撤回失败看 `retcode`。

## 贴表情 / 表态

```json
{ "action": "set_msg_emoji_like", "params": { "message_id": 2002233, "emoji_id": "76", "set": true } }
```

`emoji_id` 是 QQ 内部的表情编号（`76` 是「赞」），不是 emoji 字符。`set: false` 是取消。查谁贴过：`get_emoji_likes`（`message_id`）。

## 戳一戳

| 动作 | 参数 |
|---|---|
| `send_poke` | `user_id` |
| `group_poke` | `group_id`, `user_id` |
| `friend_poke` | `user_id` |

群里戳人用 `group_poke`，同样 `group_id` 要对得上。

## 合并转发

把几条已有消息打包成一张聊天记录卡片：

```json
{ "action": "send_forward_msg", "params": { "group_id": "747348481", "messages": [ { "type": "node", "data": { "id": "2002233" } }, { "type": "node", "data": { "id": "2002234" } } ] } }
```

节点两种写法：给 `id` 引用已有消息，或给 `user_id`/`nickname`/`content` 自造一条。群里用 `send_group_forward_msg`，私聊用 `send_private_forward_msg`，参数与上面同形。

**展开**一张别人发的合并转发用 `super110_forward`，不要用 `get_forward_msg` 自己拼——前者会把内容排成人能读的样子。

## 其它几个顺手的

| 动作 | 参数 | 用途 |
|---|---|---|
| `get_msg` | `message_id` | 按 id 读回一条消息原文 |
| `mark_msg_as_read` / `mark_group_msg_as_read` / `mark_private_msg_as_read` | `message_id` | 把消息标记为已读 |
| `ocr_image` | `image` | 识别图片里的文字 |
| `translate_en2zh` | `words`（字符串数组） | 英文转中文 |
| `get_file` / `get_image` / `get_record` | `file` | 取下载链接（录音还能用 `out_format` 要 mp3/amr/wav/silk） |
| `get_ai_record` / `send_group_ai_record` | `group_id`, `character`, `text` | 群 AI 语音 |
