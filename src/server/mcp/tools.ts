import { $countItems, $createItems, $getItem, $getItems, $getItemsPage, $searchItems, $updateItems } from "@/server/db/queries/items";
import { $createLists, $getList, $getLists, $updateLists } from "@/server/db/queries/lists";
import { $createItemMedia, $deleteItemMedia, $getItemMedia, $getItemMediaById, $updateItemMedia } from "@/server/db/queries/media";
import { $createTags, $deleteTags, $getTag, $getTags, $updateTag } from "@/server/db/queries/tags";
import { itemsTable, listsTable, listsTagsTable, User } from "@/server/db/schema";
import $deleteFile from "@/server/utils/file/deleteFile";
import $getDir from "@/server/utils/file/getDir";
import { $generateLongID, $generateShortID } from "@/server/utils/lib/generateID";
import { THUMBNAILS_OPTIONS } from "@/utils/lib/fileHandling/thumbnailOptions";
import { validateLongID, validateShortID } from "@/utils/lib/generateID";
import { ITEMS_PAGE_SIZE } from "@/utils/lib/itemsPagination";
import { TagData } from "@/utils/types/global";
import { ItemField, ItemHeader, ItemLayoutHeader, ItemLayoutTab, LogoField } from "@/utils/types/item";
import { $imageContent, $saveImageFromUrl } from "./images";
import { JsonSchema, McpTool, ToolError } from "./protocol";

export interface McpContext {
    user: User
    /** e.g. https://media.example.com, used for file urls */
    origin: string
}

type ListRow = typeof listsTable.$inferSelect
type ItemRow = typeof itemsTable.$inferSelect
type TagRow = typeof listsTagsTable.$inferSelect

const MAX_TAGS_PER_CALL = 50
const DESCRIPTION_PREVIEW = 300
const TAG_COLORS = ["Default", "Blue", "Green", "Yellow", "Red", "Purple"] as const
const TITLE_PLACEMENTS = ['title-below', 'title-overlay', 'hidden'] as const

// ---------- helpers ----------

const fileUrl = (ctx: McpContext, listId: string | null, ...parts: (string | null | undefined)[]) =>
    parts.some(p => !p) ? null : `${ctx.origin}/api/file/${ctx.user.id}/${listId}/${parts.join('/')}`

function requireShortId(id: unknown, what: string) {
    if (!validateShortID(id)) throw new ToolError(`Invalid ${what} id`)
    return id as string
}
function requireLongId(id: unknown, what: string) {
    if (!validateLongID(id)) throw new ToolError(`Invalid ${what} id`)
    return id as string
}

async function getListOrThrow(userId: string, listId: unknown) {
    const [list] = await $getList(userId, requireShortId(listId, 'list'))
    if (!list) throw new ToolError('List not found')
    return list
}

async function getItemOrThrow(userId: string, itemId: unknown) {
    const [item] = await $getItem(userId, requireShortId(itemId, 'item'))
    if (!item || item.isTemplate) throw new ToolError('Item not found')
    return item
}

const serializeList = (list: ListRow, ctx: McpContext) => ({
    id: list.id,
    title: list.title,
    coverUrl: list.coverPath ? fileUrl(ctx, list.id, list.coverPath) : null,
    configs: typeof list.configs === 'string' ? safeJson(list.configs) : list.configs,
    trash: list.trash,
    createdAt: list.createdAt,
    updatedAt: list.updatedAt,
})

const serializeTag = (tag: TagRow) => ({
    id: tag.id,
    label: tag.label,
    description: tag.description || null,
    groupName: tag.groupName || null,
    color: tag.badgeable || null,
})

function safeJson(value: string) {
    try { return JSON.parse(value) } catch { return value }
}

const tagsOf = (item: ItemRow, tagMap: Map<string, TagRow>) =>
    (item.tags ?? []).map(id => ({ id, label: tagMap.get(id)?.label ?? null }))

const truncate = (text: string | null, length: number) =>
    text && text.length > length ? text.slice(0, length) + '…' : text

const serializeItemSummary = (item: ItemRow, tagMap: Map<string, TagRow>, ctx: McpContext) => ({
    id: item.id,
    listId: item.listId,
    title: item.title,
    description: truncate(item.description, DESCRIPTION_PREVIEW),
    fav: item.fav,
    tags: tagsOf(item, tagMap),
    posterUrl: fileUrl(ctx, item.listId, item.id, item.posterPath),
    updatedAt: item.updatedAt,
})

async function tagMapOf(userId: string, listIds: (string | null)[]) {
    const map = new Map<string, TagRow>()
    for (const listId of new Set(listIds)) {
        if (!listId) continue
        for (const tag of await $getTags(userId, listId)) map.set(tag.id, tag)
    }
    return map
}

/** tag ids or labels → ids, labels that don't exist yet become new tags of the list */
async function resolveTags(userId: string, listId: string, inputs: string[]) {
    const existing = await $getTags(userId, listId)
    const ids: string[] = []
    const toCreate: TagRow[] = []
    for (const raw of inputs) {
        const value = raw.trim()
        if (!value) continue
        const match = existing.find(t => t.id === value)
            ?? existing.find(t => t.label.toLowerCase() === value.toLowerCase())
            ?? toCreate.find(t => t.label.toLowerCase() === value.toLowerCase())
        if (match) {
            if (!ids.includes(match.id)) ids.push(match.id)
            continue
        }
        const now = new Date()
        const tag = {
            id: $generateLongID(), userId, listId, label: value.slice(0, 100),
            description: null, groupName: null, badgeable: '' as TagData['badgeable'], createdAt: now, updatedAt: now,
        }
        toCreate.push(tag)
        ids.push(tag.id)
    }
    const created = toCreate.length ? await $createTags(toCreate) : []
    return { ids, created: created.map(serializeTag) }
}

// ---------- item layout ----------

const LAYOUT_TYPES: ItemLayoutHeader['type'][] = ["one_row", "left_sidebar", "right_sidebar", "two_rows", "three_rows"]
const FIELD_TYPES = ['text', 'labelText', 'link', 'rating', 'tags', 'gallery', 'image', 'card'] as const

const fieldSchema: JsonSchema = {
    type: 'object',
    description: 'A field shown on the item page. Required keys per type: text {text, variant?: "long"|"short"}, '
        + 'labelText {label, body, countable?} (e.g. label "Director", body "Nolan"), link {label, url}, rating {rating, from? (default 10)}, '
        + 'tags {} (shows the item\'s tags), gallery {keywords?} (shows the item\'s images, optionally only those with these keywords)',
    properties: {
        type: { type: 'string', enum: ['text', 'labelText', 'link', 'rating', 'tags', 'gallery'] },
        text: { type: 'string', maxLength: 20000 },
        variant: { type: 'string', enum: ['long', 'short'] },
        label: { type: 'string', maxLength: 200 },
        body: { type: 'string', maxLength: 5000 },
        countable: { type: 'boolean' },
        url: { type: 'string', maxLength: 2000 },
        rating: { type: 'number', minimum: 0 },
        from: { type: 'number', minimum: 1 },
        keywords: { type: 'array', items: { type: 'string' }, maxItems: 50 },
    },
    required: ['type'],
}

function buildField(input: Record<string, any>, index: number): ItemField {
    const need = (key: string) => {
        if (typeof input[key] !== 'string' || !input[key].trim())
            throw new ToolError(`fields[${index}] (${input.type}) needs "${key}"`)
        return input[key] as string
    }
    switch (input.type) {
        case 'text': return { type: 'text', text: need('text'), variant: input.variant ?? (input.text.length > 120 ? 'long' : 'short') }
        case 'labelText': return { type: 'labelText', label: need('label'), body: need('body'), ...(input.countable ? { countable: true } : {}) }
        case 'link': {
            const url = need('url')
            if (!/^https?:\/\//i.test(url)) throw new ToolError(`fields[${index}].url must be an http(s) url`)
            return { type: 'link', label: need('label'), url }
        }
        case 'rating': {
            const from = input.from ?? 10
            if (typeof input.rating !== 'number' || input.rating > from)
                throw new ToolError(`fields[${index}] (rating) needs "rating" between 0 and "from" (${from})`)
            return { type: 'rating', rating: input.rating, from }
        }
        case 'tags': return { type: 'tags' }
        case 'gallery': return { type: 'gallery', ...(input.keywords?.length ? { filter: { keywords: input.keywords } } : {}) }
        default: throw new ToolError(`fields[${index}].type is not supported`)
    }
}

/** the web app's default layout: tags in the sidebar, the rest in the main column */
const defaultLayout = (mainFields: ItemField[] = []): ItemLayoutTab[] =>
    [[{ type: 'left_sidebar', label: 'Main' }, [{ type: 'tags' }], mainFields] as unknown as ItemLayoutTab]

/** appends fields to the last column of the first tab */
function appendFields(layout: ItemLayoutTab[] | null, fields: ItemField[]) {
    if (!layout?.length) return defaultLayout(fields)
    const [first, ...rest] = layout
    const columns = first.slice(1) as ItemField[][]
    if (!columns.length) columns.push([])
    columns[columns.length - 1] = [...columns[columns.length - 1], ...fields]
    return [[first[0], ...columns] as unknown as ItemLayoutTab, ...rest]
}

const logoPathsOf = (layout: ItemLayoutTab[] | null) =>
    new Set((layout ?? []).flat(2).map(f => (f as LogoField)?.logoPath).filter(Boolean) as string[])

/** validates a full layout given by the model, file references (logos, images) must already belong to the item */
function sanitizeLayout(input: unknown, current: ItemLayoutTab[] | null, mediaIds: Set<string>): ItemLayoutTab[] {
    if (!Array.isArray(input) || input.length > 20) throw new ToolError('layout must be an array of at most 20 tabs')
    const knownLogos = logoPathsOf(current)
    return input.map((tab, t) => {
        if (!Array.isArray(tab) || tab.length < 1) throw new ToolError(`layout[${t}] must be [header, ...columns]`)
        const [header, ...columns] = tab
        if (!header || !LAYOUT_TYPES.includes(header.type) || typeof header.label !== 'string')
            throw new ToolError(`layout[${t}][0] must be { type: ${LAYOUT_TYPES.join('|')}, label: string }`)
        if (columns.length > 3) throw new ToolError(`layout[${t}] has more than 3 columns`)
        const cleanColumns = columns.map((column, c) => {
            if (!Array.isArray(column)) throw new ToolError(`layout[${t}][${c + 1}] must be an array of fields`)
            return column.flatMap((field: any) => {
                if (!field || typeof field !== 'object' || !FIELD_TYPES.includes(field.type))
                    throw new ToolError(`layout[${t}][${c + 1}] has a field with an unknown type`)
                const { id: _id, ...clean } = field
                if (clean.logoPath !== undefined && !knownLogos.has(clean.logoPath)) delete clean.logoPath
                // image fields must point to an image of this item
                if ((clean.type === 'image' || clean.type === 'card') && !mediaIds.has(clean.imageId)) return []
                return [clean]
            })
        })
        return [{ type: header.type, label: header.label.slice(0, 100) }, ...cleanColumns] as unknown as ItemLayoutTab
    })
}

function describeLayout(item: ItemRow, ctx: McpContext, media: Map<string, { title: string | null }>) {
    return (item.layout ?? []).map(tab => {
        const [header, ...columns] = tab as unknown as [ItemLayoutHeader, ...ItemField[][]]
        return {
            tab: header?.label,
            layout: header?.type,
            columns: columns.map(column => column.map(field => {
                const f = { ...field } as Record<string, any>
                if (f.logoPath) f.logoUrl = fileUrl(ctx, item.listId, item.id, f.logoPath)
                if (f.imageId) f.imageTitle = media.get(f.imageId)?.title ?? null
                return f
            })),
        }
    })
}

// ---------- schemas ----------

const id = (description: string): JsonSchema => ({ type: 'string', description })
const tagsInput = (description: string): JsonSchema =>
    ({ type: 'array', items: { type: 'string', minLength: 1, maxLength: 100 }, maxItems: MAX_TAGS_PER_CALL, description })
const imageUrl = (description: string): JsonSchema => ({ type: 'string', maxLength: 2000, description })

const READ = { readOnlyHint: true, openWorldHint: false }
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }

// ---------- tools ----------

export const MCP_TOOLS: McpTool<McpContext>[] = [
    {
        name: 'list_lists',
        title: 'List lists',
        description: 'Lists the user\'s lists (e.g. Movies, Books, Games) with their ids. Pass trash: true for lists in the trash.',
        inputSchema: { type: 'object', properties: { trash: { type: 'boolean', default: false } } },
        annotations: READ,
        handler: async ({ trash = false }, ctx) => ({
            lists: (await $getLists(ctx.user.id, trash)).map(l => serializeList(l, ctx)),
        }),
    },
    {
        name: 'get_list',
        title: 'Get list',
        description: 'Gets a list with its tags and its number of items.',
        inputSchema: { type: 'object', properties: { listId: id('List id') }, required: ['listId'] },
        annotations: READ,
        handler: async ({ listId }, ctx) => {
            const list = await getListOrThrow(ctx.user.id, listId)
            const [tags, itemCount] = await Promise.all([$getTags(ctx.user.id, list.id), $countItems(ctx.user.id, list.id)])
            return { list: serializeList(list, ctx), itemCount, tags: tags.map(serializeTag) }
        },
    },
    {
        name: 'create_list',
        title: 'Create list',
        description: 'Creates a new list, optionally with a cover image downloaded from a URL.',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', minLength: 1, maxLength: 200 },
                titlePlacement: { type: 'string', enum: [...TITLE_PLACEMENTS], description: 'Where item titles are shown on the list page (default title-below)' },
                coverImageUrl: imageUrl('Public URL of a cover image'),
            },
            required: ['title'],
        },
        annotations: { ...WRITE, openWorldHint: true },
        handler: async ({ title, titlePlacement, coverImageUrl }, ctx) => {
            const listId = $generateShortID()
            const dir = await $getDir(ctx.user.id, listId, true)
            const coverPath = coverImageUrl
                ? await $saveImageFromUrl(coverImageUrl, dir.list, THUMBNAILS_OPTIONS.LIST_COVER)
                : null
            const now = new Date()
            const [list] = await $createLists({
                id: listId,
                userId: ctx.user.id,
                title: title.trim(),
                coverPath,
                configs: { titlePlacement: titlePlacement ?? 'title-below' },
                createdAt: now,
                updatedAt: now,
            })
            return { list: serializeList(list, ctx) }
        },
    },
    {
        name: 'update_list',
        title: 'Update list',
        description: 'Renames a list, changes its title placement or replaces its cover image (downloaded from a URL).',
        inputSchema: {
            type: 'object',
            properties: {
                listId: id('List id'),
                title: { type: 'string', minLength: 1, maxLength: 200 },
                titlePlacement: { type: 'string', enum: [...TITLE_PLACEMENTS] },
                coverImageUrl: imageUrl('Public URL of the new cover image'),
                removeCover: { type: 'boolean' },
            },
            required: ['listId'],
        },
        annotations: { ...WRITE, openWorldHint: true },
        handler: async ({ listId, title, titlePlacement, coverImageUrl, removeCover }, ctx) => {
            const list = await getListOrThrow(ctx.user.id, listId)
            const data: Partial<typeof listsTable.$inferInsert> = { updatedAt: new Date() }
            if (title !== undefined) data.title = title.trim()
            if (titlePlacement) {
                const configs = typeof list.configs === 'string' ? safeJson(list.configs) : list.configs
                data.configs = { ...(configs && typeof configs === 'object' ? configs : {}), titlePlacement }
            }
            if (coverImageUrl || removeCover) {
                const dir = await $getDir(ctx.user.id, list.id, true)
                data.coverPath = coverImageUrl
                    ? await $saveImageFromUrl(coverImageUrl, dir.list, THUMBNAILS_OPTIONS.LIST_COVER)
                    : null
                if (list.coverPath) $deleteFile(THUMBNAILS_OPTIONS.LIST_COVER, dir.list, list.coverPath)
            }
            const [updated] = await $updateLists(ctx.user.id, list.id, data)
            return { list: serializeList(updated, ctx) }
        },
    },
    {
        name: 'trash_list',
        title: 'Move list to trash',
        description: 'Moves a list (and so all its items) to the trash. It can be restored with restore_from_trash.',
        inputSchema: { type: 'object', properties: { listId: id('List id') }, required: ['listId'] },
        annotations: { ...WRITE, idempotentHint: true },
        handler: async ({ listId }, ctx) => {
            const list = await getListOrThrow(ctx.user.id, listId)
            const [updated] = await $updateLists(ctx.user.id, list.id, { trash: true, updatedAt: new Date() })
            return { list: serializeList(updated, ctx) }
        },
    },
    {
        name: 'list_items',
        title: 'List items',
        description: 'Lists the items of a list, ordered by title, paginated. Filters: query (title contains), tags (item must have all, ids or labels), favoritesOnly. '
            + 'Pass nextCursor back as cursor to get the next page.',
        inputSchema: {
            type: 'object',
            properties: {
                listId: id('List id'),
                query: { type: 'string', maxLength: 500 },
                tags: tagsInput('Tag ids or labels, the item must have all of them'),
                favoritesOnly: { type: 'boolean' },
                limit: { type: 'integer', minimum: 1, maximum: ITEMS_PAGE_SIZE, default: 50 },
                cursor: { type: 'string', maxLength: 2000 },
            },
            required: ['listId'],
        },
        annotations: READ,
        handler: async ({ listId, query, tags, favoritesOnly, limit = 50, cursor }, ctx) => {
            const list = await getListOrThrow(ctx.user.id, listId)
            const listTags = await $getTags(ctx.user.id, list.id)
            const tagMap = new Map(listTags.map(t => [t.id, t]))

            let tagIds: string[] | undefined
            if (tags?.length) {
                tagIds = (tags as string[]).map(value => {
                    const tag = tagMap.get(value) ?? listTags.find(t => t.label.toLowerCase() === value.trim().toLowerCase())
                    if (!tag) throw new ToolError(`No tag "${value}" in this list`)
                    return tag.id
                })
            }

            let after: { title: string, id: string } | null = null
            if (cursor) {
                try {
                    const [title, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
                    if (typeof title !== 'string' || !validateShortID(id)) throw new Error()
                    after = { title, id }
                } catch { throw new ToolError('Invalid cursor') }
            }

            const filters = { q: query?.trim() || undefined, tags: tagIds, fav: favoritesOnly || undefined }
            const [rows, total] = await Promise.all([
                $getItemsPage(ctx.user.id, list.id, { limit, after, filters }),
                $countItems(ctx.user.id, list.id, filters),
            ])
            const items = rows.slice(0, limit)
            const last = items[items.length - 1]
            return {
                list: { id: list.id, title: list.title },
                total,
                items: items.map(item => serializeItemSummary(item, tagMap, ctx)),
                nextCursor: rows.length > limit && last
                    ? Buffer.from(JSON.stringify([last.title, last.id])).toString('base64url')
                    : null,
            }
        },
    },
    {
        name: 'search_items',
        title: 'Search items',
        description: 'Searches items across all lists by title or description (case-insensitive, title matches first).',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', minLength: 1, maxLength: 500 },
                limit: { type: 'integer', minimum: 1, maximum: ITEMS_PAGE_SIZE, default: 25 },
            },
            required: ['query'],
        },
        annotations: READ,
        handler: async ({ query, limit = 25 }, ctx) => {
            const items = await $searchItems(ctx.user.id, query.trim(), limit)
            const tagMap = await tagMapOf(ctx.user.id, items.map(i => i.listId))
            const lists = new Map((await $getLists(ctx.user.id, false)).map(l => [l.id, l.title]))
            return {
                items: items.map(item => ({
                    ...serializeItemSummary(item, tagMap, ctx),
                    listTitle: lists.get(item.listId!) ?? null,
                })),
            }
        },
    },
    {
        name: 'get_item',
        title: 'Get item',
        description: 'Gets everything about an item: description, tags, poster/cover urls, header badges, its layout (tabs → columns → fields) and its images. '
            + 'The raw layout can be edited and passed back to update_item.',
        inputSchema: { type: 'object', properties: { itemId: id('Item id') }, required: ['itemId'] },
        annotations: READ,
        handler: async ({ itemId }, ctx) => {
            const item = await getItemOrThrow(ctx.user.id, itemId)
            const [tagMap, media, [list]] = await Promise.all([
                tagMapOf(ctx.user.id, [item.listId]),
                $getItemMedia(ctx.user.id, item.id),
                $getList(ctx.user.id, item.listId!),
            ])
            const mediaMap = new Map(media.map(m => [m.id, m]))
            return {
                item: {
                    id: item.id,
                    listId: item.listId,
                    listTitle: list?.title ?? null,
                    title: item.title,
                    description: item.description,
                    fav: item.fav,
                    trash: item.trash,
                    tags: tagsOf(item, tagMap),
                    posterUrl: fileUrl(ctx, item.listId, item.id, item.posterPath),
                    coverUrl: fileUrl(ctx, item.listId, item.id, item.coverPath),
                    badges: (item.header as ItemHeader | null)?.badges ?? [],
                    tabs: describeLayout(item, ctx, mediaMap),
                    images: media.map(m => ({
                        id: m.id,
                        title: m.title,
                        keywords: m.keywords,
                        url: fileUrl(ctx, item.listId, item.id, m.path),
                    })),
                    layout: item.layout,
                    createdAt: item.createdAt,
                    updatedAt: item.updatedAt,
                }
            }
        },
    },
    {
        name: 'create_item',
        title: 'Create item',
        description: 'Creates an item in a list. Tags can be ids or labels (new labels create tags). '
            + 'fields fill the item page (e.g. labelText Director/Year, rating, links); templateId starts from a template\'s layout. '
            + 'posterImageUrl / coverImageUrl are downloaded by the server.',
        inputSchema: {
            type: 'object',
            properties: {
                listId: id('List id'),
                title: { type: 'string', minLength: 1, maxLength: 500 },
                description: { type: 'string', maxLength: 20000 },
                fav: { type: 'boolean' },
                tags: tagsInput('Tag ids or labels'),
                fields: { type: 'array', items: fieldSchema, maxItems: 100 },
                templateId: id('Template id (list_templates), its layout & header are copied'),
                posterImageUrl: imageUrl('Public URL of the poster image (portrait)'),
                coverImageUrl: imageUrl('Public URL of the cover image (wide banner)'),
            },
            required: ['listId', 'title'],
        },
        annotations: { ...WRITE, openWorldHint: true },
        handler: async (args, ctx) => {
            const list = await getListOrThrow(ctx.user.id, args.listId)
            const fields = (args.fields ?? []).map(buildField)

            let layout: ItemLayoutTab[]
            let header: ItemHeader = { type: 'poster_inside', badges: [] }
            if (args.templateId) {
                const [template] = await $getItem(ctx.user.id, requireShortId(args.templateId, 'template'))
                if (!template?.isTemplate) throw new ToolError('Template not found')
                // template files (logos, images) live elsewhere, drop the references
                const copied = sanitizeLayout(template.layout ?? [], null, new Set())
                layout = fields.length ? appendFields(copied, fields) : copied.length ? copied : defaultLayout()
                const templateHeader = template.header as ItemHeader | null
                if (templateHeader?.type) header = {
                    type: templateHeader.type,
                    badges: (templateHeader.badges ?? []).map(({ logoPath: _, ...badge }) => badge),
                }
            } else {
                layout = defaultLayout(fields)
            }

            const itemId = $generateShortID()
            const dir = await $getDir(ctx.user.id, list.id, itemId, true)
            const [posterPath, coverPath] = await Promise.all([
                args.posterImageUrl ? $saveImageFromUrl(args.posterImageUrl, dir.item!, THUMBNAILS_OPTIONS.ITEM_POSTER) : null,
                args.coverImageUrl ? $saveImageFromUrl(args.coverImageUrl, dir.item!, THUMBNAILS_OPTIONS.ITEM_COVER) : null,
            ])

            const { ids: tagIds, created: newTags } = args.tags?.length
                ? await resolveTags(ctx.user.id, list.id, args.tags)
                : { ids: [], created: [] }

            const now = new Date()
            const [item] = await $createItems({
                id: itemId,
                userId: ctx.user.id,
                listId: list.id,
                title: args.title.trim(),
                description: args.description ?? null,
                fav: args.fav ?? false,
                tags: tagIds,
                layout,
                header,
                posterPath,
                coverPath,
                createdAt: now,
                updatedAt: now,
            })
            const tagMap = await tagMapOf(ctx.user.id, [list.id])
            return { item: serializeItemSummary(item, tagMap, ctx), newTags }
        },
    },
    {
        name: 'update_item',
        title: 'Update item',
        description: 'Updates an item. Only the given properties change. tags replaces all tags; addTags / removeTags edit them (ids or labels, new labels create tags). '
            + 'addFields appends fields to the first tab; layout replaces the whole layout (take it from get_item). '
            + 'posterImageUrl / coverImageUrl replace the images (downloaded by the server).',
        inputSchema: {
            type: 'object',
            properties: {
                itemId: id('Item id'),
                title: { type: 'string', minLength: 1, maxLength: 500 },
                description: { type: ['string', 'null'], maxLength: 20000 },
                fav: { type: 'boolean' },
                tags: tagsInput('Replaces all the tags'),
                addTags: tagsInput('Tags to add'),
                removeTags: tagsInput('Tags to remove'),
                addFields: { type: 'array', items: fieldSchema, maxItems: 100 },
                layout: { type: 'array', description: 'Full layout: [[{type, label}, [fields of column 1], [fields of column 2]], ...more tabs]' },
                posterImageUrl: imageUrl('Public URL of the new poster'),
                coverImageUrl: imageUrl('Public URL of the new cover'),
                removePoster: { type: 'boolean' },
                removeCover: { type: 'boolean' },
            },
            required: ['itemId'],
        },
        annotations: { ...WRITE, openWorldHint: true },
        handler: async (args, ctx) => {
            const item = await getItemOrThrow(ctx.user.id, args.itemId)
            const data: Partial<typeof itemsTable.$inferInsert> = { updatedAt: new Date() }
            let newTags: ReturnType<typeof serializeTag>[] = []

            if (args.title !== undefined) data.title = args.title.trim()
            if (args.description !== undefined) data.description = args.description
            if (args.fav !== undefined) data.fav = args.fav

            if (args.tags || args.addTags || args.removeTags) {
                let tagIds = args.tags ? [] : [...(item.tags ?? [])]
                const toAdd = [...(args.tags ?? []), ...(args.addTags ?? [])]
                if (toAdd.length) {
                    const resolved = await resolveTags(ctx.user.id, item.listId!, toAdd)
                    newTags = resolved.created
                    tagIds = [...new Set([...tagIds, ...resolved.ids])]
                }
                if (args.removeTags?.length) {
                    const listTags = await $getTags(ctx.user.id, item.listId!)
                    const remove = new Set((args.removeTags as string[]).map(value =>
                        listTags.find(t => t.id === value || t.label.toLowerCase() === value.trim().toLowerCase())?.id ?? value
                    ))
                    tagIds = tagIds.filter(id => !remove.has(id))
                }
                data.tags = tagIds
            }

            if (args.layout !== undefined) {
                const media = await $getItemMedia(ctx.user.id, item.id)
                data.layout = sanitizeLayout(args.layout, item.layout, new Set(media.map(m => m.id)))
            }
            if (args.addFields?.length)
                data.layout = appendFields(data.layout ?? item.layout, args.addFields.map(buildField))

            const needsDir = args.posterImageUrl || args.coverImageUrl || args.removePoster || args.removeCover
            if (needsDir) {
                const dir = await $getDir(ctx.user.id, item.listId!, item.id, true)
                if (args.posterImageUrl || args.removePoster) {
                    data.posterPath = args.posterImageUrl
                        ? await $saveImageFromUrl(args.posterImageUrl, dir.item!, THUMBNAILS_OPTIONS.ITEM_POSTER)
                        : null
                    if (item.posterPath) $deleteFile(THUMBNAILS_OPTIONS.ITEM_POSTER, dir.item!, item.posterPath)
                }
                if (args.coverImageUrl || args.removeCover) {
                    data.coverPath = args.coverImageUrl
                        ? await $saveImageFromUrl(args.coverImageUrl, dir.item!, THUMBNAILS_OPTIONS.ITEM_COVER)
                        : null
                    if (item.coverPath) $deleteFile(THUMBNAILS_OPTIONS.ITEM_COVER, dir.item!, item.coverPath)
                }
            }

            const [updated] = await $updateItems(ctx.user.id, item.id, data)
            const tagMap = await tagMapOf(ctx.user.id, [item.listId])
            return { item: serializeItemSummary(updated, tagMap, ctx), newTags }
        },
    },
    {
        name: 'trash_item',
        title: 'Move item to trash',
        description: 'Moves an item to the trash. It can be restored with restore_from_trash.',
        inputSchema: { type: 'object', properties: { itemId: id('Item id') }, required: ['itemId'] },
        annotations: { ...WRITE, idempotentHint: true },
        handler: async ({ itemId }, ctx) => {
            const item = await getItemOrThrow(ctx.user.id, itemId)
            await $updateItems(ctx.user.id, item.id, { trash: true, updatedAt: new Date() })
            return { trashed: { id: item.id, title: item.title } }
        },
    },
    {
        name: 'add_item_image',
        title: 'Add image to item',
        description: 'Downloads an image from a public URL into an item\'s gallery. If the item has no gallery field yet, one is added to its page (unless addGalleryField is false).',
        inputSchema: {
            type: 'object',
            properties: {
                itemId: id('Item id'),
                imageUrl: imageUrl('Public URL of the image'),
                title: { type: 'string', maxLength: 200 },
                keywords: { type: 'array', items: { type: 'string', maxLength: 100 }, maxItems: 50, description: 'Used by gallery filters' },
                addGalleryField: { type: 'boolean', default: true },
            },
            required: ['itemId', 'imageUrl'],
        },
        annotations: { ...WRITE, openWorldHint: true },
        handler: async ({ itemId, imageUrl, title, keywords, addGalleryField = true }, ctx) => {
            const item = await getItemOrThrow(ctx.user.id, itemId)
            const dir = await $getDir(ctx.user.id, item.listId!, item.id, true)
            const path = await $saveImageFromUrl(imageUrl, dir.item!, THUMBNAILS_OPTIONS.ITEM_MEDIA)
            const now = new Date()
            const [media] = await $createItemMedia({
                id: $generateLongID(),
                userId: ctx.user.id,
                itemId: item.id,
                path,
                title: title ?? null,
                keywords: keywords ?? [],
                type: 'image',
                createdAt: now,
                updatedAt: now,
            })
            const hasGallery = (item.layout ?? []).flat(2).some(f => (f as ItemField)?.type === 'gallery')
            if (addGalleryField && !hasGallery)
                await $updateItems(ctx.user.id, item.id, {
                    layout: appendFields(item.layout, [{ type: 'gallery' }]),
                    updatedAt: now,
                })
            return {
                image: { id: media.id, title: media.title, keywords: media.keywords, url: fileUrl(ctx, item.listId, item.id, media.path) },
                galleryFieldAdded: addGalleryField && !hasGallery,
            }
        },
    },
    {
        name: 'update_item_image',
        title: 'Update item image',
        description: 'Changes the title or keywords of an item\'s gallery image.',
        inputSchema: {
            type: 'object',
            properties: {
                imageId: id('Image id (from get_item images)'),
                title: { type: ['string', 'null'], maxLength: 200 },
                keywords: { type: 'array', items: { type: 'string', maxLength: 100 }, maxItems: 50 },
            },
            required: ['imageId'],
        },
        annotations: { ...WRITE, idempotentHint: true },
        handler: async ({ imageId, title, keywords }, ctx) => {
            const [media] = await $getItemMediaById(ctx.user.id, requireLongId(imageId, 'image'))
            if (!media) throw new ToolError('Image not found')
            const [updated] = await $updateItemMedia(ctx.user.id, media.id, {
                ...(title !== undefined ? { title } : {}),
                ...(keywords !== undefined ? { keywords } : {}),
                updatedAt: new Date(),
            })
            return { image: { id: updated.id, title: updated.title, keywords: updated.keywords } }
        },
    },
    {
        name: 'delete_item_image',
        title: 'Delete item image',
        description: 'Permanently deletes an image from an item\'s gallery (the file is removed, this cannot be undone).',
        inputSchema: { type: 'object', properties: { imageId: id('Image id (from get_item images)') }, required: ['imageId'] },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        handler: async ({ imageId }, ctx) => {
            const [media] = await $getItemMediaById(ctx.user.id, requireLongId(imageId, 'image'))
            if (!media) throw new ToolError('Image not found')
            const [item] = await $getItem(ctx.user.id, media.itemId!)
            if (item) {
                const dir = await $getDir(ctx.user.id, item.listId!, item.id)
                $deleteFile(THUMBNAILS_OPTIONS.ITEM_MEDIA, dir.item!, media.path)
            }
            await $deleteItemMedia(ctx.user.id, media.id)
            return { deleted: { id: media.id } }
        },
    },
    {
        name: 'view_image',
        title: 'View image',
        description: 'Returns an image so you can look at it: an item\'s poster or cover (itemId + kind), a gallery image (imageId), or a list cover (listId).',
        inputSchema: {
            type: 'object',
            properties: {
                itemId: id('Item id'),
                kind: { type: 'string', enum: ['poster', 'cover'], default: 'poster' },
                imageId: id('Gallery image id'),
                listId: id('List id, for the list cover'),
            },
        },
        annotations: READ,
        handler: async ({ itemId, kind = 'poster', imageId, listId }, ctx) => {
            let dir: string, fileName: string | null, caption: string
            if (imageId) {
                const [media] = await $getItemMediaById(ctx.user.id, requireLongId(imageId, 'image'))
                if (!media) throw new ToolError('Image not found')
                const [item] = await $getItem(ctx.user.id, media.itemId!)
                if (!item) throw new ToolError('Image not found')
                dir = (await $getDir(ctx.user.id, item.listId!, item.id)).item!
                fileName = media.path
                caption = `Image ${media.title ? `"${media.title}" ` : ''}of "${item.title}"`
            } else if (itemId) {
                const item = await getItemOrThrow(ctx.user.id, itemId)
                dir = (await $getDir(ctx.user.id, item.listId!, item.id)).item!
                fileName = kind === 'cover' ? item.coverPath : item.posterPath
                caption = `${kind === 'cover' ? 'Cover' : 'Poster'} of "${item.title}"`
            } else if (listId) {
                const list = await getListOrThrow(ctx.user.id, listId)
                dir = (await $getDir(ctx.user.id, list.id)).list
                fileName = list.coverPath
                caption = `Cover of the list "${list.title}"`
            } else {
                throw new ToolError('Pass itemId, imageId or listId')
            }
            if (!fileName) throw new ToolError(`${caption.split(' of ')[0]} not set`)
            return { content: [await $imageContent(dir, fileName), { type: 'text', text: caption }] }
        },
    },
    {
        name: 'list_tags',
        title: 'List tags',
        description: 'Lists the tags of a list.',
        inputSchema: { type: 'object', properties: { listId: id('List id') }, required: ['listId'] },
        annotations: READ,
        handler: async ({ listId }, ctx) => {
            const list = await getListOrThrow(ctx.user.id, listId)
            return { tags: (await $getTags(ctx.user.id, list.id)).map(serializeTag) }
        },
    },
    {
        name: 'create_tag',
        title: 'Create tag',
        description: 'Creates a tag in a list. groupName groups tags (e.g. "Genre"); color makes it show as a colored badge on items.',
        inputSchema: {
            type: 'object',
            properties: {
                listId: id('List id'),
                label: { type: 'string', minLength: 1, maxLength: 100 },
                description: { type: 'string', maxLength: 2000 },
                groupName: { type: 'string', maxLength: 100 },
                color: { type: 'string', enum: [...TAG_COLORS] },
            },
            required: ['listId', 'label'],
        },
        annotations: WRITE,
        handler: async ({ listId, label, description, groupName, color }, ctx) => {
            const list = await getListOrThrow(ctx.user.id, listId)
            const existing = (await $getTags(ctx.user.id, list.id)).find(t => t.label.toLowerCase() === label.trim().toLowerCase())
            if (existing) throw new ToolError(`A tag "${existing.label}" already exists (${existing.id})`)
            const now = new Date()
            const [tag] = await $createTags({
                id: $generateLongID(),
                userId: ctx.user.id,
                listId: list.id,
                label: label.trim(),
                description: description ?? null,
                groupName: groupName ?? null,
                badgeable: color ?? '',
                createdAt: now,
                updatedAt: now,
            })
            return { tag: serializeTag(tag) }
        },
    },
    {
        name: 'update_tag',
        title: 'Update tag',
        description: 'Updates a tag. Pass null to clear description, groupName or color.',
        inputSchema: {
            type: 'object',
            properties: {
                tagId: id('Tag id'),
                label: { type: 'string', minLength: 1, maxLength: 100 },
                description: { type: ['string', 'null'], maxLength: 2000 },
                groupName: { type: ['string', 'null'], maxLength: 100 },
                color: { oneOf: [{ type: 'string', enum: [...TAG_COLORS] }, { type: 'null' }] },
            },
            required: ['tagId'],
        },
        annotations: { ...WRITE, idempotentHint: true },
        handler: async ({ tagId, label, description, groupName, color }, ctx) => {
            const [tag] = await $getTag(ctx.user.id, requireLongId(tagId, 'tag'))
            if (!tag) throw new ToolError('Tag not found')
            const [updated] = await $updateTag(ctx.user.id, tag.id, {
                ...(label !== undefined ? { label: label.trim() } : {}),
                ...(description !== undefined ? { description } : {}),
                ...(groupName !== undefined ? { groupName } : {}),
                ...(color !== undefined ? { badgeable: color ?? '' } : {}),
                updatedAt: new Date(),
            })
            return { tag: serializeTag(updated) }
        },
    },
    {
        name: 'delete_tag',
        title: 'Delete tag',
        description: 'Permanently deletes a tag and removes it from the items of its list.',
        inputSchema: { type: 'object', properties: { tagId: id('Tag id') }, required: ['tagId'] },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
        handler: async ({ tagId }, ctx) => {
            const [tag] = await $getTag(ctx.user.id, requireLongId(tagId, 'tag'))
            if (!tag) throw new ToolError('Tag not found')
            const tagged = (await $getItems(ctx.user.id, tag.listId)).filter(i => i.tags?.includes(tag.id))
            for (const item of tagged)
                await $updateItems(ctx.user.id, item.id, { tags: item.tags!.filter(id => id !== tag.id), updatedAt: new Date() })
            await $deleteTags(ctx.user.id, tag.id)
            return { deleted: serializeTag(tag), itemsUpdated: tagged.length }
        },
    },
    {
        name: 'list_templates',
        title: 'List templates',
        description: 'Lists the user\'s item templates (reusable layouts), use their id as templateId in create_item.',
        inputSchema: { type: 'object', properties: {} },
        annotations: READ,
        handler: async (_, ctx) => ({
            templates: (await $getItems(ctx.user.id, null, false, true)).map(t => ({
                id: t.id,
                title: t.title,
                description: t.description,
                tabs: (t.layout ?? []).map(tab => (tab[0] as ItemLayoutHeader)?.label),
            })),
        }),
    },
    {
        name: 'list_trash',
        title: 'List trash',
        description: 'Lists the lists and items in the trash.',
        inputSchema: { type: 'object', properties: {} },
        annotations: READ,
        handler: async (_, ctx) => {
            const [lists, items] = await Promise.all([
                $getLists(ctx.user.id, true),
                $getItems(ctx.user.id, null, true),
            ])
            return {
                lists: lists.map(l => ({ id: l.id, title: l.title, trashedAt: l.updatedAt })),
                items: items.map(i => ({ id: i.id, listId: i.listId, title: i.title, trashedAt: i.updatedAt })),
            }
        },
    },
    {
        name: 'restore_from_trash',
        title: 'Restore from trash',
        description: 'Restores lists and/or items from the trash.',
        inputSchema: {
            type: 'object',
            properties: {
                listIds: { type: 'array', items: { type: 'string' }, maxItems: 100 },
                itemIds: { type: 'array', items: { type: 'string' }, maxItems: 100 },
            },
        },
        annotations: { ...WRITE, idempotentHint: true },
        handler: async ({ listIds = [], itemIds = [] }, ctx) => {
            if (!listIds.length && !itemIds.length) throw new ToolError('Pass listIds and/or itemIds')
            listIds.forEach((id: unknown) => requireShortId(id, 'list'))
            itemIds.forEach((id: unknown) => requireShortId(id, 'item'))

            const trashedLists = new Set((await $getLists(ctx.user.id, true)).map(l => l.id))
            const trashedItems = new Set((await $getItems(ctx.user.id, null, true)).map(i => i.id))
            const missing = [...listIds.filter((id: string) => !trashedLists.has(id)), ...itemIds.filter((id: string) => !trashedItems.has(id))]
            if (missing.length) throw new ToolError(`Not in the trash: ${missing.join(', ')}`)

            const updatedAt = new Date()
            const lists = listIds.length ? await $updateLists(ctx.user.id, listIds, { trash: false, updatedAt }) : []
            const items = itemIds.length ? await $updateItems(ctx.user.id, itemIds, { trash: false, updatedAt }) : []
            return {
                restored: {
                    lists: lists.map(l => ({ id: l.id, title: l.title })),
                    items: items.map(i => ({ id: i.id, title: i.title })),
                }
            }
        },
    },
]
