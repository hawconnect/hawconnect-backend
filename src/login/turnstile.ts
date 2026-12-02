/**
 * Cloudflare Turnstile on the login site's public forms. The browser gets a
 * token from the widget, the form posts it as `cf-turnstile-response`, and the
 * server checks it with siteverify before the form's own handler runs.
 */

export const SITEVERIFY_URL =
    'https://challenges.cloudflare.com/turnstile/v0/siteverify'
export const TURNSTILE_SCRIPT =
    'https://challenges.cloudflare.com/turnstile/v0/api.js'
export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com'
export const TOKEN_FIELD = 'cf-turnstile-response'

/** Longest token siteverify accepts. */
const MAX_TOKEN = 2048
const VERIFY_TIMEOUT_MS = 10_000

/**
 * The protected form posts and the action each widget reports. Sign-out,
 * confirm and reset-password are left out: they need a session or a mailed
 * one-time link, so a bot gains nothing from them.
 */
export const TURNSTILE_ACTIONS: Readonly<Record<string, string>> = {
    '/sign-in': 'sign_in',
    '/create-account': 'create_account',
    '/check-email': 'resend_email',
    '/verify-code': 'verify_code',
    '/forgot-password': 'forgot_password'
}

export interface TurnstileConfig {
    siteKey: string
    secret: string
    /** Hostnames the widget may be solved on (siteverify's `hostname`). */
    hostnames: ReadonlySet<string>
}

/**
 * Reads Turnstile settings. Both keys unset turns Turnstile off (local
 * development); only one of them set is a configuration error. The allowed
 * hostnames default to the login origin's host.
 */
export function turnstileConfig(
    env: Record<string, string | undefined>,
    loginOrigin: string
): TurnstileConfig | undefined {
    const siteKey = env.HAWCONNECT_TURNSTILE_SITE_KEY?.trim() ?? ''
    const secret = env.HAWCONNECT_TURNSTILE_SECRET?.trim() ?? ''
    if (!siteKey && !secret) return undefined
    if (!siteKey || !secret)
        throw new Error(
            'Set both HAWCONNECT_TURNSTILE_SITE_KEY and HAWCONNECT_TURNSTILE_SECRET, or neither.'
        )
    const listed = (env.HAWCONNECT_TURNSTILE_HOSTNAMES ?? '')
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean)
    const hostnames = new Set(
        listed.length ? listed : [new URL(loginOrigin).hostname]
    )
    return { siteKey, secret, hostnames }
}

/**
 * Canonical siteverify: true only when Cloudflare says the token is valid,
 * was issued for `action`, and was solved on an allowed hostname. Any network
 * error, timeout or unexpected answer counts as a failure.
 */
export async function verifyTurnstile(
    config: TurnstileConfig,
    token: unknown,
    action: string,
    remoteip?: string,
    fetcher: typeof fetch = fetch
): Promise<boolean> {
    if (typeof token !== 'string' || !token || token.length > MAX_TOKEN)
        return false
    if (config.hostnames.size === 0) return false
    const body = new URLSearchParams({ secret: config.secret, response: token })
    if (remoteip) body.set('remoteip', remoteip)
    try {
        const response = await fetcher(SITEVERIFY_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
        })
        if (!response.ok) return false
        const result = (await response.json()) as {
            success?: unknown
            action?: unknown
            hostname?: unknown
        }
        return (
            result.success === true &&
            result.action === action &&
            typeof result.hostname === 'string' &&
            config.hostnames.has(result.hostname.toLowerCase())
        )
    } catch {
        return false
    }
}
