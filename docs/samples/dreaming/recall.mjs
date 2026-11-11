#!/usr/bin/env node
// 最小真实召回：扫 topics/ 的 frontmatter + 正文，按关键词打分返回元信息。
// 不引向量库、不引依赖。用法：node recall.mjs "bot 不回消息" [threadKey]
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const topicsDir = join(here, 'memory', 'topics')
const [query = '', thread = ''] = process.argv.slice(2)

const tokens = query.toLowerCase().split(/[\s,，、]+/).filter((t) => t.length > 1)

function parse(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
  if (!m) return { meta: {}, body: text }
  const meta = {}
  let listKey = null
  for (const line of m[1].split('\n')) {
    const item = line.match(/^\s+-\s+(.*)$/)
    if (item && listKey) { meta[listKey].push(item[1].trim()); continue }
    const kv = line.match(/^([a-z_]+):\s*(.*)$/)
    if (!kv) continue
    if (kv[2] === '') { meta[kv[1]] = []; listKey = kv[1] }
    else { meta[kv[1]] = kv[2].trim(); listKey = null }
  }
  return { meta, body: m[2] }
}

const rows = []
for (const name of readdirSync(topicsDir)) {
  const { meta, body } = parse(readFileSync(join(topicsDir, name), 'utf8'))
  if (meta.status === 'superseded') continue
  const hay = (meta.topic + ' ' + body).toLowerCase()
  let score = 0
  for (const t of tokens) if (hay.includes(t)) score += 1
  if (thread && hay.includes(thread.toLowerCase())) score += 2
  if (score === 0) continue
  const gist = body.split('\n').find((l) => l.trim() && !l.startsWith('#')) ?? ''
  const evidence = Array.isArray(meta.evidence) ? meta.evidence : []
  rows.push({
    topic: meta.topic,
    gist: gist.trim().slice(0, 58) + '…',
    path: 'topics/' + name,
    status: meta.status,
    last_seen: meta.last_seen,
    evidence: evidence.slice(0, 2),
    also: evidence.length > 2 ? evidence.length - 2 + ' more' : undefined,
    _score: score,
  })
}
rows.sort((a, b) => b._score - a._score)
console.log(JSON.stringify(rows.slice(0, 3).map(({ _score, ...r }) => r), null, 2))
