import { MCP_TOOLS } from '@/server/mcp/tools';
import { handleMcpMessage, JSON_RPC_ERRORS, JsonRpcResponse } from '@/server/mcp/protocol';
import { $getPublicOrigin, OAUTH_SCOPE } from '@/server/oauth/utils';
import { $validateSessionToken } from '@/server/utils/auth/session';
import type { NextApiRequest, NextApiResponse } from 'next';

const MAX_BATCH = 50

/** api/mcp - MCP server (Streamable HTTP transport, stateless, JSON responses)
 * Auth: `Authorization: Bearer <token>`, an OAuth access token (clients get one through /oauth/authorize when the server is added)
 * or any session token (POST api/sessions with `X-Auth-Mode: token`). Cookies are ignored on purpose: the endpoint is open to any origin.
 * Post: JSON-RPC message(s) → JSON response(s), 202 when there is nothing to answer (notifications)
 * Get / Delete: 405, there is no SSE stream and no session to end */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST')
        return res.status(405).json(rpcError(JSON_RPC_ERRORS.INVALID_REQUEST, 'Method not allowed, use POST'))
    }

    const origin = $getPublicOrigin(req)
    const token = bearerToken(req)
    const { user } = token ? await $validateSessionToken(token).catch(() => ({ user: null })) : { user: null }
    if (!user) {
        // tells the client where to find the authorization server (RFC 9728), this starts the OAuth flow
        res.setHeader('WWW-Authenticate',
            `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", scope="${OAUTH_SCOPE}"`
            + (token ? ', error="invalid_token", error_description="The access token is invalid or expired"' : '')
        )
        return res.status(401).json(rpcError(JSON_RPC_ERRORS.INVALID_REQUEST, 'Unauthorized'))
    }

    let body = req.body
    if (typeof body === 'string') {
        try { body = JSON.parse(body) } catch {
            return res.status(400).json(rpcError(JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error'))
        }
    }
    if (body === undefined || body === null || body === '')
        return res.status(400).json(rpcError(JSON_RPC_ERRORS.INVALID_REQUEST, 'Empty body'))

    const ctx = { user, origin }
    try {
        if (Array.isArray(body)) {
            if (body.length === 0 || body.length > MAX_BATCH)
                return res.status(400).json(rpcError(JSON_RPC_ERRORS.INVALID_REQUEST, `A batch must have 1-${MAX_BATCH} messages`))
            const responses: JsonRpcResponse[] = []
            for (const message of body) {
                const response = await handleMcpMessage(message, MCP_TOOLS, ctx)
                if (response) responses.push(response)
            }
            return responses.length ? res.status(200).json(responses) : res.status(202).end()
        }

        const response = await handleMcpMessage(body, MCP_TOOLS, ctx)
        return response ? res.status(200).json(response) : res.status(202).end()
    } catch (error) {
        console.error('[Error] api/mcp: ', error)
        return res.status(500).json(rpcError(JSON_RPC_ERRORS.INTERNAL_ERROR, 'Internal error'))
    }
}

function bearerToken(req: NextApiRequest) {
    const header = req.headers.authorization
    if (!header?.toLowerCase().startsWith('bearer ')) return null
    return header.slice('bearer '.length).trim() || null
}

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', id: null, error: { code, message } })

export const config = {
    api: {
        bodyParser: { sizeLimit: '2mb' },
    },
}
