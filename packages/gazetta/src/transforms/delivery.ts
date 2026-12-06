import type { TargetConfig } from '../types.js'
import type { TransformAdapter } from './adapter.js'
import { defaultSharpAdapter } from './sharp.js'

/** How a target delivers asset bytes: its transform adapter and site URL. */
export interface AssetDelivery {
  readonly transformAdapter: TransformAdapter
  /** Passed to the adapter; only adapters that need an absolute origin (Cloudflare) use it. */
  readonly siteUrl?: string
}

/** The target's `transforms` adapter (sharp when unset) and `siteUrl`. */
export function assetDeliveryFor(target: Pick<TargetConfig, 'transforms' | 'siteUrl'> | undefined): AssetDelivery {
  return { transformAdapter: target?.transforms ?? defaultSharpAdapter, siteUrl: target?.siteUrl }
}
