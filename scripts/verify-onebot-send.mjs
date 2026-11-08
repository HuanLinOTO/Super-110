/**
 * Send one real message through a live OneBot implementation.
 *
 * This is the outbound smoke test that does not need a person: it dials the
 * same endpoint the bot dials, sends `send_group_msg`, and prints what the
 * implementation answered. A bot that cannot do this cannot answer anybody,
 * however good its reasoning is.
 *
 * Deliberately takes the target as an argument and refuses to run without one:
 * a script that guesses a group is a script that eventually messages strangers.
 *
 *   SUPER110_ONEBOT_ENDPOINT=ws://127.0.0.1:3001 \
 *   SUPER110_ONEBOT_TOKEN=… \
 *   node scripts/verify-onebot-send.mjs --group 123456789 --text '自检'
 *
 * @module scripts/verify-onebot-send
 */

const flag = (name, fallback) => {
  const at = process.argv.indexOf('--' + name)
  if (at >= 0 && process.argv[at + 1] !== undefined) return process.argv[at + 1]
  return fallback
}

const endpoint = flag('endpoint', process.env.SUPER110_ONEBOT_ENDPOINT ?? '')
const token = (flag('token', process.env.SUPER110_ONEBOT_TOKEN ?? '')).trim()
const group = flag('group', '')
const user = flag('user', '')
const text = flag('text', '自检：十一灵出站通道正常。这条是本机调试实例发的，看到即可，不用回。')

if (endpoint === '') {
  console.log('SKIP: no endpoint (set SUPER110_ONEBOT_ENDPOINT or pass --endpoint).')
  process.exit(0)
}
if (group === '' && user === '') {
  console.log('SKIP: pass --group <id> (or --user <id>) so this never guesses a target.')
  process.exit(0)
}

const Socket = globalThis.WebSocket
if (typeof Socket !== 'function') {
  console.error('FAIL: this Node has no global WebSocket.')
  process.exit(1)
}

const headers = token === '' ? {} : { Authorization: 'Bearer ' + token }
const socket = new Socket(endpoint, { headers })
const action = group === '' ? 'send_private_msg' : 'send_group_msg'
const params = group === '' ? { user_id: Number(user), message: text } : { group_id: Number(group), message: text }
const echo = 'verify-' + String(Date.now())

const finish = (code, line) => {
  console.log(line)
  try {
    socket.close()
  } catch {
    // already gone
  }
  process.exit(code)
}

const timer = setTimeout(() => finish(1, 'FAIL: no response within 15s'), 15_000)

socket.addEventListener('open', () => {
  socket.send(JSON.stringify({ action, params, echo }))
})

socket.addEventListener('message', (event) => {
  let payload
  try {
    payload = JSON.parse(String(event.data))
  } catch {
    return
  }
  // Events arrive on the same socket; only the echo we sent is our answer.
  if (payload.echo !== echo) return
  clearTimeout(timer)
  const ok = payload.status === 'ok' || payload.retcode === 0
  const detail = payload.data === undefined ? payload.wording ?? '' : JSON.stringify(payload.data)
  finish(ok ? 0 : 1, (ok ? 'PASS: ' : 'FAIL: ') + action + ' → ' + detail)
})

socket.addEventListener('error', () => {
  clearTimeout(timer)
  finish(1, 'FAIL: socket error (endpoint or token rejected)')
})
