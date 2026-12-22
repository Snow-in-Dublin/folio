const REDACTED = '[REDACTED]'

const HEADER_VALUE_PATTERNS: readonly RegExp[] = [
  // HTTP/JSON header forms for Authorization and x-folio-session
  /("?(?:authorization|x-folio-session)"?\s*:\s*")([^"]*)(")/gi,
  /(\b(?:authorization|x-folio-session)\s*[:=]\s*)(?!"?\[REDACTED\])([^\r\n,;}]+)/gi,
]

const BEARER_PATTERN = /\b(bearer\s+)[A-Za-z0-9._~+/=-]+/gi

const KEY_ASSIGNMENT_PATTERNS: readonly RegExp[] = [
  /(\b(?:GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|AUTH_TOKEN|SESSION_TOKEN)\s*[:=]\s*["']?)([^"'\s&,;}]+)(["']?)/gi,
  /([?&](?:key|api_key|apiKey|token|access_token|secret)=)([^&\s"']+)/gi,
  /("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret)"\s*:\s*")([^"]*)(")/gi,
]

const RAW_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bya29\.[0-9A-Za-z._-]{16,}\b/g,
  /\bsk-[0-9A-Za-z_-]{16,}\b/g,
]

/**
 * Redacts Bearer tokens, API keys, Authorization headers, and
 * `x-folio-session` headers from diagnostic text before writing to stderr.
 */
export function redactSecrets(input: string): string {
  let out = input
  out = out.replace(BEARER_PATTERN, `$1${REDACTED}`)
  for (const pattern of HEADER_VALUE_PATTERNS) {
    out = out.replace(pattern, (...args: string[]) => {
      // Three-capture JSON form vs two-capture plain header form.
      if (args.length >= 6 && args[3] !== undefined && (args[3] === '"' || args[3] === "'")) {
        return `${args[1]}${REDACTED}${args[3]}`
      }
      return `${args[1]}${REDACTED}`
    })
  }
  for (const pattern of KEY_ASSIGNMENT_PATTERNS) {
    out = out.replace(pattern, (...args: string[]) => {
      const prefix = args[1] ?? ''
      const suffix = args.length >= 6 && (args[3] === '"' || args[3] === "'") ? args[3] : ''
      return `${prefix}${REDACTED}${suffix}`
    })
  }
  for (const pattern of RAW_TOKEN_PATTERNS) {
    out = out.replace(pattern, REDACTED)
  }
  return out
}

/** Formats an unknown value safely for stderr logging with secrets redacted. */
export function formatDiagnostic(value: unknown): string {
  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code
    const prefix = code !== undefined ? `[${String(code)}] ` : ''
    return redactSecrets(`${prefix}${value.message}`)
  }
  if (typeof value === 'string') return redactSecrets(value)
  try {
    return redactSecrets(JSON.stringify(value))
  } catch {
    return redactSecrets(String(value))
  }
}
