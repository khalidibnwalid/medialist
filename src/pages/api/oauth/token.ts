import { $exchangeAuthorizationCode, $refreshTokens, OAuthError } from '@/server/oauth/oauth';
import parseJSONReq from '@/utils/functions/parseJSONReq';
import type { NextApiRequest, NextApiResponse } from 'next';

/** api/oauth/token - OAuth 2.1 token endpoint (public clients + PKCE)
 * Post (application/x-www-form-urlencoded or JSON):
 *  - grant_type=authorization_code: code, redirect_uri, client_id, code_verifier
 *  - grant_type=refresh_token: refresh_token, client_id (the refresh token is rotated)
 * The access token is a regular MediaList session token, it shows up (and can be revoked) in the user's sessions */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Pragma', 'no-cache')

    if (req.method !== 'POST')
        return res.status(405).json({ error: 'invalid_request', error_description: 'POST only' })

    try {
        const body = parseJSONReq(req.body) ?? {}
        const userAgent = req.headers['user-agent']

        if (body.grant_type === 'authorization_code') {
            const tokens = await $exchangeAuthorizationCode({
                code: body.code,
                clientId: body.client_id,
                redirectUri: body.redirect_uri,
                codeVerifier: body.code_verifier,
            }, userAgent)
            return res.status(200).json(tokens)
        }

        if (body.grant_type === 'refresh_token') {
            const tokens = await $refreshTokens({
                refreshToken: body.refresh_token,
                clientId: body.client_id,
            }, userAgent)
            return res.status(200).json(tokens)
        }

        return res.status(400).json({ error: 'unsupported_grant_type', error_description: 'grant_type must be authorization_code or refresh_token' })
    } catch (error) {
        if (error instanceof OAuthError)
            return res.status(error.status).json(error.toJSON())
        if (error instanceof SyntaxError)
            return res.status(400).json({ error: 'invalid_request', error_description: 'invalid body' })
        console.error('[Error] api/oauth/token: ', error)
        return res.status(500).json({ error: 'server_error' })
    }
}
