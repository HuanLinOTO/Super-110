---
topic: 功能不工作时先分层定位
kind: rule
status: active
evidence:
  - evt_1109_config_row
  - evt_1110_bottest_issue1
  - evt_1111_owner_onebot
first_seen: 2026-11-09
last_seen: 2026-11-11
---

当主人报告某个功能不工作时，先列三种可能逐层验证——没触发 / 触发了被丢弃 / 结果没送达——
再动代码。不要按主人给的原因直接改。

## 依据

- evt_1109_config_row 报「config row changed since the form was read」，看着是保存冲突，
  实际是 readRow 哈希了 override 而 edit 比对的是解析后的 config，默认值一掺和就对不上
- evt_1110_bottest_issue1 报「bot 不理我」，实际是三个互不相干的原因同时成立：
  mention 默认成令牌主人的 login、/notifications 不包含自己仓库的新评论、core 没有 issue 这个概念
- evt_1111_owner_onebot 报「bot 只认 onebot 的主人」，看着是权限，
  实际是名单分隔符用了斜杠而 GitHub 的 id 本身带斜杠
