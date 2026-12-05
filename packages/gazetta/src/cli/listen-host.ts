/**
 * Which address the CLI's servers listen on (#1074).
 *
 * `gazetta dev` and `gazetta admin` mount the admin API. With the default
 * `admin.auth` (`trust: 'none'`) every request gets the admin role, so they
 * listen on loopback. `gazetta admin` with real auth configured runs behind
 * a proxy or load balancer that reaches it over the network, so it listens
 * on every interface. `gazetta dev` is a development server and stays on
 * loopback either way. `gazetta serve` serves only the site and is what
 * containers run, so it listens on every interface. `--host` overrides all.
 */

export type ServerCommand = 'dev' | 'admin' | 'serve'

export const SERVER_COMMANDS: ReadonlySet<string> = new Set<ServerCommand>(['dev', 'admin', 'serve'])

/**
 * The hostname to pass to the Node server; `undefined` means every interface.
 * `authTrust` is the site's `admin.auth.trust`, `'none'` when unset.
 */
export function resolveListenHost(command: ServerCommand, hostFlag?: string, authTrust = 'none'): string | undefined {
  if (hostFlag) return hostFlag
  if (command === 'serve') return undefined
  if (command === 'admin' && authTrust !== 'none') return undefined
  return '127.0.0.1'
}

export const DEFAULT_PORT = 3000

/**
 * The port to listen on (#1326): `-p`/`--port` first, then `PORT` for
 * `serve` and `admin`, then 3000. Container platforms set `PORT` and only
 * route traffic to it (Cloud Run 8080, Render 10000). `gazetta dev` ignores
 * `PORT`: it's a development server, and a `PORT` left in a shell would move it.
 * Throws when `PORT` is set but isn't a whole number from 1 to 65535.
 */
export function resolveListenPort(
  command: ServerCommand,
  portFlag: number | undefined,
  env: Record<string, string | undefined> = process.env,
): number {
  if (portFlag !== undefined) return portFlag
  if (command === 'dev') return DEFAULT_PORT
  const raw = env.PORT
  if (raw === undefined || raw === '') return DEFAULT_PORT
  const port = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be a whole number from 1 to 65535, got "${raw}". Set PORT or pass \`-p <port>\`.`)
  }
  return port
}

/** Read `admin.auth.trust` from a site manifest's untyped auth block. */
export function authTrustOf(authBlock: unknown): string {
  const trust = (authBlock as { trust?: unknown } | undefined)?.trust
  return typeof trust === 'string' ? trust : 'none'
}

/**
 * Print a plain message and exit 1 when a CLI server fails to start (#1184).
 * Without an 'error' listener, Node rethrows the listen error as an
 * unhandled 'error' event and the user sees a raw stack trace with no hint
 * about `-p`. Attach right after `serve()` returns; the listen error fires
 * on a later turn, so the listener is in place in time.
 */
export function exitOnListenError(
  server: { on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown },
  port: number,
): void {
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n  Port ${port} is already in use. Stop the other server or pass \`-p <port>\`.\n`)
    } else {
      console.error(`\n  ${err.message}\n`)
    }
    process.exit(1)
  })
}
