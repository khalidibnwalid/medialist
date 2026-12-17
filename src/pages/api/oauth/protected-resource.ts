import { $getMcpResourceUrl, $getPublicOrigin, OAUTH_SCOPE } from '@/server/oauth/utils';
import type { NextApiRequest, NextApiResponse } from 'next';

/** OAuth 2.0 Protected Resource Metadata (RFC 9728) of the MCP server (api/mcp)
 * served at /.well-known/oauth-protected-resource[/api/mcp], MCP clients find the authorization server here */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== 'GET')
        return res.status(405).json({ error: 'method_not_allowed' })

    res.setHeader('Cache-Control', 'public, max-age=3600')
    res.status(200).json({
        resource: $getMcpResourceUrl(req),
        authorization_servers: [$getPublicOrigin(req)],
        scopes_supported: [OAUTH_SCOPE],
        bearer_methods_supported: ['header'],
        resource_name: 'MediaList',
    })
}
