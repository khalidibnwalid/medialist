import { $createAuthorizationCode, $getClient, $isRegisteredRedirectUri } from '@/server/oauth/oauth';
import { isValidCodeChallenge, OAUTH_SCOPE } from '@/server/oauth/utils';
import { $validateAuthCookies } from '@/server/utils/auth/cookies';
import parseJSONReq from '@/utils/functions/parseJSONReq';
import { ApiErrorCode } from '@/utils/types/serverResponse';
import type { NextApiRequest, NextApiResponse } from 'next';

/** api/oauth/authorize - backs the consent page (/oauth/authorize), needs the logged-in user's cookie
 * Get: validates an authorization request (the page's query), returns the client's name
 * Post: `{ ...request, approve: boolean }` returns `{ redirectTo }`, the client's redirect_uri with a code (or an error)
 *
 * Until client_id & redirect_uri are verified, errors are returned to the page and never redirected (RFC 6749 4.1.2.1) */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
    try {
        res.setHeader('Cache-Control', 'no-store')

        const { user } = await $validateAuthCookies(req, res)
        if (!user) return res.status(401).json({ errorCode: ApiErrorCode.UNAUTHORIZED })

        if (req.method !== 'GET' && req.method !== 'POST')
            return res.status(405).json({ errorCode: ApiErrorCode.METHOD_NOT_ALLOWED })

        const params = req.method === 'GET' ? req.query : parseJSONReq(req.body) ?? {}
        const single = (key: string) => {
            const value = params[key]
            return typeof value === 'string' ? value : undefined
        }

        const client = await $getClient(single('client_id'))
        if (!client)
            return res.status(400).json({ errorCode: ApiErrorCode.BAD_REQUEST, message: 'Unknown client, try adding the server again' })

        // required by OAuth 2.1, it is compared again (exactly) when the code is exchanged
        const redirectUri = single('redirect_uri')
        if (!redirectUri || !$isRegisteredRedirectUri(client, redirectUri))
            return res.status(400).json({ errorCode: ApiErrorCode.BAD_REQUEST, message: 'The redirect address does not match the client' })

        // from here on, errors go back to the client
        const state = single('state')
        const redirectWith = (query: Record<string, string>) => {
            const url = new URL(redirectUri)
            Object.entries({ ...query, ...(state !== undefined ? { state } : {}) })
                .forEach(([key, value]) => url.searchParams.set(key, value))
            return url.toString()
        }

        let error: { error: string, error_description: string } | null = null
        const codeChallenge = single('code_challenge')
        if (single('response_type') !== 'code')
            error = { error: 'unsupported_response_type', error_description: 'response_type must be "code"' }
        else if (!isValidCodeChallenge(codeChallenge) || single('code_challenge_method') !== 'S256')
            error = { error: 'invalid_request', error_description: 'PKCE with code_challenge_method S256 is required' }

        const scope = single('scope')?.trim() || OAUTH_SCOPE
        const resource = single('resource') || null

        if (req.method === 'GET') {
            return res.status(200).json({
                client: { name: client.name },
                redirectUri,
                redirectHost: hostOf(redirectUri),
                scope,
                // the page redirects right away with this, nothing to consent to
                errorRedirect: error ? redirectWith(error) : null,
            })
        }

        if (error) return res.status(200).json({ redirectTo: redirectWith(error) })

        if (params.approve !== true)
            return res.status(200).json({
                redirectTo: redirectWith({ error: 'access_denied', error_description: 'The user denied access' })
            })

        const code = await $createAuthorizationCode(user.id, {
            clientId: client.id,
            redirectUri,
            codeChallenge: codeChallenge!,
            scope,
            resource,
        })
        console.log(`[OAuth] user ${user.id} authorized client "${client.name}"`)
        return res.status(200).json({ redirectTo: redirectWith({ code }) })
    } catch (error) {
        console.error('[Error] api/oauth/authorize: ', error)
        res.status(500).json({ errorCode: ApiErrorCode.INTERNAL_SERVER_ERROR })
    }
}

function hostOf(uri: string) {
    try {
        const url = new URL(uri)
        return url.host || url.protocol
    } catch {
        return uri
    }
}
