import { $getPublicOrigin, $verifyPkce, isAllowedRedirectUri, isValidCodeChallenge, matchesRegisteredRedirectUri } from '@/server/oauth/utils';
import { afterEach, describe, expect, test, vi } from 'vitest';

afterEach(() => { vi.unstubAllEnvs() })

describe('PKCE S256', () => {
    // RFC 7636 appendix B
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'

    test('accepts the RFC example', () => {
        expect(isValidCodeChallenge(challenge)).toBe(true)
        expect($verifyPkce(verifier, challenge)).toBe(true)
    })

    test('rejects a wrong, short or missing verifier', () => {
        expect($verifyPkce(verifier.replace('d', 'e'), challenge)).toBe(false)
        expect($verifyPkce('short', challenge)).toBe(false)
        expect($verifyPkce(undefined, challenge)).toBe(false)
        expect(isValidCodeChallenge('plain')).toBe(false)
    })
})

describe('redirect uris', () => {
    test.each([
        ['https://claude.ai/api/mcp/auth_callback', true],
        ['http://localhost:6274/oauth/callback', true],
        ['http://127.0.0.1:33418/', true],
        ['cursor://anysphere.cursor-mcp/oauth/callback', true],
        ['http://evil.example/callback', false],
        ['https://claude.ai/cb#frag', false],
        ['javascript:alert(1)', false],
        ['data:text/html,hi', false],
        ['not a url', false],
        [42, false],
    ])('%s → %s', (uri, allowed) => {
        expect(isAllowedRedirectUri(uri)).toBe(allowed)
    })

    test('exact match, any port for loopback', () => {
        const registered = ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1:1000/cb']
        expect(matchesRegisteredRedirectUri('https://claude.ai/api/mcp/auth_callback', registered)).toBe(true)
        expect(matchesRegisteredRedirectUri('https://claude.ai/api/mcp/auth_callback/x', registered)).toBe(false)
        expect(matchesRegisteredRedirectUri('http://127.0.0.1:5555/cb', registered)).toBe(true)
        expect(matchesRegisteredRedirectUri('http://127.0.0.1:5555/other', registered)).toBe(false)
        expect(matchesRegisteredRedirectUri('http://localhost:1000/cb', registered)).toBe(false)
    })
})

describe('$getPublicOrigin', () => {
    test('PUBLIC_URL wins, /api and trailing slashes dropped', () => {
        vi.stubEnv('PUBLIC_URL', 'https://media.example.com/api/')
        expect($getPublicOrigin({ headers: { host: 'other:3000' } })).toBe('https://media.example.com')
    })

    test('from forwarded headers, then host', () => {
        vi.stubEnv('PUBLIC_URL', undefined)
        expect($getPublicOrigin({ headers: { host: 'internal:3000', 'x-forwarded-host': 'media.example.com', 'x-forwarded-proto': 'https' } }))
            .toBe('https://media.example.com')
        expect($getPublicOrigin({ headers: { host: '192.168.1.5:3000' } })).toBe('http://192.168.1.5:3000')
    })
})
