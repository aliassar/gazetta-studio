import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Load `.env` + `.env.local` from the project root and the site dir into
 * `env`. Site values override project values, and `.env.local` overrides
 * `.env` in each folder. Variables already set in `env` (the shell) are
 * never overwritten.
 *
 * The first value read wins, so files are read most specific first.
 */
export function loadEnvFiles(siteDir: string, projectRoot: string, env: NodeJS.ProcessEnv = process.env): void {
  const envDirs = projectRoot !== siteDir ? [siteDir, projectRoot] : [siteDir]
  for (const dir of envDirs) {
    for (const name of ['.env.local', '.env']) {
      const envPath = join(dir, name)
      if (!existsSync(envPath)) continue
      for (const line of readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$/)
        if (m && !(m[1] in env)) env[m[1]] = parseValue(m[2])
      }
    }
  }
}

/**
 * A quoted value is kept as written between its quotes, `#` included. An
 * unquoted value ends at a `#` that follows whitespace (`8080 # local`), and
 * keeps a `#` with no space before it (`a#b`), as a shell and Docker Compose
 * read it; dotenv would cut `a#b` to `a`.
 */
function parseValue(raw: string): string {
  const quoted = raw.match(/^\s*(["'])(.*?)\1\s*(?:#.*)?$/)
  if (quoted) return quoted[2]
  return raw.replace(/\s#.*$/, '').trim()
}
