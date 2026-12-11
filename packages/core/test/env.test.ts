import { describe, expect, it } from 'bun:test'

import { resolveEnv, EnvResolutionError, benignEnv } from '../src/env.js'

describe('resolveEnv', () => {
  const context = {
    sessionId: 'ses-123',
    hostEnv: { TOKEN: 't0k3n', EXTRA: 'e' },
  }

  it('passes literals through', () => {
    expect(resolveEnv('a', { MODE: 'batch' }, context)).toEqual({ MODE: 'batch' })
  })

  it('resolves required env references', () => {
    expect(resolveEnv('a', { TOKEN: 'env:TOKEN' }, context)).toEqual({ TOKEN: 't0k3n' })
  })

  it('omits optional env references when absent', () => {
    expect(resolveEnv('a', { M: 'env?:MISSING', E: 'env?:EXTRA' }, context)).toEqual({ E: 'e' })
  })

  it('binds session:id', () => {
    expect(resolveEnv('a', { SESSION_ID: 'session:id' }, context)).toEqual({
      SESSION_ID: 'ses-123',
    })
  })

  it('resolves scope references', () => {
    const scoped = { ...context, scope: { url: 'https://x/pull/7' } }
    expect(resolveEnv('a', { URL: 'scope:url' }, scoped)).toEqual({
      URL: 'https://x/pull/7',
    })
  })

  it('throws when a scope reference has no bound value', () => {
    expect(() => resolveEnv('a', { U: 'scope:url' }, context)).toThrow(/scope:url/)
  })

  it('throws naming the feed on a missing required reference', () => {
    try {
      resolveEnv('myfeed', { T: 'env:NOPE' }, context)
      throw new Error('should have thrown')
    } catch (error) {
      expect((error as Error).message).toContain('myfeed')
      expect((error as Error).message).toContain('NOPE')
    }
  })

  it('throws when session:id is referenced with no session ID', () => {
    expect(() =>
      resolveEnv('a', { S: 'session:id' }, { hostEnv: {} }),
    ).toThrow(/session:id/)
  })
})

describe('benignEnv', () => {
  it('keeps only the benign allowlist', () => {
    const env = benignEnv({
      PATH: '/bin',
      HOME: '/home/u',
      AWS_SECRET: 'leak',
      SUPER_SECRET: 'leak',
    })
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/u' })
  })
})
