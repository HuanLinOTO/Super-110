#!/usr/bin/env node
// 第二天一条真实入站消息被渲染成什么。含层 2 的 memory hint。
// 用法：node render-inbound.mjs "<消息原文>" [threadKey]
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const topicsDir = join(here, 'memory', 'topics')
const [text = '', thread = 'onebot:3509949348:group:876543210'] = process.argv.slice(2)

const hits = []
for (const name of readdirSync(topicsDir)) {
  const raw = readFileSync(join(topicsDir, name), 'utf8')
  const topic = (raw.match(/^topic:\s*(.*)$/m) ?? [, ''])[1]
  if (/onebot|github/.test(raw) || name) hits.push(topic)
}

const hint = hits.length ? `<memory hint>这个话题有 ${hits.length} 条记忆：${hits.join(' / ')}</memory>` : ''
const line = `<msg source="onebot" channel="group" channel_id="876543210" reply_to="group:876543210" sender="幻灵qwq(3509949348)" addressed="true" time="2026-11-12T10:04:11+08:00">${text}</msg>`
console.log(line)
if (hint) console.log(hint)
