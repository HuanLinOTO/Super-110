---
name: onebot-file
description: 用 super110_onebot 管 QQ 群文件：列根目录与文件夹、上传、拿下载链接、改名、移动、转存、删除、建删文件夹、群文件系统信息
---

# 群文件

会话里要一份「给人读的群文件清单」用 `super110_group_files`（大小、上传人、时间都排好了）。要对群文件**动手**（上传、改名、移动、删）才用这里的动作。

## 看

| 动作 | 参数 | 拿到什么 |
|---|---|---|
| `get_group_root_files` | `group_id` | 根目录下的 `files` 与 `folders` |
| `get_group_files_by_folder` | `group_id`, `folder_id` | 某个文件夹里的内容，`folder_id` 从上面那份的 `folders` 拿 |
| `get_group_file_system_info` | `group_id` | 群文件容量：已用多少、上限多少、文件数 |
| `get_group_file_url` | `group_id`, `file_id`, `busid` | 一个可下载的 `url` |

`file_id` 和 `busid` 都来自列表里的那一项，不要自己拼。**链接有时效**，拿到就发出去，别存着。

## 上传

```json
{ "action": "upload_group_file", "params": { "group_id": "747348481", "file": "https://example.com/report.pdf", "name": "周报.pdf" } }
```

`file` 给 **`http(s)` 链接**最稳。拿本机路径要小心：NapCat 跑在它自己的容器里，看不见这台机器上的 `/srv/...` 路径。（消息段里的 `data.file` 本机路径会被工具读成 base64 再发，**但 `upload_*` 的 `file` 不会**——那需要的是 NapCat 那一侧能打开的文件。）

私聊上传用 `upload_private_file`（`user_id`, `file`, `name`）。

## 改

| 动作 | 参数 | 说明 |
|---|---|---|
| `rename_group_file` | `group_id`, `file_id`, `current_parent_directory`, `new_name` | 改名，要带它当前所在目录 |
| `move_group_file` | `group_id`, `file_id`, `current_parent_directory`, `target_parent_directory` | 换文件夹 |
| `trans_group_file` | `group_id`, `file_id` | 转存 |
| `delete_group_file` | `group_id`, `file_id` | 删文件，**不可撤销** |

`current_parent_directory` 就是那项文件里 `folder`/`parent_directory` 字段的值；根目录通常写 `/`。

## 文件夹

| 动作 | 参数 |
|---|---|
| `create_group_file_folder` | `group_id`, `folder_name` |
| `delete_group_folder` | `group_id`, `folder_id` |

删文件夹前先 `get_group_files_by_folder` 看一眼里面有没有东西。

## 闪传与在线文件（用得上再看）

| 动作 | 参数 | 说明 |
|---|---|---|
| `get_flash_file_list` / `get_flash_file_url` | `fileset_id` | 闪传文件集 |
| `create_flash_task` | `files`, `name` | 建闪传任务 |
| `send_flash_msg` | `fileset_id`, `user_id` | 把闪传发给某人 |
| `send_online_file` / `send_online_folder` | `user_id`, `file_path` / `folder_path` | 在线文件 |
| `get_online_file_msg` | `user_id` | 待接收的在线文件 |
| `receive_online_file` / `refuse_online_file` / `cancel_online_file` | `user_id`, `msg_id`（接收还要 `save_path`） | 收、拒、撤 |

这一组依赖 NapCat 侧的文件路径，`save_path` 落的是 NapCat 那台机器的盘。

## 顺手的

- 群里的某个文件段（消息里的 `file`）→ `get_file`（`file`）取下载链接。
- 图片/语音同理：`get_image` / `get_record`。

群管理见 skill `onebot-group`，发消息见 skill `onebot-message`。
