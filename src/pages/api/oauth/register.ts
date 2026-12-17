import { $registerClient } from '@/server/oauth/oauth';
import { isAllowedRedirectUri } from '@/server/oauth/utils';
import parseJSONReq from '@/utils/functions/parseJSONReq';
import type { NextApiRequest, NextApiResponse } from 'next';

const MAX_REDIRECT_URIS = 10

/** api/oauth/register - OAuth 2.0 Dynamic Client Registration (RFC 7591)
 * Post: registers a public client (PKCE, no client secret), MCP clients do this when the server is added */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== 'POST')
        return res.status(405).json({ error: 'method_not_allowed' })

    try {
        const body = parseJSONReq(req.body) ?? {}
        const redirectUris = body.redirect_uris

        if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS)
            return invalidMetadata(res, 'redirect_uris', 'redirect_uris must be a non-empty array')
        if (!redirectUris.every(isAllowedRedirectUri))
            return invalidMetadata(res, 'redirect_uris', 'redirect_uris must be https, http on localhost, or a private-use scheme')

        const authMethod = body.token_endpoint_auth_method ?? 'none'
        if (authMethod !== 'none')
            return invalidMetadata(res, 'token_endpoint_auth_method', 'only public clients (token_endpoint_auth_method "none") are supported')

        const grantTypes: unknown[] = body.grant_types ?? ['authorization_code', 'refresh_token']
        if (!Array.isArray(grantTypes) || grantTypes.some(g => g !== 'authorization_code' && g !== 'refresh_token'))
            return invalidMetadata(res, 'grant_types', 'only authorization_code and refresh_token grants are supported')

        const responseTypes: unknown[] = body.response_types ?? ['code']
        if (!Array.isArray(responseTypes) || responseTypes.some(r => r !== 'code'))
            return invalidMetadata(res, 'response_types', 'only the "code" response type is supported')

        const name = typeof body.client_name === 'string' && body.client_name.trim()
            ? body.client_name.trim().slice(0, 100)
            : 'MCP client'

        const client = await $registerClient(name, redirectUris)

        res.setHeader('Cache-Control', 'no-store')
        return res.status(201).json({
            client_id: client.id,
            client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
            client_name: client.name,
            redirect_uris: client.redirectUris,
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
        })
    } catch (error) {
        if (error instanceof SyntaxError)
            return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'invalid JSON body' })
        console.error('[Error] api/oauth/register: ', error)
        return res.status(500).json({ error: 'server_error' })
    }
}

const invalidMetadata = (res: NextApiResponse, field: string, description: string) =>
    res.status(400).json({
        error: field === 'redirect_uris' ? 'invalid_redirect_uri' : 'invalid_client_metadata',
        error_description: description,
    })
