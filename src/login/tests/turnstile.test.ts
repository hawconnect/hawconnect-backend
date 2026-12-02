import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { createLoginHost, type LoginDeps, loginHostGate } from '../router'
import {
    SITEVERIFY_URL,
    TURNSTILE_ACTIONS,
    type TurnstileConfig,
    turnstileConfig,
    verifyTurnstile
} from '../turnstile'

const LOGIN = 'http://account.localhost:4000'
const LOGIN_HOST = 'account.localhost:4000'
const CONFIG: TurnstileConfig = {
    siteKey: 'site-key-for-tests',
    secret: 'secret-for-tests',
    hostnames: new Set(['account.localhost'])
}

/** A siteverify stand-in that answers with `answer` and records each call. */
function siteverify(
    answer: Record<string, unknown> | (() => never),
    status = 200
) {
    const calls: { url: string; body: URLSearchParams }[] = []
    const fetcher = (async (
        url: string | URL | Request,
        init?: RequestInit
    ) => {
        calls.push({
            url: String(url),
            body: new URLSearchParams(String(init?.body))
        })
        if (typeof answer === 'function') answer()
        return new Response(JSON.stringify(answer), { status })
    }) as typeof fetch
    return { fetcher, calls }
}

describe('turnstileConfig', () => {
    it('is off when neither key is set', () => {
        expect(turnstileConfig({}, LOGIN)).toBeUndefined()
    })

    it('refuses only one of the two keys', () => {
        expect(() =>
            turnstileConfig({ HAWCONNECT_TURNSTILE_SITE_KEY: 'x' }, LOGIN)
        ).toThrow()
        expect(() =>
            turnstileConfig({ HAWCONNECT_TURNSTILE_SECRET: 'x' }, LOGIN)
        ).toThrow()
    })

    it('allows the login host unless hostnames are listed', () => {
        const keys = {
            HAWCONNECT_TURNSTILE_SITE_KEY: 'site',
            HAWCONNECT_TURNSTILE_SECRET: 'secret'
        }
        expect([
            ...(turnstileConfig(keys, 'https://account.hawconnect.de')
                ?.hostnames ?? [])
        ]).toEqual(['account.hawconnect.de'])
        expect([
            ...(turnstileConfig(
                {
                    ...keys,
                    HAWCONNECT_TURNSTILE_HOSTNAMES:
                        ' Account.hawconnect.de, ,dev-account.hawconnect.de'
                },
                'https://account.hawconnect.de'
            )?.hostnames ?? [])
        ]).toEqual(['account.hawconnect.de', 'dev-account.hawconnect.de'])
    })
})

describe('verifyTurnstile', () => {
    const good = {
        success: true,
        action: 'sign_in',
        hostname: 'account.localhost'
    }

    it('passes a valid token for the expected action and host', async () => {
        const { fetcher, calls } = siteverify(good)
        expect(
            await verifyTurnstile(
                CONFIG,
                'token',
                'sign_in',
                '203.0.113.9',
                fetcher
            )
        ).toBe(true)
        expect(calls[0].url).toBe(SITEVERIFY_URL)
        expect(calls[0].body.get('secret')).toBe(CONFIG.secret)
        expect(calls[0].body.get('response')).toBe('token')
        expect(calls[0].body.get('remoteip')).toBe('203.0.113.9')
    })

    it('rejects a missing, empty or oversized token without calling Cloudflare', async () => {
        const { fetcher, calls } = siteverify(good)
        for (const token of [undefined, '', 42, 'x'.repeat(2049)])
            expect(
                await verifyTurnstile(
                    CONFIG,
                    token,
                    'sign_in',
                    undefined,
                    fetcher
                )
            ).toBe(false)
        expect(calls).toHaveLength(0)
    })

    it('rejects a failed check, another action or another host', async () => {
        for (const answer of [
            { ...good, success: false },
            { ...good, success: 'true' },
            { ...good, action: 'create_account' },
            { ...good, hostname: 'evil.example' },
            { success: true }
        ])
            expect(
                await verifyTurnstile(
                    CONFIG,
                    'token',
                    'sign_in',
                    undefined,
                    siteverify(answer).fetcher
                )
            ).toBe(false)
    })

    it('fails closed when Cloudflare errors or cannot be reached', async () => {
        expect(
            await verifyTurnstile(
                CONFIG,
                'token',
                'sign_in',
                undefined,
                siteverify(good, 500).fetcher
            )
        ).toBe(false)
        expect(
            await verifyTurnstile(
                CONFIG,
                'token',
                'sign_in',
                undefined,
                siteverify(() => {
                    throw new Error('network down')
                }).fetcher
            )
        ).toBe(false)
    })
})

describe('login site with Turnstile on (no database)', () => {
    let verified: Record<string, unknown> = {}
    const signIns: string[] = []
    const deps = {
        auth: {
            $context: Promise.resolve({
                secret: 'test-only-secret-with-at-least-thirty-two-characters'
            }),
            handler: async () => new Response(null, { status: 404 })
        },
        actions: {
            signIn: async (email: string) => {
                signIns.push(email)
                return { ok: false, code: 'InvalidCredentials' }
            }
        },
        limited: async () => false,
        clients: [],
        loginOrigin: LOGIN,
        turnstile: CONFIG,
        fetch: (async () =>
            new Response(JSON.stringify(verified))) as unknown as typeof fetch
    } as unknown as LoginDeps
    const app = express()
    app.use(loginHostGate(LOGIN, createLoginHost(deps)))
    let server: Server
    beforeAll(async () => {
        server = await new Promise<Server>((resolve) => {
            const started = app.listen(0, () => resolve(started))
        })
    })
    afterAll(() => {
        server.close()
    })

    const call = (method: string, path: string, body?: string) =>
        new Promise<{
            status: number
            headers: Record<string, string | string[] | undefined>
            text: string
        }>((resolve, reject) => {
            const port = (server.address() as AddressInfo).port
            const req = httpRequest(
                {
                    host: '127.0.0.1',
                    port,
                    path,
                    method,
                    headers: {
                        host: LOGIN_HOST,
                        origin: LOGIN,
                        ...(body
                            ? {
                                  'content-type':
                                      'application/x-www-form-urlencoded'
                              }
                            : {})
                    }
                },
                (res) => {
                    const chunks: Buffer[] = []
                    res.on('data', (chunk: Buffer) => chunks.push(chunk))
                    res.on('end', () =>
                        resolve({
                            status: res.statusCode ?? 0,
                            headers: res.headers,
                            text: Buffer.concat(chunks).toString('utf8')
                        })
                    )
                }
            )
            req.on('error', reject)
            req.end(body)
        })

    it('shows the widget and loads its script on the protected forms', async () => {
        const page = await call('GET', '/sign-in')
        expect(page.status).toBe(200)
        expect(page.text).toContain(
            'https://challenges.cloudflare.com/turnstile/v0/api.js'
        )
        expect(page.text).toContain(`data-sitekey="${CONFIG.siteKey}"`)
        expect(page.text).toContain(
            `data-action="${TURNSTILE_ACTIONS['/sign-in']}"`
        )
        const csp = String(page.headers['content-security-policy'])
        expect(csp).toContain(
            "script-src 'self' https://challenges.cloudflare.com"
        )
        expect(csp).toContain('frame-src https://challenges.cloudflare.com')
        for (const path of ['/create-account', '/forgot-password'])
            expect((await call('GET', path)).text).toContain(
                'class="cf-turnstile"'
            )
    })

    it('refuses a sign-in without a passing check before the handler runs', async () => {
        verified = { success: false }
        const before = signIns.length
        const refused = await call(
            'POST',
            '/sign-in',
            'email=a%40example.test&password=x&cf-turnstile-response=token'
        )
        expect(refused.status).toBe(403)
        expect(refused.text).toContain(copyOf('en'))
        const missing = await call(
            'POST',
            '/sign-in',
            'email=a%40example.test&password=x'
        )
        expect(missing.status).toBe(403)
        expect(signIns.length).toBe(before)
    })

    it('hands a passing sign-in to the unchanged handler', async () => {
        verified = {
            success: true,
            action: 'sign_in',
            hostname: 'account.localhost'
        }
        const passed = await call(
            'POST',
            '/sign-in',
            'email=a%40example.test&password=x&cf-turnstile-response=token'
        )
        expect(passed.status).toBe(401)
        expect(signIns).toContain('a@example.test')
    })

    it('refuses a token solved for another form', async () => {
        verified = {
            success: true,
            action: 'sign_in',
            hostname: 'account.localhost'
        }
        const crossed = await call(
            'POST',
            '/forgot-password',
            'email=a%40example.test&cf-turnstile-response=token'
        )
        expect(crossed.status).toBe(403)
    })
})

function copyOf(lang: 'en' | 'de') {
    return lang === 'en'
        ? 'The security check did not pass.'
        : 'Die Sicherheitsprüfung ist fehlgeschlagen.'
}
