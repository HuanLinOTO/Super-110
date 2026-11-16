---
name: onebot-member
description: 用 super110_onebot 查 QQ 的人与群：群列表、群成员列表与详情、陌生人、好友、群荣誉、加群与加好友申请的审批
---

# 查人

## 群

| 动作 | 参数 | 拿到什么 |
|---|---|---|
| `get_group_list` | 无 | 机器人加入的群，每条含 `group_id`、`group_name`、`member_count`、`max_member_count` |
| `get_group_info` | `group_id` | 单个群的资料 |
| `get_group_info_ex` | `group_id` | 更多字段（含群主、创建时间、加群方式等） |
| `get_group_detail_info` | `group_id` | 最详细的一档 |

不知道群号时先 `get_group_list`，不要猜。

## 群里的人

```json
{ "action": "get_group_member_list", "params": { "group_id": "747348481" } }
```

返回每条含 `user_id`、`nickname`、`card`（群名片）、`role`（`owner`/`admin`/`member`）、`join_time`、`last_sent_time`。

**大群的这份列表很大**：几百人的群能到几百 KB，工具会截断并在 `note` 里说「只给了前 N 个」，而且截断的只是一个前缀，不代表完整人群。要按条件找人，先想清楚能不能少要：

| 想做的事 | 更省的路径 |
|---|---|
| 看某一个人的资料 | `get_group_member_info`（`group_id`, `user_id`） |
| 找管理员 | `get_group_member_list` 然后再筛 `role`；大群就接受截断，别硬要全量 |
| 看当前被禁言的 | `get_group_shut_list`（`group_id`） |
| 看谁最活跃 / 群荣誉 | `get_group_honor_info`（`group_id`, `type`） |

`get_group_honor_info` 的 `type`：`talkative` 龙王、`performer` 群聊之火、`legend` 群聊炽焰、`strong_newbie` 冒尖小春笋、`all` 全部。

## 不在群里的人

| 动作 | 参数 | 说明 |
|---|---|---|
| `get_stranger_info` | `user_id` | 陌生人资料，只有公开字段 |
| `nc_get_user_status` | `user_id` | 在线状态 |

## 好友

| 动作 | 参数 | 说明 |
|---|---|---|
| `get_friend_list` | 无 | 好友列表 |
| `get_friends_with_category` | 无 | 按分组的好友列表 |
| `get_unidirectional_friend_list` | 无 | 单向好友（我加了他、他没加我） |
| `get_recent_contact` | `count` | 最近聊过的人 |
| `get_profile_like` | `user_id`, `start`, `count` | 资料卡点赞记录 |
| `set_friend_remark` | `user_id`, `remark` | 好友备注 |

`delete_friend` 默认在 `deniedActions` 里：删了就找不回来。

## 申请：加群与加好友

申请是一条**带 flag 的事件**，flag 是一次性的，事后作废。流程是「先看有哪些申请，再用它给的 flag 批」。

| 动作 | 参数 | 说明 |
|---|---|---|
| `get_group_system_msg` | `count` | 群系统消息：邀请、申请，**flag 从这里拿** |
| `set_group_add_request` | `flag`, `sub_type`, `approve` | 批/拒加群申请，`sub_type` 用系统消息里给的那个 |
| `get_group_ignore_add_request` | 无 | 已被忽略的加群申请 |
| `get_doubt_friends_add_request` | `count?` | 可疑好友申请 |
| `set_doubt_friends_add_request` | `flag`, `approve` | 批/拒可疑好友申请 |
| `set_friend_add_request` | `flag`, `approve`, `remark?` | 批/拒好友申请，`remark` 是批了之后给的备注 |

**不要凭 `user_id` 批申请**：flag 才是实现认的凭据，拿群成员列表里的 QQ 号拼一个 flag 一定会失败。

## 机器人自己

`get_login_info`（无参）→ `{ user_id, nickname }`。

发消息见 skill `onebot-message`，群管理见 skill `onebot-group`。