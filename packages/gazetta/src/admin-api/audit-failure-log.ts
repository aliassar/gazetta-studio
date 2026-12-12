/**
 * Structured log line for an audit event a provider failed to record.
 *
 * Audit fails open (design-audit.md), so the write still succeeds; this
 * line is how an operator finds out. Per design-logging.md it names the
 * provider and the failure and never carries the event itself (no actor,
 * scope or metadata).
 */
import type { AuditFailureLog, AuditFailureLogger } from '../audit/index.js'

export interface AuditFailureLogEntry {
  /** ISO 8601 with Z suffix. */
  timestamp: string
  level: 'error'
  module: 'admin-api.audit'
  message: string
  provider: string
  category: AuditFailureLog['category']
  reason: string
  requestId?: string
}

export function createAuditFailureLogger(
  sink: (entry: AuditFailureLogEntry) => void = defaultSink,
): AuditFailureLogger {
  return (failure, context) => {
    sink({
      timestamp: new Date().toISOString(),
      level: 'error',
      module: 'admin-api.audit',
      message: 'Audit event not recorded',
      provider: failure.provider,
      category: failure.category,
      reason: failure.reason,
      ...(context?.requestId ? { requestId: context.requestId } : {}),
    })
  }
}

function defaultSink(entry: AuditFailureLogEntry): void {
  console.error(JSON.stringify(entry))
}
