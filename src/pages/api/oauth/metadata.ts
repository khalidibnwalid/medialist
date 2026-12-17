import { $getPublicOrigin, OAUTH_SCOPE } from '@/server/oauth/utils';
import type { NextApiRequest, NextApiResponse } from 'next';

/** OAuth 2.0 Authorization Server Metadata (RFC 8414)
 * served at /.well-known/oauth-authorization-server (and openid-configuration, some clients only try that one) */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== 'GET')
        return res.status(405).json({ error: 'method_not_allowed' })

    const origin = $getPublicOrigin(req)
    res.setHeader('Cache-Control', 'public, max-age=3600')
    res.status(200).json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/api/oauth/token`,
        registration_endpoint: `${origin}/api/oauth/register`,
        scopes_supported: [OAUTH_SCOPE],
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
        service_documentation: 'https://github.com/khalidibnwalid/medialist',
    })
}
