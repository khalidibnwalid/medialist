import mcpHandler from '@/pages/api/mcp';
import authorizeHandler from '@/pages/api/oauth/authorize';
import metadataHandler from '@/pages/api/oauth/metadata';
import resourceHandler from '@/pages/api/oauth/protected-resource';
import registerHandler from '@/pages/api/oauth/register';
import tokenHandler from '@/pages/api/oauth/token';
import $mockUser from '@tests/test-utils/mocks/data/mockUser';
import $mockHttp from '@tests/test-utils/mocks/mockHttp';
import { describe, expect, test, vi } from 'vitest';

vi.mock('node:fs')
vi.mock('node:fs/promises')
vi.mock('@/server/db');

// RFC 7636 appendix B
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const HOST = { host: 'media.example.com', 'x-forwarded-proto': 'https' }

async function register(body: object = { client_name: 'Claude', redirect_uris: [REDIRECT] }) {
    return await $mockHttp(registerHandler).post(body)
}

async function authorize(cookies: Record<string, string>, clientId: string, overrides: Record<string, unknown> = {}) {
    const params = {
        response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
        code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'xyz', ...overrides,
    }
    return await $mockHttp(authorizeHandler).post({ ...params, approve: true }, { cookies })
}

const mcpPing = (token: string) =>
    $mockHttp(mcpHandler).post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { authorization: `Bearer ${token}` } })

describe('OAuth discovery', () => {
    test('authorization server metadata', async () => {
        const { body, statusCode } = await $mockHttp(metadataHandler).get(undefined, { headers: HOST })
        expect(statusCode).toBe(200)
        expect(body).toMatchObject({
            issuer: 'https://media.example.com',
            authorization_endpoint: 'https://media.example.com/oauth/authorize',
            token_endpoint: 'https://media.example.com/api/oauth/token',
            registration_endpoint: 'https://media.example.com/api/oauth/register',
            code_challenge_methods_supported: ['S256'],
        })
    })

    test('protected resource metadata points to the authorization server', async () => {
        const { body } = await $mockHttp(resourceHandler).get(undefined, { headers: HOST })
        expect(body).toMatchObject({
            resource: 'https://media.example.com/api/mcp',
            authorization_servers: ['https://media.example.com'],
        })
    })

    test('api/mcp without a token → 401 pointing to the resource metadata', async () => {
        const { statusCode, headers } = await $mockHttp(mcpHandler).post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: HOST })
        expect(statusCode).toBe(401)
        expect((headers as any)['www-authenticate'])
            .toContain('resource_metadata="https://media.example.com/.well-known/oauth-protected-resource/api/mcp"')
    })
})

describe('OAuth flow', () => {
    test('register → authorize → token → MCP → refresh', async () => {
        const user = await $mockUser()
        const { cookies } = await user.createCookie()

        const reg = await register()
        expect(reg.statusCode).toBe(201)
        expect(reg.body).toMatchObject({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' })
        const clientId = reg.body.client_id

        // consent page info
        const info = await $mockHttp(authorizeHandler).get(undefined, {
            cookies,
            query: { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: 'S256' },
        })
        expect(info.statusCode).toBe(200)
        expect(info.body).toMatchObject({ client: { name: 'Claude' }, redirectHost: 'claude.ai', errorRedirect: null })

        const approved = await authorize(cookies, clientId)
        const redirect = new URL(approved.body.redirectTo)
        expect(redirect.origin + redirect.pathname).toBe(REDIRECT)
        expect(redirect.searchParams.get('state')).toBe('xyz')
        const code = redirect.searchParams.get('code')!
        expect(code).toBeTruthy()

        const tokens = await $mockHttp(tokenHandler).post({
            grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER,
        })
        expect(tokens.statusCode).toBe(200)
        expect(tokens.body).toMatchObject({ token_type: 'Bearer', expires_in: expect.any(Number) })
        expect((await mcpPing(tokens.body.access_token)).statusCode).toBe(200)

        // a code is single use
        const replay = await $mockHttp(tokenHandler).post({
            grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER,
        })
        expect(replay.statusCode).toBe(400)
        expect(replay.body.error).toBe('invalid_grant')

        // refresh rotates both tokens, the old access token stops working
        const refreshed = await $mockHttp(tokenHandler).post({ grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId })
        expect(refreshed.statusCode).toBe(200)
        expect(refreshed.body.access_token).not.toBe(tokens.body.access_token)
        expect((await mcpPing(refreshed.body.access_token)).statusCode).toBe(200)
        expect((await mcpPing(tokens.body.access_token)).statusCode).toBe(401)

        const reused = await $mockHttp(tokenHandler).post({ grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token, client_id: clientId })
        expect(reused.body.error).toBe('invalid_grant')

        await user.delete()
    })

    test('wrong PKCE verifier, redirect uri or client → invalid_grant', async () => {
        const user = await $mockUser()
        const { cookies } = await user.createCookie()
        const { body: { client_id: clientId } } = await register()
        const { body: { client_id: otherClient } } = await register()

        for (const bad of [
            { code_verifier: VERIFIER.replace('d', 'e') },
            { redirect_uri: 'https://claude.ai/other' },
            { client_id: otherClient },
        ]) {
            const code = new URL((await authorize(cookies, clientId)).body.redirectTo).searchParams.get('code')
            const res = await $mockHttp(tokenHandler).post({
                grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER, ...bad,
            })
            expect(res.statusCode).toBe(400)
            expect(res.body.error).toBe('invalid_grant')
        }
        await user.delete()
    })

    test('deny → access_denied sent to the client', async () => {
        const user = await $mockUser()
        const { cookies } = await user.createCookie()
        const { body: { client_id } } = await register()
        const { body } = await $mockHttp(authorizeHandler).post({
            response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 's', approve: false,
        }, { cookies })
        const url = new URL(body.redirectTo)
        expect(url.searchParams.get('error')).toBe('access_denied')
        expect(url.searchParams.get('state')).toBe('s')
        await user.delete()
    })

    test('no PKCE → error sent to the client, unregistered redirect → never redirected', async () => {
        const user = await $mockUser()
        const { cookies } = await user.createCookie()
        const { body: { client_id } } = await register()

        const noPkce = await authorize(cookies, client_id, { code_challenge: undefined })
        expect(new URL(noPkce.body.redirectTo).searchParams.get('error')).toBe('invalid_request')

        const evil = await authorize(cookies, client_id, { redirect_uri: 'https://evil.example/cb' })
        expect(evil.statusCode).toBe(400)
        expect(evil.body.redirectTo).toBeUndefined()

        const unknown = await authorize(cookies, 'unknown-client')
        expect(unknown.statusCode).toBe(400)
        await user.delete()
    })

    test('authorize needs a logged in user', async () => {
        const { body: { client_id } } = await register()
        const res = await authorize({}, client_id)
        expect(res.statusCode).toBe(401)
    })

    test('registration rejects unsafe redirect uris and confidential clients', async () => {
        expect((await register({ redirect_uris: ['http://evil.example/cb'] })).statusCode).toBe(400)
        expect((await register({ redirect_uris: ['javascript:alert(1)'] })).statusCode).toBe(400)
        expect((await register({ redirect_uris: [] })).statusCode).toBe(400)
        expect((await register({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' })).statusCode).toBe(400)
    })
})
