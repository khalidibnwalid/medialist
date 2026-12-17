import { sha256 } from "@oslojs/crypto/sha2";
import { encodeBase64urlNoPadding, encodeHexLowerCase } from "@oslojs/encoding";
import type { IncomingMessage } from "http";

export const OAUTH_SCOPE = "medialist";

/** random url-safe secret (codes, refresh tokens, client ids) */
export function $randomToken(bytes = 32) {
    const buffer = new Uint8Array(bytes)
    crypto.getRandomValues(buffer)
    return encodeBase64urlNoPadding(buffer)
}

/** secrets are stored hashed, a leaked database can't be used to impersonate a client */
export const $hashSecret = (secret: string) =>
    encodeHexLowerCase(sha256(new TextEncoder().encode(secret)))

/** RFC 7636 S256: BASE64URL(SHA256(code_verifier)) === code_challenge */
export function $verifyPkce(codeVerifier: unknown, codeChallenge: string) {
    if (typeof codeVerifier !== 'string') return false
    // 43-128 chars of [A-Z a-z 0-9 - . _ ~]
    if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(codeVerifier)) return false
    const hashed = encodeBase64urlNoPadding(sha256(new TextEncoder().encode(codeVerifier)))
    return timingSafeEqual(hashed, codeChallenge)
}

export const isValidCodeChallenge = (challenge: unknown): challenge is string =>
    typeof challenge === 'string' && /^[A-Za-z0-9\-_]{43}$/.test(challenge)

function timingSafeEqual(a: string, b: string) {
    if (a.length !== b.length) return false
    let diff = 0
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
    return diff === 0
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']
const FORBIDDEN_SCHEMES = ['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:']

/** redirect uris a client may register: https, http on loopback only (native apps), or a private-use scheme (e.g. cursor://).
 * No fragments (RFC 6749 3.1.2) */
export function isAllowedRedirectUri(uri: unknown): uri is string {
    if (typeof uri !== 'string' || uri.length > 2000) return false
    let url: URL
    try { url = new URL(uri) } catch { return false }
    if (url.hash) return false
    if (FORBIDDEN_SCHEMES.includes(url.protocol)) return false
    if (url.protocol === 'https:') return true
    if (url.protocol === 'http:') return LOOPBACK_HOSTS.includes(url.hostname)
    // private-use URI scheme, reverse domain style names are recommended (RFC 8252 7.1)
    return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol)
}

/** exact match, except loopback redirects where the port may differ (RFC 8252 7.3) */
export function matchesRegisteredRedirectUri(uri: string, registered: string[]) {
    if (registered.includes(uri)) return true
    let url: URL
    try { url = new URL(uri) } catch { return false }
    if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(url.hostname)) return false
    return registered.some(r => {
        try {
            const reg = new URL(r)
            return reg.protocol === 'http:' && reg.hostname === url.hostname
                && reg.pathname === url.pathname && reg.search === url.search
        } catch { return false }
    })
}

/** Public origin of this server, e.g. https://media.example.com
 * `PUBLIC_URL` wins (a trailing /api is dropped), otherwise it is taken from the (forwarded) request host */
export function $getPublicOrigin(req: Pick<IncomingMessage, 'headers'>) {
    if (process.env.PUBLIC_URL) {
        let url = process.env.PUBLIC_URL.trim().replace(/\/+$/, '').replace(/\/api$/, '')
        if (!/^https?:\/\//i.test(url)) url = `http://${url}`
        return url
    }
    const header = (name: string) => {
        const value = req.headers[name]
        return (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim()
    }
    const host = header('x-forwarded-host') || header('host') || 'localhost:3000'
    const proto = header('x-forwarded-proto') === 'https' ? 'https' : 'http'
    return `${proto}://${host}`
}

export const $getMcpResourceUrl = (req: Pick<IncomingMessage, 'headers'>) => `${$getPublicOrigin(req)}/api/mcp`
