/**
 * `gazetta publish` records a history revision on the target (#1079):
 * after a CLI publish, `gazetta history` lists a `publish` revision and
 * `gazetta undo` restores the pre-publish state. Before the fix the CLI
 * path recorded nothing, so CLI publishes were invisible to history and
 * could not be undone.
 *
 * Publishes to the starter's `staging` target (./dist/staging), a real
 * filesystem target separate from the source content root, so the test
 * also covers the CLI writing source manifests to the target: the
 * revision describes files the target actually has, and undo restores
 * the target's pre-publish manifest. (The earlier local-target version
 * could not catch a missing manifest copy because source == target
 * there.)
 *
 * Spawns the CLI against a temp copy of the starter site (filesystem
 * targets only - no credentials or containers needed).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { cp, rm, readFile, writeFile } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './_helpers/temp.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const starterDir = resolve(repoRoot, 'examples/starter')
const cliPath = resolve(repoRoot, 'packages/gazetta/src/cli/index.ts')
const tsxBin = resolve(repoRoot, 'node_modules/.bin/tsx')

function runCli(cwd: string, args: string[]): Promise<{ output: string; code: number }> {
  return new Promise(done => {
    const child = spawn(tsxBin, [cliPath, ...args], {
      cwd,
      env: { ...process.env, CI: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout?.on('data', d => (output += d.toString()))
    child.stderr?.on('data', d => (output += d.toString()))
    child.on('close', code => done({ output, code: code ?? 0 }))
  })
}

describe('gazetta publish - history recording (#1079)', { timeout: 180000 }, () => {
  let projectDir: string

  beforeEach(async () => {
    projectDir = tempDir(`cli-publish-history-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await cp(starterDir, projectDir, {
      recursive: true,
      filter: src => !src.includes('/node_modules') && !src.includes('/dist'),
    })
  })

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true })
  })

  it('reuses existing staging history blobs without reading or listing them by default (#1657)', async () => {
    const { execFile } = await import('node:child_process')
    const { mkdir } = await import('node:fs/promises')
    const { promisify } = await import('node:util')
    const { createHistoryProvider } = await import('../src/history-provider.js')
    const { createFilesystemProvider } = await import('../src/providers/filesystem.js')
    const run = promisify(execFile)
    const cli = (command: string, ...args: string[]) =>
      run(process.execPath, ['--import', 'tsx', cliPath, command, 'staging', 'sites/history', ...args], {
        cwd: projectDir,
        env: { ...process.env, CI: 'true' },
        windowsHide: true,
      })

    // One page using the starter templates, with independent source and staging roots.
    const site = resolve(projectDir, 'sites/history')
    const path = 'pages/home/page.json'
    const source = resolve(site, 'targets/local', path)
    const staging = resolve(site, 'dist/staging')
    const target = resolve(staging, path)
    await mkdir(dirname(source), { recursive: true })
    await mkdir(staging, { recursive: true })
    const logPath = resolve(projectDir, 'history-object-io.log')
    await writeFile(
      resolve(site, 'site.config.ts'),
      String.raw`import { appendFileSync } from 'node:fs'
import { defineSite, filesystemStorage } from 'gazetta'

const staging = filesystemStorage({ path: './dist/staging' })
function trace(path: string) {
  const key = path.replaceAll('\\', '/')
  if (/^\.gazetta\/history\/objects(?:\/|$)/.test(key)) appendFileSync(${JSON.stringify(logPath)}, key + '\n')
}
export default defineSite({
  name: 'History',
  targets: {
    local: { storage: filesystemStorage({ path: './targets/local' }), publicStorage: false },
    staging: {
      storage: {
        ...staging,
        readBytes(path) { trace(path); return staging.readBytes(path) },
        readFile(path) { trace(path); return staging.readFile(path) },
        readStream(path, range) { trace(path); return staging.readStream(path, range) },
        readDir(path) { trace(path); return staging.readDir(path) },
      },
      publicStorage: false,
      environment: 'staging',
    },
  },
})
`,
    )

    const history = createHistoryProvider({ storage: createFilesystemProvider(staging) })
    await writeFile(resolve(staging, 'asset.bin'), 'retained')
    const initial = await history.recordRevision({ operation: 'save', items: new Map([['asset.bin', 'retained']]) })
    const retained = (await history.readRevision(initial.id)).snapshot['asset.bin']
    const page = (title: string) => JSON.stringify({ template: 'page-default', content: { title }, components: [] })
    const before = page('Before')
    const after = page('After')
    await writeFile(logPath, '')
    await writeFile(source, before)
    await cli('publish', '--force')
    expect(await readFile(target, 'utf8')).toBe(before)
    await writeFile(source, after)
    await cli('publish', '--force')
    expect(await readFile(target, 'utf8')).toBe(after)
    expect(await readFile(logPath, 'utf8')).toBe('')

    const [latest, previous] = await history.listRevisions(2)
    expect(latest?.operation).toBe('publish')
    expect(previous?.operation).toBe('publish')
    const { snapshot } = await history.readRevision(latest!.id)
    expect(snapshot['asset.bin']).toBe(retained)
    expect(new TextDecoder().decode(await history.readBlob(snapshot[path]!))).toBe(after)
    const { stdout } = await cli('history')
    expect(stdout).toContain(latest!.id)
    expect(stdout).toContain('publish')

    await cli('undo', '--yes')
    expect(await readFile(target, 'utf8')).toBe(before)
    expect(await readFile(resolve(staging, 'asset.bin'), 'utf8')).toBe('retained')
    const [undo] = await history.listRevisions(1)
    expect(undo?.operation).toBe('rollback')
    const restored = await history.readRevision(undo!.id)
    expect(restored.restoredFrom).toBe(previous!.id)
    const priorSnapshot = (await history.readRevision(previous!.id)).snapshot
    expect(restored.snapshot).toEqual(priorSnapshot)
    // Undo must read this exact blob, confirming the trace was active.
    const beforeHash = priorSnapshot[path]!
    const trace = (await readFile(logPath, 'utf8')).trimEnd().split('\n')
    expect(trace).toContain('.gazetta/history/objects/' + beforeHash.slice(0, 2) + '/' + beforeHash.slice(2))
  })

  it('writes manifests to the target, lists a publish revision, and undo restores the pre-publish manifest', async () => {
    const sourcePage = resolve(projectDir, 'sites/main/targets/local/pages/home/page.json')
    const targetPage = resolve(projectDir, 'sites/main/dist/staging/pages/home/page.json')
    const before = await readFile(sourcePage, 'utf8')

    // Baseline publish: the original source lands on staging.
    let res = await runCli(projectDir, ['publish', 'staging', 'sites/main', '--force'])
    expect(res.code).toBe(0)
    // The CLI now copies the source manifests to the target (same
    // publishItems step as the admin route), so the target holds the
    // manifest its history revision describes.
    expect(await readFile(targetPage, 'utf8')).toBe(before)

    // Change the source page so the second publish has something to record.
    // `unlisted` is a field the site loader drops: the copy and the revision
    // still carry it, because both come from the snapshot's raw text (#1632).
    const edited = before
      .replace(/"title"\s*:\s*"[^"]*"/, '"title": "Edited by #1079 test"')
      .replace(/^\{/, '{"unlisted": {"keep": true}, ')
    expect(edited).not.toBe(before)
    await (await import('node:fs/promises')).writeFile(sourcePage, edited)
    res = await runCli(projectDir, ['publish', 'staging', 'sites/main', '--force'])
    expect(res.code).toBe(0)
    expect(await readFile(targetPage, 'utf8')).toBe(edited)
    const { createHistoryProvider } = await import('../src/history-provider.js')
    const { createFilesystemProvider } = await import('../src/providers/filesystem.js')
    const history = createHistoryProvider({
      storage: createFilesystemProvider(resolve(projectDir, 'sites/main/dist/staging')),
    })
    const [latest] = (await history.listRevisions()).filter(r => r.operation === 'publish')
    const blob = (await history.readRevision(latest!.id)).snapshot['pages/home/page.json']
    expect(new TextDecoder().decode(await history.readBlob(blob!))).toBe(edited)

    // History lists publish revisions - before the fix there were none.
    res = await runCli(projectDir, ['history', 'staging', 'sites/main'])
    expect(res.code).toBe(0)
    expect(res.output).toContain('publish')

    // Undo restores the staging target's pre-publish manifest.
    res = await runCli(projectDir, ['undo', 'staging', 'sites/main', '--yes'])
    expect(res.code).toBe(0)
    expect(await readFile(targetPage, 'utf8')).toBe(before)
  })
})
