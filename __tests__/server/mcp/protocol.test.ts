import { handleMcpMessage, LATEST_PROTOCOL_VERSION, McpTool, ToolError, validateArgs } from '@/server/mcp/protocol';
import { describe, expect, test } from 'vitest';

const tools: McpTool<{ userId: string }>[] = [
    {
        name: 'echo',
        title: 'Echo',
        description: 'echoes',
        inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 5 } }, required: ['text'] },
        annotations: { readOnlyHint: true },
        handler: async ({ text }, ctx) => ({ text, userId: ctx.userId }),
    },
    {
        name: 'fails',
        title: 'Fails',
        description: 'throws',
        inputSchema: { type: 'object' },
        handler: async () => { throw new ToolError('Item not found') },
    },
    {
        name: 'crashes',
        title: 'Crashes',
        description: 'throws an unexpected error',
        inputSchema: { type: 'object' },
        handler: async () => { throw new Error('secret db details') },
    },
]
const ctx = { userId: 'u1' }
const call = (message: unknown) => handleMcpMessage(message, tools, ctx)

describe('mcp protocol', () => {
    test('initialize echoes a supported version and declares tools', async () => {
        const res: any = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
        expect(res.id).toBe(1)
        expect(res.result.protocolVersion).toBe('2025-03-26')
        expect(res.result.capabilities).toEqual({ tools: { listChanged: false } })
        expect(res.result.serverInfo.name).toBe('medialist')
    })

    test('initialize with an unknown version answers with the latest', async () => {
        const res: any = await call({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: '1999-01-01' } })
        expect(res.result.protocolVersion).toBe(LATEST_PROTOCOL_VERSION)
    })

    test('notifications and client responses get no reply', async () => {
        expect(await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull()
        expect(await call({ jsonrpc: '2.0', id: 5, result: {} })).toBeNull()
    })

    test('ping', async () => {
        expect(await call({ jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 2, result: {} })
    })

    test('tools/list exposes name, title, schema and annotations, not the handler', async () => {
        const res: any = await call({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
        expect(res.result.tools).toHaveLength(3)
        expect(res.result.tools[0]).toEqual({
            name: 'echo',
            title: 'Echo',
            description: 'echoes',
            inputSchema: tools[0].inputSchema,
            annotations: { title: 'Echo', readOnlyHint: true },
        })
        expect(res.result.tools[0].handler).toBeUndefined()
    })

    test('tools/call returns text + structuredContent and gets the context', async () => {
        const res: any = await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } })
        expect(res.result.structuredContent).toEqual({ text: 'hi', userId: 'u1' })
        expect(JSON.parse(res.result.content[0].text)).toEqual({ text: 'hi', userId: 'u1' })
        expect(res.result.isError).toBeUndefined()
    })

    test('tools/call with invalid arguments → isError result', async () => {
        const res: any = await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: { text: 'too long' } } })
        expect(res.result.isError).toBe(true)
        expect(res.result.content[0].text).toContain('arguments.text')

        const missing: any = await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: {} } })
        expect(missing.result.isError).toBe(true)
    })

    test('ToolError message is shown, unexpected errors are hidden', async () => {
        const fails: any = await call({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'fails' } })
        expect(fails.result).toEqual({ content: [{ type: 'text', text: 'Item not found' }], isError: true })

        const crashes: any = await call({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'crashes' } })
        expect(crashes.result.isError).toBe(true)
        expect(crashes.result.content[0].text).not.toContain('secret')
    })

    test('unknown tool → -32602, unknown method → -32601', async () => {
        const tool: any = await call({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'nope' } })
        expect(tool.error.code).toBe(-32602)
        const method: any = await call({ jsonrpc: '2.0', id: 9, method: 'sampling/createMessage' })
        expect(method.error.code).toBe(-32601)
    })

    test('invalid messages → -32600', async () => {
        for (const message of [null, [], 'x', { id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1 }, { jsonrpc: '2.0', id: {}, method: 'ping' }]) {
            const res: any = await call(message)
            expect(res.error.code).toBe(-32600)
        }
    })
})

describe('validateArgs', () => {
    const schema = {
        type: 'object',
        properties: {
            n: { type: 'integer', minimum: 1, maximum: 10 },
            tags: { type: 'array', items: { type: 'string' }, maxItems: 2 },
            kind: { type: 'string', enum: ['a', 'b'] },
            maybe: { type: ['string', 'null'] },
            color: { oneOf: [{ type: 'string', enum: ['Red'] }, { type: 'null' }] },
        },
    }
    test.each([
        [{ n: 5, tags: ['x'], kind: 'a', maybe: null, color: null }, null],
        [{ maybe: 'x', color: 'Red' }, null],
        [{ n: 1.5 }, 'arguments.n must be integer'],
        [{ n: 11 }, 'arguments.n must be <= 10'],
        [{ tags: ['a', 'b', 'c'] }, 'arguments.tags must have at most 2 items'],
        [{ tags: [1] }, 'arguments.tags[0] must be string'],
        [{ kind: 'c' }, 'arguments.kind must be one of "a", "b"'],
        [{ color: 'Blue' }, 'arguments.color does not match any of the allowed shapes'],
        [[], 'arguments must be object'],
    ])('%j → %s', (value, expected) => {
        expect(validateArgs(schema, value)).toBe(expected)
    })
})
