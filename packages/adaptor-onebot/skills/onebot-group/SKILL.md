---
name: onebot-group
description: 用 super110_onebot 做 QQ 群管理：禁言与解禁、踢人、设管理员、改群名片、群名、群公告、群精华、群待办、群相册、群设置开关
---

# 群管理

**前提**：这些动作大多要求机器人在群里是管理员，群主专属的（改群名、设管理员、设头衔）要求更高。`retcode 1403` 基本就是权限不够，不是参数错。

群号从哪来：会话地址里的 `channel_id`，或 `get_group_list`。

## 禁言

```json
{ "action": "set_group_ban", "params": { "group_id": "747348481", "user_id": "1234567", "duration": 60 } }
```

- `duration` 单位是**秒**。`60` 是一分钟，`600` 是十分钟，`2592000` 是 30 天（上限）。
- `duration: 0` 是**解除**禁言——禁言错了就用它撤。
- 群主与机器人自己禁不了。
- 全体禁言用 `set_group_whole_ban`，`enable: true/false`。
- 看现在谁被禁着：`get_group_shut_list`（`group_id`）。

禁言是可逆的，先禁 60 秒再决定要不要加，比直接上一天强。

## 踢人

```json
{ "action": "set_group_kick", "params": { "group_id": "747348481", "user_id": "1234567", "reject_add_request": true } }
```

`reject_add_request: true` 表示同时拒绝他重新加群。批量踢用 `set_group_kick_members`，`user_id` 传**数组**。

**退群不用它**：`set_group_leave` 是机器人自己退群，默认在 `deniedActions` 里。

## 管理员与身份

| 动作 | 参数 | 说明 |
|---|---|---|
| `set_group_admin` | `group_id`, `user_id`, `enable` | 设/取消管理员，群主专属 |
| `set_group_card` | `group_id`, `user_id`, `card` | 群名片；`card: ""` 是清空，恢复昵称 |
| `set_group_special_title` | `group_id`, `user_id`, `special_title` | 专属头衔，群主专属 |
| `set_group_name` | `group_id`, `group_name` | 群名，群主专属 |
| `set_group_remark` | `group_id`, `remark` | 机器人自己这边的群备注，不动别人的 |
| `set_group_portrait` | `group_id`, `file` | 群头像，管理员即可 |

## 公告与精华

| 动作 | 参数 | 说明 |
|---|---|---|
| `_send_group_notice` | `group_id`, `content`, `image?` | 发群公告。带下划线是 NapCat 的扩展名，就是它 |
| `_get_group_notice` | `group_id` | 现有公告列表 |
| `_del_group_notice` | `group_id`, `notice_id` | 删公告，`notice_id` 从上一条拿 |
| `set_essence_msg` | `message_id` | 设为群精华 |
| `delete_essence_msg` | `message_id` | 取消精华 |
| `get_essence_msg_list` | `group_id` | 当前精华列表 |
| `set_group_todo` | `group_id`, `message_id` | 把一条消息设成群待办 |

精华只要消息 id，不需要群号（消息 id 本身是全局的）；公告反过来要群号。

## 群设置与其它

| 动作 | 参数 | 说明 |
|---|---|---|
| `get_group_at_all_remain` | `group_id` | 还能 @全体 几次 |
| `set_group_sign` / `send_group_sign` | `group_id` | 群打卡 |
| `set_group_search` | `group_id` | 群可被搜索的开关 |
| `set_group_add_option` | `group_id`, `add_type` | 加群方式 |
| `get_group_info` / `get_group_info_ex` / `get_group_detail_info` | `group_id` | 群资料，三档详细程度 |
| `get_group_ignored_notifies` | 无 | 被过滤掉的群通知 |

## 群相册

| 动作 | 参数 |
|---|---|
| `get_qun_album_list` | `group_id` |
| `get_group_album_media_list` | `group_id`, `album_id` |
| `upload_image_to_qun_album` | `group_id`, `album_id`, `album_name`, `file` |
| `del_group_album_media` | `group_id`, `album_id`, `lloc` |
| `do_group_album_comment` | `group_id`, `album_id`, `lloc`, `content` |
| `set_group_album_media_like` | `group_id`, `album_id`, `lloc`, `id` |

`lloc` 是相册里一张图的定位串，从 `get_group_album_media_list` 拿。

## 查人、查群文件

成员与好友见 skill `onebot-member`，群文件见 skill `onebot-file`，消息段与撤回见 skill `onebot-message`。
