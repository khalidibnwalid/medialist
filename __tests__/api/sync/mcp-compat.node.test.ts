import mcpHandler from '@/pages/api/mcp';
import syncHandler from '@/pages/api/sync';
import { $mockItem } from '@tests/test-utils/mocks/data/mockItem';
import $mockList from '@tests/test-utils/mocks/data/mockList';
import $mockUser from '@tests/test-utils/mocks/data/mockUser';
import $mockHttp from '@tests/test-utils/mocks/mockHttp';
import { describe, expect, test, vi } from 'vitest';

vi.mock('node:fs')
vi.mock('node:fs/promises')
vi.mock('@/server/db');

/** the mobile app syncs through api/sync: data written through the MCP server must look exactly like web data there */

type Cookies = Record<string, string>

const pull = async (cookies: Cookies, since?: number) =>
    (await $mockHttp(syncHandler).get(undefined, { cookies, query: since === undefined ? {} : { since: String(since) } })).body

const push = async (cookies: Cookies, ops: object[]) =>
    (await $mockHttp(syncHandler).post({ ops }, { cookies })).body

let rpcId = 0
async function tool(token: string, name: string, args: object = {}) {
    const { body } = await $mockHttp(mcpHandler).post(
        { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } },
        { headers: { authorization: `Bearer ${token}` } },
    )
    if (body.result.isError) throw new Error(body.result.content[0].text)
    return body.result.structuredContent
}

const keys = (row: object) => Object.keys(row).sort()

describe('MCP ↔ mobile sync compatibility', () => {
    test('MCP creates, edits, trashes & deletes reach an incremental pull with the same row shapes as web data', async () => {
        const user = await $mockUser()
        const { cookies, token } = await user.createCookie()
        // web-created rows, as a shape reference
        const webList = await $mockList({ title: 'web list' }, user)
        const webItem = await $mockItem({ title: 'web item' }, webList)

        const snapshot = await pull(cookies)
        const webListRow = snapshot.changes.lists.find((l: any) => l.id === webList.listData.id)
        const webItemRow = snapshot.changes.items.find((i: any) => i.id === webItem.itemData.id)

        // the MCP client works on the library
        const { list } = await tool(token, 'create_list', { title: 'Movies' })
        const { tag } = await tool(token, 'create_tag', { listId: list.id, label: 'Sci-Fi', color: 'Blue' })
        const { item, newTags } = await tool(token, 'create_item', {
            listId: list.id, title: 'Dune', tags: ['Sci-Fi', 'Desert'],
            fields: [{ type: 'labelText', label: 'Director', body: 'Villeneuve' }],
        })
        const { item: trashed } = await tool(token, 'create_item', { listId: list.id, title: 'To trash' })
        await tool(token, 'update_item', { itemId: item.id, fav: true })
        await tool(token, 'trash_item', { itemId: trashed.id })
        await tool(token, 'delete_tag', { tagId: newTags[0].id }) // "Desert", also removed from Dune

        const { changes, deleted, cursor } = await pull(cookies, snapshot.cursor)

        // only the four synced entities, nothing from the OAuth/MCP tables
        expect(Object.keys(changes).sort()).toEqual(['items', 'lists', 'media', 'tags'])
        expect(Object.keys(deleted).sort()).toEqual(['items', 'lists', 'media', 'tags'])
        expect(cursor).toBeGreaterThan(snapshot.cursor)

        const listRow = changes.lists.find((l: any) => l.id === list.id)
        expect(keys(listRow)).toEqual(keys(webListRow))
        expect(listRow).toMatchObject({ title: 'Movies', trash: false, configs: { titlePlacement: 'title-below' } })

        expect(changes.tags.map((t: any) => t.id)).toEqual([tag.id])
        expect(deleted.tags).toEqual([newTags[0].id])

        const duneRow = changes.items.find((i: any) => i.id === item.id)
        expect(keys(duneRow)).toEqual(keys(webItemRow))
        expect(duneRow).toMatchObject({ title: 'Dune', fav: true, trash: false, isTemplate: false, listId: list.id, tags: [tag.id] })
        expect(Array.isArray(duneRow.layout)).toBe(true)
        expect(duneRow.header).toEqual({ type: 'poster_inside', badges: [] })

        expect(changes.items.find((i: any) => i.id === trashed.id)).toMatchObject({ trash: true })
        expect(deleted.items).toEqual([])

        await user.delete()
    })

    test('an offline mobile edit of an MCP-created item merges with an MCP edit of another field', async () => {
        const user = await $mockUser()
        const { cookies, token } = await user.createCookie()

        const { list } = await tool(token, 'create_list', { title: 'Series' })
        const { item } = await tool(token, 'create_item', { listId: list.id, title: 'Gravity Falls', description: 'old' })
        const { cursor } = await pull(cookies)

        // edited through MCP while the phone is offline
        await tool(token, 'update_item', { itemId: item.id, title: 'Gravity Falls (2012)' })

        // the phone pushes its own edit made on the old values
        const pushed = await push(cookies, [{
            opId: 'op-mcp-compat', ts: 0, entity: 'items', id: item.id, type: 'upsert',
            data: { description: 'edited on the phone' }, base: { description: 'old' },
        }])
        expect(pushed.results[0].status).toBe('applied')
        expect(pushed.results[0].row).toMatchObject({ title: 'Gravity Falls (2012)', description: 'edited on the phone' })

        const after = await pull(cookies, cursor)
        expect(after.changes.items).toHaveLength(1)
        expect(after.changes.items[0]).toMatchObject({ title: 'Gravity Falls (2012)', description: 'edited on the phone' })

        // and MCP sees the phone's edit
        const { item: seen } = await tool(token, 'get_item', { itemId: item.id })
        expect(seen.description).toBe('edited on the phone')

        await user.delete()
    })

    test('a phone session token keeps working on api/sync and also works for MCP', async () => {
        const user = await $mockUser()
        const { token } = await user.createCookie()
        const bearer = { authorization: `Bearer ${token}` }

        const { statusCode, body } = await $mockHttp(syncHandler).get(undefined, { headers: bearer })
        expect(statusCode).toBe(200)
        expect(Object.keys(body.changes).sort()).toEqual(['items', 'lists', 'media', 'tags'])

        expect((await tool(token, 'list_lists')).lists).toEqual([])
        await user.delete()
    })
})
