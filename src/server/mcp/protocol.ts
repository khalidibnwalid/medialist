/** Minimal MCP (Model Context Protocol) server core: JSON-RPC 2.0 over the Streamable HTTP transport,
 * stateless (no Mcp-Session-Id), JSON responses only (no SSE), exposes tools.
 * https://modelcontextprotocol.io/specification */

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
export const LATEST_PROTOCOL_VERSION = MCP_PROTOCOL_VERSIONS[0]

export const SERVER_INFO = {
    name: 'medialist',
    title: 'MediaList',
    version: '1.0.0',
}

export const SERVER_INSTRUCTIONS = `MediaList is the user's self-hosted media library: lists (e.g. "Movies", "Books") contain items, items have tags, a poster, a cover, gallery images and a layout of fields.
- Start with list_lists, then list_items / search_items to find items, get_item for an item's details.
- Tags are per list. Tools that take tags accept tag ids or labels; unknown labels create new tags.
- Images can be added from a public URL (the server downloads them) and viewed with view_image.
- Deleting moves things to the trash, restore_from_trash brings them back.`

export const JSON_RPC_ERRORS = {
    PARSE_ERROR: -32700,
    INVALID_REQUEST: -32600,
    METHOD_NOT_FOUND: -32601,
    INVALID_PARAMS: -32602,
    INTERNAL_ERROR: -32603,
} as const

export type JsonSchema = {
    type?: string | string[]
    description?: string
    properties?: Record<string, JsonSchema>
    required?: string[]
    items?: JsonSchema
    enum?: unknown[]
    oneOf?: JsonSchema[]
    minimum?: number
    maximum?: number
    minLength?: number
    maxLength?: number
    minItems?: number
    maxItems?: number
    additionalProperties?: boolean | JsonSchema
    default?: unknown
}

export type ToolContent =
    | { type: 'text', text: string }
    | { type: 'image', data: string, mimeType: string }

export interface ToolResult {
    content: ToolContent[]
    structuredContent?: Record<string, unknown>
    isError?: boolean
}

export interface McpTool<Ctx> {
    name: string
    title: string
    description: string
    inputSchema: JsonSchema & { type: 'object' }
    annotations?: {
        readOnlyHint?: boolean
        destructiveHint?: boolean
        idempotentHint?: boolean
        openWorldHint?: boolean
    }
    handler: (args: Record<string, any>, ctx: Ctx) => Promise<ToolResult | object>
}

/** thrown by tools for expected failures (not found, bad input), reported as a tool result with isError */
export class ToolError extends Error { }

interface JsonRpcRequest {
    jsonrpc: '2.0'
    id?: string | number | null
    method: string
    params?: any
}

export type JsonRpcResponse =
    | { jsonrpc: '2.0', id: string | number | null, result: unknown }
    | { jsonrpc: '2.0', id: string | number | null, error: { code: number, message: string, data?: unknown } }

const rpcError = (id: JsonRpcResponse['id'], code: number, message: string, data?: unknown): JsonRpcResponse =>
    ({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } })

const isValidId = (id: unknown) => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))

export const negotiateProtocolVersion = (requested: unknown) =>
    (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(requested) ? requested as string : LATEST_PROTOCOL_VERSION

/** wraps plain data returned by a tool: JSON text (for every client) + structuredContent (for clients that use it) */
export function toToolResult(value: ToolResult | object): ToolResult {
    if (value && typeof value === 'object' && 'content' in value && Array.isArray((value as ToolResult).content))
        return value as ToolResult
    const structured = Array.isArray(value) ? { results: value } : value as Record<string, unknown>
    return {
        content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
        structuredContent: structured,
    }
}

/** checks args against the (simple) JSON schemas used by the tools, returns the first problem found */
export function validateArgs(schema: JsonSchema, value: unknown, path = 'arguments'): string | null {
    if (schema.oneOf) {
        return schema.oneOf.some(s => validateArgs(s, value, path) === null)
            ? null
            : `${path} does not match any of the allowed shapes`
    }
    const types = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : null
    if (types) {
        const actual = value === null ? 'null'
            : Array.isArray(value) ? 'array'
                : typeof value === 'number' && Number.isInteger(value) ? 'integer'
                    : typeof value
        const ok = types.some(t => t === actual || (t === 'number' && actual === 'integer'))
        if (!ok) return `${path} must be ${types.join(' or ')}`
    }
    if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.map(v => JSON.stringify(v)).join(', ')}`
    if (typeof value === 'string') {
        if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} must have at least ${schema.minLength} characters`
        if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} must have at most ${schema.maxLength} characters`
    }
    if (typeof value === 'number') {
        if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be >= ${schema.minimum}`
        if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be <= ${schema.maximum}`
    }
    if (Array.isArray(value)) {
        if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} must have at least ${schema.minItems} items`
        if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} must have at most ${schema.maxItems} items`
        if (schema.items)
            for (let i = 0; i < value.length; i++) {
                const problem = validateArgs(schema.items, value[i], `${path}[${i}]`)
                if (problem) return problem
            }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const obj = value as Record<string, unknown>
        for (const key of schema.required ?? [])
            if (obj[key] === undefined) return `${path}.${key} is required`
        for (const [key, child] of Object.entries(obj)) {
            if (child === undefined) continue
            const childSchema = schema.properties?.[key]
            if (!childSchema) {
                if (schema.additionalProperties === false) return `${path}.${key} is not a known property`
                continue
            }
            const problem = validateArgs(childSchema, child, `${path}.${key}`)
            if (problem) return problem
        }
    }
    return null
}

/** handles one JSON-RPC message, null for notifications & responses (nothing to send back) */
export async function handleMcpMessage<Ctx>(
    message: unknown,
    tools: McpTool<Ctx>[],
    ctx: Ctx,
): Promise<JsonRpcResponse | null> {
    if (!message || typeof message !== 'object' || Array.isArray(message))
        return rpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request')

    const msg = message as Partial<JsonRpcRequest> & { result?: unknown, error?: unknown }
    const hasId = 'id' in msg && msg.id !== undefined

    // a response from the client (we never send requests, ignore it)
    if (hasId && typeof msg.method !== 'string' && ('result' in msg || 'error' in msg)) return null

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string')
        return rpcError(hasId && isValidId(msg.id) ? msg.id! : null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request')

    // notifications (notifications/initialized, notifications/cancelled, ...) need no reply
    if (!hasId) return null
    if (!isValidId(msg.id)) return rpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: id must be a string or a number')

    const id = msg.id!
    const params = msg.params ?? {}

    try {
        switch (msg.method) {
            case 'initialize':
                return {
                    jsonrpc: '2.0', id, result: {
                        protocolVersion: negotiateProtocolVersion(params.protocolVersion),
                        capabilities: { tools: { listChanged: false } },
                        serverInfo: SERVER_INFO,
                        instructions: SERVER_INSTRUCTIONS,
                    }
                }

            case 'ping':
                return { jsonrpc: '2.0', id, result: {} }

            case 'tools/list':
                return {
                    jsonrpc: '2.0', id, result: {
                        tools: tools.map(({ name, title, description, inputSchema, annotations }) =>
                            ({ name, title, description, inputSchema, ...(annotations ? { annotations: { title, ...annotations } } : {}) })
                        )
                    }
                }

            case 'tools/call': {
                const tool = tools.find(t => t.name === params.name)
                if (!tool) return rpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool: ${String(params.name)}`)

                const args = params.arguments ?? {}
                const problem = validateArgs(tool.inputSchema, args)
                if (problem) return { jsonrpc: '2.0', id, result: errorResult(`Invalid arguments: ${problem}`) }

                try {
                    return { jsonrpc: '2.0', id, result: toToolResult(await tool.handler(args, ctx)) }
                } catch (error) {
                    if (error instanceof ToolError)
                        return { jsonrpc: '2.0', id, result: errorResult(error.message) }
                    console.error(`[Error] mcp tool ${tool.name}: `, error)
                    return { jsonrpc: '2.0', id, result: errorResult('Internal error while running the tool') }
                }
            }

            // no resources / prompts, but answer the listings so clients that probe them don't log errors
            case 'resources/list':
                return { jsonrpc: '2.0', id, result: { resources: [] } }
            case 'resources/templates/list':
                return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
            case 'prompts/list':
                return { jsonrpc: '2.0', id, result: { prompts: [] } }

            default:
                return rpcError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${msg.method}`)
        }
    } catch (error) {
        console.error('[Error] mcp: ', error)
        return rpcError(id, JSON_RPC_ERRORS.INTERNAL_ERROR, 'Internal error')
    }
}

const errorResult = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })
