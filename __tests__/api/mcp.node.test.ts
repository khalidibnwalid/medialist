import mcpHandler from '@/pages/api/mcp';
import { $mockItem } from '@tests/test-utils/mocks/data/mockItem';
import $mockList from '@tests/test-utils/mocks/data/mockList';
import $mockTag from '@tests/test-utils/mocks/data/mockTag';
import $mockUser from '@tests/test-utils/mocks/data/mockUser';
import { NextApiRequest, NextApiResponse } from 'next';
import httpMocks from 'node-mocks-http';
import { describe, expect, test, vi } from 'vitest';

vi.mock('node:fs')
vi.mock('node:fs/promises')
vi.mock('@/server/db');

async function post(body: unknown, token?: string, method: 'POST' | 'GET' = 'POST') {
    const req = httpMocks.createRequest<NextApiRequest>({
        method,
        headers: { host: 'media.example.com', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body as any,
    })
    const res = httpMocks.createResponse<NextApiResponse>()
    await mcpHandler(req, res)
    const raw = res._getData()
    return { statusCode: res._getStatusCode(), body: raw ? JSON.parse(raw) : null, headers: res._getHeaders() }
}

async function setup() {
    const user = await $mockUser()
    const { token } = await user.createCookie()
    let id = 0
    /** calls a tool, returns its structuredContent (or the error text) */
    const tool = async (name: string, args: object = {}) => {
        const { body } = await post({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }, token)
        const result = body.result
        if (result.isError) return { error: result.content[0].text as string }
        return result.structuredContent
    }
    return { user, token, tool }
}

describe('api/mcp transport', () => {
    test('GET → 405', async () => {
        const { token, user } = await setup()
        const { statusCode, headers } = await post(undefined, token, 'GET')
        expect(statusCode).toBe(405)
        expect((headers as any).allow).toBe('POST')
        await user.delete()
    })

    test('invalid token → 401 invalid_token', async () => {
        const { statusCode, headers } = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'nope')
        expect(statusCode).toBe(401)
        expect((headers as any)['www-authenticate']).toContain('error="invalid_token"')
    })

    test('session cookies are not accepted', async () => {
        const user = await $mockUser()
        const { cookies } = await user.createCookie()
        const req = httpMocks.createRequest<NextApiRequest>({ method: 'POST', cookies, body: { jsonrpc: '2.0', id: 1, method: 'ping' } as any })
        const res = httpMocks.createResponse<NextApiResponse>()
        await mcpHandler(req, res)
        expect(res._getStatusCode()).toBe(401)
        await user.delete()
    })

    test('initialize, notification (202), batch, parse error', async () => {
        const { token, user } = await setup()

        const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, token)
        expect(init.statusCode).toBe(200)
        expect(init.body.result.protocolVersion).toBe('2025-06-18')

        const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, token)
        expect(notification.statusCode).toBe(202)
        expect(notification.body).toBeNull()

        const batch = await post([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }], token)
        expect(batch.body.map((r: any) => r.id)).toEqual([1, 2])
        expect(batch.body[1].result.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(['list_lists', 'create_item', 'view_image']))

        const parse = await post('{not json', token)
        expect(parse.statusCode).toBe(400)
        expect(parse.body.error.code).toBe(-32700)
        await user.delete()
    })
})

describe('api/mcp tools', () => {
    test('lists: create, get, update, list, trash & restore', async () => {
        const { tool, user } = await setup()

        const { list } = await tool('create_list', { title: 'Movies', titlePlacement: 'title-overlay' })
        expect(list).toMatchObject({ title: 'Movies', configs: { titlePlacement: 'title-overlay' }, trash: false })

        const got = await tool('get_list', { listId: list.id })
        expect(got).toMatchObject({ list: { id: list.id }, itemCount: 0, tags: [] })

        const updated = await tool('update_list', { listId: list.id, title: 'Films' })
        expect(updated.list.title).toBe('Films')
        expect(updated.list.configs.titlePlacement).toBe('title-overlay')

        expect((await tool('list_lists')).lists.map((l: any) => l.id)).toEqual([list.id])

        await tool('trash_list', { listId: list.id })
        expect((await tool('list_lists')).lists).toEqual([])
        expect((await tool('list_trash')).lists.map((l: any) => l.id)).toEqual([list.id])

        const restored = await tool('restore_from_trash', { listIds: [list.id] })
        expect(restored.restored.lists).toEqual([{ id: list.id, title: 'Films' }])
        await user.delete()
    })

    test('items: create with tags & fields, get, update tags, filter, search', async () => {
        const { tool, user } = await setup()
        const { list } = await tool('create_list', { title: 'Movies' })

        const created = await tool('create_item', {
            listId: list.id,
            title: 'Inception',
            description: 'Dreams within dreams',
            tags: ['Sci-Fi', 'sci-fi', 'Thriller'],
            fields: [
                { type: 'labelText', label: 'Director', body: 'Christopher Nolan' },
                { type: 'rating', rating: 9, from: 10 },
                { type: 'link', label: 'IMDb', url: 'https://www.imdb.com/title/tt1375666/' },
            ],
        })
        expect(created.newTags.map((t: any) => t.label)).toEqual(['Sci-Fi', 'Thriller'])
        expect(created.item.tags.map((t: any) => t.label)).toEqual(['Sci-Fi', 'Thriller'])
        await tool('create_item', { listId: list.id, title: 'Amelie', tags: ['Romance'] })

        const { item } = await tool('get_item', { itemId: created.item.id })
        expect(item).toMatchObject({ title: 'Inception', description: 'Dreams within dreams', listTitle: 'Movies', fav: false })
        expect(item.tabs[0]).toMatchObject({ tab: 'Main', layout: 'left_sidebar' })
        expect(item.tabs[0].columns[0]).toEqual([{ type: 'tags' }])
        expect(item.tabs[0].columns[1]).toEqual([
            { type: 'labelText', label: 'Director', body: 'Christopher Nolan' },
            { type: 'rating', rating: 9, from: 10 },
            { type: 'link', label: 'IMDb', url: 'https://www.imdb.com/title/tt1375666/' },
        ])

        const updated = await tool('update_item', { itemId: item.id, fav: true, addTags: ['Heist'], removeTags: ['thriller'] })
        expect(updated.item.fav).toBe(true)
        expect(updated.item.tags.map((t: any) => t.label)).toEqual(['Sci-Fi', 'Heist'])

        const scifi = await tool('list_items', { listId: list.id, tags: ['sci-fi'] })
        expect(scifi.items.map((i: any) => i.title)).toEqual(['Inception'])
        expect((await tool('list_items', { listId: list.id, favoritesOnly: true })).total).toBe(1)

        const page1 = await tool('list_items', { listId: list.id, limit: 1 })
        expect(page1).toMatchObject({ total: 2, items: [{ title: 'Amelie' }] })
        const page2 = await tool('list_items', { listId: list.id, limit: 1, cursor: page1.nextCursor })
        expect(page2.items.map((i: any) => i.title)).toEqual(['Inception'])
        expect(page2.nextCursor).toBeNull()

        const found = await tool('search_items', { query: 'dreams' })
        expect(found.items.map((i: any) => [i.title, i.listTitle])).toEqual([['Inception', 'Movies']])

        expect((await tool('list_items', { listId: list.id, tags: ['Nope'] })).error).toContain('No tag "Nope"')
        await user.delete()
    })

    test('update_item layout: unknown file references are dropped', async () => {
        const { tool, user } = await setup()
        const { list } = await tool('create_list', { title: 'Books' })
        const { item } = await tool('create_item', { listId: list.id, title: 'Dune' })

        const res = await tool('update_item', {
            itemId: item.id,
            layout: [[{ type: 'one_row', label: 'Info' }, [
                { type: 'link', label: 'Site', url: 'https://example.com', logoPath: '../../../etc/passwd' },
                { type: 'image', imageId: 'AAAAAAAAAAAAAAAAAAAA' },
                { type: 'text', text: 'Spice', variant: 'short' },
            ]]],
        })
        expect(res.error).toBeUndefined()
        const { item: after } = await tool('get_item', { itemId: item.id })
        expect(after.layout).toEqual([[{ type: 'one_row', label: 'Info' }, [
            { type: 'link', label: 'Site', url: 'https://example.com' },
            { type: 'text', text: 'Spice', variant: 'short' },
        ]]])

        expect((await tool('update_item', { itemId: item.id, layout: [[{ type: 'nope', label: 'x' }]] })).error).toContain('layout[0][0]')
        await user.delete()
    })

    test('tags: create, update, delete removes it from items', async () => {
        const { tool, user } = await setup()
        const { list } = await tool('create_list', { title: 'Games' })
        const { tag } = await tool('create_tag', { listId: list.id, label: 'RPG', groupName: 'Genre', color: 'Purple' })
        expect(tag).toMatchObject({ label: 'RPG', groupName: 'Genre', color: 'Purple' })
        expect((await tool('create_tag', { listId: list.id, label: 'rpg' })).error).toContain('already exists')

        const updated = await tool('update_tag', { tagId: tag.id, color: null, description: 'Role playing' })
        expect(updated.tag).toMatchObject({ color: null, description: 'Role playing' })

        const { item } = await tool('create_item', { listId: list.id, title: 'Elden Ring', tags: [tag.id] })
        const deleted = await tool('delete_tag', { tagId: tag.id })
        expect(deleted.itemsUpdated).toBe(1)
        expect((await tool('get_item', { itemId: item.id })).item.tags).toEqual([])
        expect((await tool('list_tags', { listId: list.id })).tags).toEqual([])
        await user.delete()
    })

    test('trash & restore items', async () => {
        const { tool, user } = await setup()
        const { list } = await tool('create_list', { title: 'Anime' })
        const { item } = await tool('create_item', { listId: list.id, title: 'Mushishi' })

        await tool('trash_item', { itemId: item.id })
        expect((await tool('list_items', { listId: list.id })).total).toBe(0)
        expect((await tool('list_trash')).items.map((i: any) => i.id)).toEqual([item.id])

        expect((await tool('restore_from_trash', { itemIds: [list.id] })).error).toContain('Not in the trash')
        await tool('restore_from_trash', { itemIds: [item.id] })
        expect((await tool('list_items', { listId: list.id })).total).toBe(1)
        await user.delete()
    })

    test('another user\'s data is not reachable', async () => {
        const other = await $mockList({ title: 'Private' })
        const otherItem = await $mockItem({ title: 'Secret' }, other)
        const otherTag = await $mockTag({ label: 'hidden' }, other)
        const { tool, user } = await setup()

        expect((await tool('get_list', { listId: other.listData.id })).error).toBe('List not found')
        expect((await tool('get_item', { itemId: otherItem.itemData.id })).error).toBe('Item not found')
        expect((await tool('update_item', { itemId: otherItem.itemData.id, title: 'x' })).error).toBe('Item not found')
        expect((await tool('delete_tag', { tagId: otherTag.tagData.id })).error).toBe('Tag not found')
        expect((await tool('create_item', { listId: other.listData.id, title: 'x' })).error).toBe('List not found')
        expect((await tool('search_items', { query: 'Secret' })).items).toEqual([])
        expect((await tool('list_lists')).lists).toEqual([])

        await user.delete()
        await other.delete()
    })

    test('invalid ids and arguments are tool errors', async () => {
        const { tool, user } = await setup()
        expect((await tool('get_item', { itemId: '../etc' })).error).toBe('Invalid item id')
        expect((await tool('create_list', {})).error).toContain('arguments.title is required')
        expect((await tool('view_image', {})).error).toContain('Pass itemId, imageId or listId')
        await user.delete()
    })
})
