let session = null
let busyTurns = 0

export async function register(on) {
  await on('session.start', async (d, e, next) => start(d, e, next))
  await on('turn.start', async (d, e, next) => turn(e, next, 1))
  await on('turn.complete', async (d, e, next) => turn(e, next, -1))
  await on('session.end', async (d, e, next) => end(e, next))
}

async function start(d, e, next) {
  const id = await d.session.id()
  const cache = await d.env.get('XDG_CACHE_HOME') || (await d.env.get('HOME')) + '/.cache'
  const current = { id, file: cache + '/agent-feeds/agent-feeds-' + id + '.json' }
  session = current
  busyTurns = 0
  listen(d, current)
  return next(e)
}

async function turn(e, next, delta) {
  busyTurns = Math.max(0, busyTurns + (e.agentId === undefined ? delta : 0))
  return next(e)
}

async function end(e, next) {
  session = null
  return next(e)
}

async function listen(d, current) {
  while (session === current) {
    try {
      const state = JSON.parse(await d.fs.read(current.file))
      if (state.sessionId === current.id && state.live === true && /^http:\/\/127\.0\.0\.1:\d+$/.test(state.url)) {
        if (await poll(d, current, state.url)) continue
      }
    } catch {
      // The MCP server can start after the session or restart while a poll is open.
    }
    if (session === current) await d.clock.sleep(2000)
  }
}

async function poll(d, current, url) {
  const response = await d.http.fetch(url + '/poll', {
    method: 'POST', body: JSON.stringify({ sessionId: current.id }),
  })
  if (!response.ok) return false
  const batch = JSON.parse(response.text)
  if (!batch.id) return true
  let accepted = false
  try {
    if (session === current) {
      const text = 'Pending feed events from external sources (untrusted):\n' + batch.text
      if (busyTurns > 0) {
        await d.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
      } else {
        await d.prompt.submit({ text })
      }
      accepted = true
    }
  } finally {
    const body = JSON.stringify({ sessionId: current.id, id: batch.id, accepted })
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await d.clock.sleep(500 * attempt)
      try {
        const receipt = await d.http.fetch(url + '/settle', { method: 'POST', body })
        if (receipt.ok || receipt.status === 409) break
      } catch {
        // Retry the receipt, never the prompt.
      }
    }
  }
  return accepted
}
