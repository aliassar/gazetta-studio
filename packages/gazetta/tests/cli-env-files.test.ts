import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadEnvFiles } from '../src/cli/env-files.js'

describe('loadEnvFiles', () => {
  let root: string
  let siteDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gazetta-env-'))
    siteDir = join(root, 'sites', 'main')
    mkdirSync(siteDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('.env.local wins over .env in the same folder', () => {
    writeFileSync(join(siteDir, '.env'), 'TOKEN=from-env\n')
    writeFileSync(join(siteDir, '.env.local'), 'TOKEN=from-env-local\n')
    const env: NodeJS.ProcessEnv = {}
    loadEnvFiles(siteDir, siteDir, env)
    expect(env.TOKEN).toBe('from-env-local')
  })

  it("the site's .env wins over the project root's .env", () => {
    writeFileSync(join(root, '.env'), 'TOKEN=from-root\n')
    writeFileSync(join(siteDir, '.env'), 'TOKEN=from-site\n')
    const env: NodeJS.ProcessEnv = {}
    loadEnvFiles(siteDir, root, env)
    expect(env.TOKEN).toBe('from-site')
  })

  it("the project root's .env.local loses to the site's .env", () => {
    writeFileSync(join(root, '.env.local'), 'TOKEN=from-root-local\n')
    writeFileSync(join(siteDir, '.env'), 'TOKEN=from-site\n')
    const env: NodeJS.ProcessEnv = {}
    loadEnvFiles(siteDir, root, env)
    expect(env.TOKEN).toBe('from-site')
  })

  it('a variable already set in the environment is never overwritten', () => {
    writeFileSync(join(root, '.env'), 'TOKEN=from-root\n')
    writeFileSync(join(siteDir, '.env.local'), 'TOKEN=from-site-local\n')
    const env: NodeJS.ProcessEnv = { TOKEN: 'from-shell' }
    loadEnvFiles(siteDir, root, env)
    expect(env.TOKEN).toBe('from-shell')
  })

  it('values from different files combine', () => {
    writeFileSync(join(root, '.env'), 'A=root\n')
    writeFileSync(join(siteDir, '.env'), 'B="site"\n')
    const env: NodeJS.ProcessEnv = {}
    loadEnvFiles(siteDir, root, env)
    expect(env).toEqual({ A: 'root', B: 'site' })
  })
})
