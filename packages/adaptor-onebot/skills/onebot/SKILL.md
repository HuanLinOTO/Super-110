---
name: onebot
description: 用 super110_onebot 调 QQ 平台（OneBot v11 / NapCat）原生接口的通则：动作名、参数、返回码、裁剪规则，以及全部 156 个动作的参数速查表
---

# 调用 NapCat 的 OneBot 接口

`super110_onebot({ action, params })` 把整个 OneBot 接口面交给你：`action` 是动作名，`params` 是该动作自己的参数对象，原样转给实现（当前接的是 NapCat）。

## 什么时候不该用它

| 要做的事 | 用什么 |
|---|---|
| 跟人说话（群里回一句、私聊回一句） | `super110_reply` —— 它管拆段、长文转图、审计；本工具只回原始 JSON |
| 翻上文、看别人引用的那条 | `super110_history` / `super110_forward` |
| 列群文件 | `super110_group_files` —— 它把大小、上传人、时间排成人能读的样子 |

其余平台动作（禁言、踢人、审批、名片、撤回、贴表情、群文件管理、群公告、精华、群相册……）都从这里走。

## 一次调用长什么样

```json
{ "action": "set_group_ban", "params": { "group_id": "747348481", "user_id": "1234567", "duration": 60 } }
```

返回：

```json
{ "ok": true, "retcode": 0, "data": null }
```

| 字段 | 含义 |
|---|---|
| `ok` | `retcode === 0` |
| `retcode` | 实现自己的码。0 成功；1400 参数格式不对；1401 不认识这个动作；1403 权限不够（不是管理员）；1404 目标不存在（群、成员、消息） |
| `data` | 动作的返回体。超过 24 KB 会被截断，并在 `note` 里说明给了多少 |
| `error` | 失败时实现自己给的那句话 |
| `note` | 只在返回被裁剪时出现 |
| `suggestion` | 只在动作名不在已知清单里出现，给最接近的两个名字 |

**`ok: false` 不是工具坏了，是平台拒绝了你。** 读 `retcode` 和 `error` 再决定要不要换个动作，不要原样重试三次。

## 参数怎么写

- **id 一律传字符串**：`group_id`、`user_id`、`message_id` 传 `"747348481"` 最稳（数字也能被接受，长数字串在 JSON 里容易丢精度）。
- **消息有两种写法**，见 skill `onebot-message`：消息段数组（推荐）或 CQ 码字符串。
- **图片与文件的 `data.file`** 可以是 `http(s)` 链接、`base64://...`，或本机绝对路径。本机路径会在发出前被读成 base64 —— 因为 NapCat 在它自己的容器里，打不开这里的 `/srv/...` 路径。
- **布尔**用 `true`/`false`。
- **没有参数就省略 `params`**，别传空字符串。

## 会被拒绝的动作

`bot_exit`、`set_restart`、`clean_cache`、`delete_friend`、`set_group_leave` 默认在 `deniedActions` 里，工具直接回 `reason: denied`：这几个做了就没法从外面撤销。**这是部署配置，不是平台拒绝**，换参数重试没有意义。

其余动作都是放行的：只读的、可逆的（禁言能解、踢了能拉回），或结果一眼就能看见的。

## 完整动作清单

动作名全是小写下划线，按用途分四类：`get_*` 查询、`set_*` 改设置、`send_*` / `upload_*` 发出去、`delete_*` / `del_*` 删掉。

参数列是该动作**自己的**参数键名；`—` 表示这个动作没有参数；`？` 表示实现没给参数表，按 OneBot 11 惯例猜，猜错看 `retcode`。

| 动作 | 参数 |
|---|---|
| `_del_group_notice` | group_id, notice_id |
| `_get_group_notice` | group_id |
| `_get_model_show` | model |
| `_mark_all_as_read` | ？ |
| `_send_group_notice` | group_id, content, image |
| `_set_model_show` | model, model_show |
| `bot_exit` | — |
| `can_send_image` | — |
| `can_send_record` | — |
| `cancel_online_file` | user_id, msg_id |
| `check_url_safely` | url |
| `clean_cache` | — |
| `clean_stream_temp_file` | — |
| `click_inline_keyboard_button` | group_id, bot_appid, button_id, callback_data, msg_seq |
| `create_collection` | rawData, brief |
| `create_flash_task` | files, name |
| `create_group_file_folder` | group_id, folder_name |
| `del_group_album_media` | group_id, album_id, lloc |
| `delete_essence_msg` | message_id |
| `delete_friend` | user_id |
| `delete_group_file` | group_id, file_id |
| `delete_group_folder` | group_id, folder_id |
| `delete_msg` | message_id |
| `do_group_album_comment` | group_id, album_id, lloc, content |
| `download_file` | url, thread_count, headers |
| `download_file_image_stream` | file |
| `download_file_record_stream` | file |
| `download_file_stream` | file |
| `download_fileset` | fileset_id |
| `fetch_custom_face` | count |
| `fetch_emoji_like` | message_id, emojiId, emojiType, count, cookie |
| `forward_friend_single_msg` | message_id, group_id |
| `forward_group_single_msg` | ？ |
| `friend_poke` | ？ |
| `get_ai_characters` | group_id |
| `get_ai_record` | character, group_id, text |
| `get_clientkey` | — |
| `get_collection_list` | category, count |
| `get_cookies` | domain |
| `get_credentials` | domain |
| `get_csrf_token` | — |
| `get_doubt_friends_add_request` | count |
| `get_emoji_likes` | message_id, emoji_id |
| `get_essence_msg_list` | group_id |
| `get_file` | file |
| `get_fileset_id` | share_code |
| `get_fileset_info` | fileset_id |
| `get_flash_file_list` | fileset_id |
| `get_flash_file_url` | fileset_id |
| `get_forward_msg` | message_id |
| `get_friend_list` | — |
| `get_friend_msg_history` | user_id, message_seq, count |
| `get_friends_with_category` | — |
| `get_group_album_media_list` | group_id, album_id |
| `get_group_at_all_remain` | group_id |
| `get_group_detail_info` | group_id |
| `get_group_file_system_info` | group_id |
| `get_group_file_url` | group_id, file_id, busid |
| `get_group_files_by_folder` | group_id, folder_id |
| `get_group_honor_info` | group_id, type |
| `get_group_ignore_add_request` | — |
| `get_group_ignored_notifies` | — |
| `get_group_info` | group_id |
| `get_group_info_ex` | group_id |
| `get_group_list` | — |
| `get_group_member_info` | group_id, user_id |
| `get_group_member_list` | group_id |
| `get_group_msg_history` | group_id, message_seq, count |
| `get_group_root_files` | group_id |
| `get_group_shut_list` | group_id |
| `get_group_system_msg` | count |
| `get_guild_list` | — |
| `get_guild_service_profile` | guild_id |
| `get_image` | file |
| `get_login_info` | — |
| `get_mini_app_ark` | type, title, desc, picUrl, jumpUrl |
| `get_msg` | message_id |
| `get_online_clients` | no_cache |
| `get_online_file_msg` | user_id |
| `get_private_file_url` | user_id, file_id |
| `get_profile_like` | user_id, start, count |
| `get_qun_album_list` | group_id |
| `get_recent_contact` | count |
| `get_record` | file, out_format |
| `get_rkey` | — |
| `get_rkey_server` | — |
| `get_robot_uin_range` | — |
| `get_share_link` | fileset_id |
| `get_status` | — |
| `get_stranger_info` | user_id |
| `get_unidirectional_friend_list` | — |
| `get_version_info` | — |
| `group_poke` | ？ |
| `mark_group_msg_as_read` | ？ |
| `mark_msg_as_read` | ？ |
| `mark_private_msg_as_read` | message_id |
| `move_group_file` | group_id, file_id, current_parent_directory, target_parent_directory |
| `nc_get_packet_status` | — |
| `nc_get_rkey` | — |
| `nc_get_user_status` | user_id |
| `ocr_image` | image |
| `receive_online_file` | user_id, msg_id, save_path |
| `refuse_online_file` | user_id, msg_id |
| `rename_group_file` | group_id, file_id, current_parent_directory, new_name |
| `send_ark_share` | ？ |
| `send_flash_msg` | fileset_id, user_id |
| `send_forward_msg` | group_id, messages |
| `send_group_ai_record` | character, group_id, text |
| `send_group_ark_share` | user_id, phone_number |
| `send_group_forward_msg` | ？ |
| `send_group_msg` | group_id, message |
| `send_group_sign` | ？ |
| `send_like` | user_id, times |
| `send_msg` | message_type, group_id, message |
| `send_online_file` | user_id, file_path, file_name |
| `send_online_folder` | user_id, folder_path |
| `send_packet` | cmd, data, rsp |
| `send_poke` | user_id |
| `send_private_forward_msg` | ？ |
| `send_private_msg` | user_id, message |
| `set_diy_online_status` | face_id, face_type, wording |
| `set_doubt_friends_add_request` | flag, approve |
| `set_essence_msg` | message_id |
| `set_friend_add_request` | flag, approve, remark |
| `set_friend_remark` | user_id, remark |
| `set_group_add_option` | group_id, add_type |
| `set_group_add_request` | flag, sub_type, approve |
| `set_group_admin` | group_id, user_id, enable |
| `set_group_album_media_like` | group_id, album_id, lloc, id |
| `set_group_ban` | group_id, user_id, duration |
| `set_group_card` | group_id, user_id, card |
| `set_group_kick` | group_id, user_id, reject_add_request |
| `set_group_kick_members` | group_id, user_id, reject_add_request |
| `set_group_leave` | group_id, is_dismiss |
| `set_group_name` | group_id, group_name |
| `set_group_portrait` | group_id, file |
| `set_group_remark` | group_id, remark |
| `set_group_robot_add_option` | group_id |
| `set_group_search` | group_id |
| `set_group_sign` | group_id |
| `set_group_special_title` | group_id, user_id, special_title |
| `set_group_todo` | group_id, message_id |
| `set_group_whole_ban` | group_id, enable |
| `set_input_status` | user_id, event_type |
| `set_msg_emoji_like` | message_id, emoji_id, set |
| `set_online_status` | status, ext_status, battery_status |
| `set_qq_avatar` | file |
| `set_qq_profile` | nickname, personal_note |
| `set_restart` | — |
| `set_self_longnick` | longNick |
| `trans_group_file` | group_id, file_id |
| `translate_en2zh` | words |
| `upload_file_stream` | stream_id, chunk_data, chunk_index, total_chunks, file_size |
| `upload_group_file` | group_id, file, name |
| `upload_image_to_qun_album` | group_id, album_id, album_name, file |
| `upload_private_file` | user_id, file, name |

## 清单里没有的动作照样能调

这张表是 NapCat 的一个快照。清单外的名字照样会发给实现 —— 升级后新增的动作不该被拦着；名字拼错时 `suggestion` 会给出最接近的两个。

## 查具体情况看哪一份

- 发消息、撤回、表情回应、合并转发、消息段写法 → skill `onebot-message`
- 群管理：禁言、踢人、管理员、名片、群名、公告、精华、待办、相册 → skill `onebot-group`
- 查人：群列表、成员列表、成员详情、好友、陌生人、申请处理 → skill `onebot-member`
- 群文件：列表、上传、下载链接、改名、移动、删除、文件夹 → skill `onebot-file`
