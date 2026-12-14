import { expect, it } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const limit = 256 * 1024

async function drive(events, harness, run, optional = false) {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-check-'))
  const manifest = join(dir, 'feeds.json')
  const feeds = {}
  for (const [name, records] of Object.entries(events)) {
    const fixture = join(dir, `${name}.json`)
    await writeFile(fixture, JSON.stringify(records))
    feeds[name] = {
      command: [process.execPath, '-e', 'for (const text of require(process.argv[1])) console.log(JSON.stringify({text}))', fixture],
      max_pending: 20,
      ...(optional ? { optional: true, scope: { room: { type: 'string' } } } : {}),
    }
  }
  await writeFile(manifest, JSON.stringify({ version: 1, feeds }))
  const transport = new StdioClientTransport({ command: 'bun', args: ['--tsconfig-override', resolve('tsconfig.base.json'), resolve('packages/mcp/src/index.ts')], env: {
    ...process.env, XDG_CACHE_HOME: dir, AGENT_FEEDS_PATH: manifest, AGENT_FEEDS_DEFAULTS: 'false', AGENT_FEEDS_HARNESS: harness,
  }, stderr: 'pipe' })
  const client = new Client({ name: 'test', version: '1' })
  try {
    await client.connect(transport)
    const check = async feed => (await client.callTool({ name: 'feeds_check', arguments: feed ? { feed } : {} })).content[0].text
    const readStatus = async () => (await client.callTool({ name: 'feeds_status', arguments: {} })).content[0].text
    const statusResource = async () => (await client.readResource({ uri: 'feeds://status' })).contents[0].text
    const subscribe = async (feed, room) => (await client.callTool({ name: 'feeds_subscribe', arguments: { feed, scope: { room } } })).content[0].text.replace('Subscribed: ', '')
    const spool = async records => {
      const folder = join(dir, 'agent-feeds')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, `spool-${transport.pid}.json`), records.map(record => JSON.stringify(record)).join('\n') + '\n')
    }
    const deadline = Date.now() + 5000
    while (!optional && Object.keys(events).length) {
      const status = await readStatus()
      if (Object.entries(events).every(([name, records]) => status.split('\n').some(line => line.startsWith(`${name}:`) && line.includes(`queued: ${records.length}`)))) break
      if (Date.now() > deadline) throw new Error(`Feed events did not arrive: ${status}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const waitFor = async (id, count) => {
      const deadline = Date.now() + 5000
      while (true) {
        const status = await readStatus()
        if (status.split('\n').some(line => line.startsWith(`${id}:`) && line.includes(`queued: ${count}`))) return
        if (Date.now() > deadline) throw new Error(`Feed events did not arrive: ${status}`)
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    await run({ check, spool, subscribe, waitFor, readStatus, statusResource })
  } finally {
    await client.close()
    await rm(dir, { recursive: true, force: true })
  }
}

for (const harness of ['claude', 'codex']) {
  it(`${harness}: pages escaped multibyte records without cutting elements`, async () => {
    const first = '🌊&'.repeat(18000)
    const second = '🍀<'.repeat(18000)
    await drive({ alpha: [first, second] }, harness, async ({ check }) => {
      const page = await check()
      expect(Buffer.byteLength(page)).toBeLessThanOrEqual(limit)
      expect(page).toContain(`<feed name="alpha">${first.replaceAll('&', '&amp;')}</feed>`)
      expect(page).not.toContain('🍀')
      const next = await check()
      expect(next).toBe(`<feed name="alpha">${second.replaceAll('<', '&lt;')}</feed>`)
    })
  })
}

it('retains undisplayed runner records per source after unidentified legacy spool records', async () => {
  await drive({ alpha: ['A'.repeat(150000), 'alpha-next'], beta: ['beta-next'] }, 'codex', async ({ check, spool }) => {
    await spool([{ feed: 'retired', text: 'S'.repeat(150000) }])
    const first = await check()
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(limit)
    expect(first).toContain('<feed name="retired">')
    const alpha = await check('alpha')
    expect(alpha).toContain('alpha-next')
    expect(alpha).not.toContain('beta-next')
    expect(await check('beta')).toContain('beta-next')
  })
})

it('omits an oversized singleton with a bounded feed notice and makes progress', async () => {
  await drive({ alpha: ['🌊'.repeat(70000), 'following'] }, 'codex', async ({ check }) => {
    const first = await check()
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(limit)
    expect(first).toContain('alpha')
    expect(first.toLowerCase()).toContain('omitt')
    expect(first).toContain('following')
    expect(await check()).toBe('No queued feed events.')
  })
})

it('delivers a record that exactly fills the byte budget before later records', async () => {
  const text = 'x'.repeat(limit - Buffer.byteLength('<feed name="alpha"></feed>'))
  await drive({ alpha: [text, 'following'] }, 'claude', async ({ check }) => {
    expect(await check()).toBe(`<feed name="alpha">${text}</feed>`)
    expect(await check()).toContain('following')
  })
})

it('pages legacy spool records and leaves unrelated feeds for a later scoped check', async () => {
  await drive({}, 'codex', async ({ check, spool, readStatus, statusResource }) => {
    const status = async () => {
      const text = await readStatus()
      expect(await statusResource()).toBe(text)
      return text
    }
    await spool([
      { feed: 'alpha', text: 'a'.repeat(150000) },
      { feed: 'alpha', text: 'b'.repeat(150000) },
      { feed: 'beta', text: 'beta-spooled' },
    ])
    const first = await check('alpha')
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(limit)
    expect(first).toContain('a'.repeat(100))
    expect(first).not.toContain('beta-spooled')
    expect(await status()).toContain('Legacy spool: 2 pending')
    expect(await check('alpha')).toContain('b'.repeat(100))
    expect(await status()).toContain('Legacy spool: 1 pending')
    expect(await check('beta')).toContain('beta-spooled')
    expect(await status()).not.toContain('Legacy spool:')
  })
})

it('claims each legacy spool record only once across concurrent checks', async () => {
  await drive({}, 'codex', async ({ check, spool }) => {
    await spool([
      { feed: 'alpha', text: 'a'.repeat(150000) },
      { feed: 'alpha', text: 'b'.repeat(150000) },
    ])
    const pages = await Promise.all(Array.from({ length: 8 }, () => check()))
    expect(pages.filter(page => page.includes('a'.repeat(100)))).toHaveLength(1)
    expect(pages.filter(page => page.includes('b'.repeat(100)))).toHaveLength(1)
    expect(pages.every(page => Buffer.byteLength(page) <= limit)).toBe(true)
    expect(await check()).toBe('No queued feed events.')
  })
})

it('returns undisplayed subscribed events to their original instance', async () => {
  await drive({ inbox: ['x'.repeat(150000), 'y'.repeat(150000)] }, 'codex', async ({ check, subscribe, waitFor }) => {
    const a = await subscribe('inbox', 'a')
    const b = await subscribe('inbox', 'b')
    await waitFor(a, 2)
    await waitFor(b, 2)
    expect(await check()).toContain('x'.repeat(100))
    const aPage = await check(a)
    expect(aPage).toContain('y'.repeat(100))
    expect(aPage).not.toContain('x'.repeat(100))
    expect(await check(b)).toContain('x'.repeat(100))
    expect(await check(b)).toContain('y'.repeat(100))
  }, true)
})
