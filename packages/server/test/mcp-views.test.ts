// Saved views through the MCP (list_views, create_view, update_view) and the query tool's groups
// and nested filters; what agents save is what the app's view loader opens (via a synced replica).
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it } from 'vitest'
import { builtinTypeId, createBuiltinTypes, newObject, newType, runQuery, type ObjectType } from '@vasta/core'
import { NodeMediaStore } from '@vasta/core/media-node'
import { NodeStore } from '@vasta/core/node'
import { pinnedView, resolveView, viewItem } from '../../web/src/lib/view-pins.ts'
import { createApp } from '../src/app.ts'
import { CaptureService } from '../src/capture.ts'
import { ChangeFeed, type ChangeEvent } from '../src/events.ts'
import { Device, asUser, now } from './helpers.ts'

const AT = '2026-10-19T15:00:00.000Z'

async function setup() {
  const store = new NodeStore(':memory:')
  store.putSpace({ id: 's', name: 'Notes', sidebar: [], createdAt: AT })
  for (const type of createBuiltinTypes('s', AT)) store.putType(type)
  const book: ObjectType = {
    ...newType('s', { name: 'Book', pluralName: 'Books' }, 'book', AT),
    properties: [
      { id: 'body', kind: 'rich-text', name: 'Notes' },
      { id: 'author', kind: 'relation', name: 'Author', targetTypeIds: [], multiple: false },
      { id: 'rating', kind: 'number', name: 'Rating' },
      { id: 'genre', kind: 'select', name: 'Genre', multiple: false, options: [{ id: 'g1', label: 'Sci-fi' }, { id: 'g2', label: 'Fantasy' }] },
      { id: 'started', kind: 'date', name: 'Started' },
      { id: 'read', kind: 'checkbox', name: 'Read' },
    ],
  }
  store.putType(book)
  for (const [id, title, genre, rating] of [['dune', 'Dune', 'g1', 5], ['hobbit', 'The Hobbit', 'g2', 4], ['foundation', 'Foundation', 'g1', 3], ['blank', 'Untitled', undefined, 1]] as const) {
    store.putObject(newObject(book, { title, props: { rating: { kind: 'number', value: rating }, ...(genre ? { genre: { kind: 'select', value: [genre] } } : {}) } }, id, AT))
  }
  const media = new NodeMediaStore(mkdtempSync(path.join(tmpdir(), 'vasta-mcp-views-')))
  const feed = new ChangeFeed()
  const events: ChangeEvent[] = []
  feed.subscribe((e) => events.push(e))
  const capture = new CaptureService({ store, media, feed, now: () => AT, timeZone: 'UTC' })
  const app = createApp({ store, media, feed, capture, now: () => AT, webUrl: 'https://notes.example' })
  const arie = asUser(app, store, { username: 'arie', spaces: ['s'] })
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://vasta.test/mcp'), {
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers)
        headers.set('authorization', `Bearer ${arie.secret}`)
        return app.request(url.toString(), { ...init, headers })
      },
    })
  )
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    if (result.isError) throw new Error(result.content[0]!.text)
    return JSON.parse(result.content[0]!.text)
  }
  return { store, app, arie, events, call }
}

const titles = (objects: { title: string }[]) => objects.map((o) => o.title)

describe('views through the MCP', () => {
  it('creates, lists and changes a type’s views with fields by name', async () => {
    const { store, events, call } = await setup()
    const made = await call('create_view', {
      type: 'Book',
      name: 'Good sci-fi',
      layout: 'table',
      where: [{ field: 'Genre', operator: 'is', value: 'Sci-fi' }, { match: 'any', where: [{ field: 'Rating', operator: 'gte', value: 4 }, { field: 'Started', operator: 'after', value: 'today-30' }] }],
      sort: [{ field: 'Rating', direction: 'desc' }],
      groupBy: 'Genre',
      columns: [{ field: 'Rating', width: 90 }, { field: 'title', width: 300 }, { field: 'Genre' }],
      wrap: true,
    })
    expect(made).toEqual({
      id: expect.any(String),
      name: 'Good sci-fi',
      layout: 'table',
      match: 'all',
      where: [{ field: 'Genre', operator: 'is', value: 'Sci-fi' }, { match: 'any', where: [{ field: 'Rating', operator: 'gte', value: 4 }, { field: 'Started', operator: 'after', value: 'today-30' }] }],
      sort: [{ field: 'Rating', direction: 'desc' }],
      groupBy: 'Genre',
      columns: [{ field: 'title', width: 300 }, { field: 'Rating', width: 90 }, { field: 'Genre' }],
      wrap: true,
    })
    // Stored as the app keeps views: ids, the variable for "today", every other column hidden.
    const view = store.getType('book')!.views.find((v) => v.id === made.id)!
    expect(view.filter!.items[0]).toEqual({ kind: 'filter', field: 'genre', operator: 'is', value: { kind: 'literal', value: ['g1'] } })
    expect(view.filter!.items[1]).toMatchObject({ kind: 'group', operator: 'or', items: [{}, { value: { kind: 'variable', name: 'today', offsetDays: -30 } }] })
    expect(view.table!.columns.slice(3)).toContainEqual({ field: 'updatedAt', hidden: true })
    expect(events).toContainEqual({ kind: 'type', id: 'book', spaceId: 's' })

    const board = await call('update_view', { type: 'Book', view: 'good sci-fi', name: 'Board', layout: 'kanban', sort: [{ field: 'manual' }], cards: { fields: ['Rating', 'tags'], cover: true, size: 'lg', preview: true }, swimlanes: 'Author' })
    expect(board).toMatchObject({ name: 'Board', layout: 'kanban', groupBy: 'Genre', sort: [{ field: 'manual' }], cards: { fields: ['Rating', 'tags'], cover: true, size: 'lg' }, swimlanes: 'Author' })
    // The card preview's default on a board is left out, as the app saves it.
    expect(store.getType('book')!.views[1]!.board).toEqual({ cardFields: ['rating', 'tags'], cardCover: true, cardSize: 'lg', swimlanes: 'author' })
    expect((await call('list_views', { type: 'Books' })).map((v: { name: string }) => v.name)).toEqual(['All', 'Board'])
    const cleared = await call('update_view', { type: 'Book', view: made.id, where: [], groupBy: null, cards: null, swimlanes: null })
    expect(cleared).toEqual({ id: made.id, name: 'Board', layout: 'kanban', sort: [{ field: 'manual', direction: 'asc' }], columns: expect.any(Array), wrap: true })
  })

  it('refuses what the app could not show, saying why', async () => {
    const { store, call } = await setup()
    const refused = async (args: Record<string, unknown>, message: string) => {
      await expect(call('create_view', { type: 'Book', name: 'X', ...args })).rejects.toThrow(message)
      expect(store.getType('book')!.views.map((v) => v.name)).toEqual(['All'])
    }
    await refused({ where: [{ field: 'Pages', operator: 'is', value: 3 }] }, 'unknown field "Pages"')
    await refused({ where: [{ field: 'Rating', operator: 'contains', value: 3 }] }, 'Rating: "contains" does not apply to it (is, is-not, gt, gte, lt, lte, is-empty, is-not-empty)')
    await refused({ where: [{ field: 'Genre', operator: 'is', value: 'Horror' }] }, 'Genre has no option "Horror" (Sci-fi, Fantasy)')
    await refused({ where: [{ field: 'Rating', operator: 'gt', value: 'lots' }] }, 'give a number')
    await refused({ where: [{ field: 'Rating', operator: 'gt' }] }, 'give a value')
    await refused({ where: [{ field: 'Started', operator: 'before', value: 'someday' }] }, 'give a date')
    await refused({ where: [{ field: 'Author', operator: 'is', value: 'Nobody' }] }, 'no object "Nobody"')
    await refused({ where: [{ field: 'tags', operator: 'contains', value: 'nope' }] }, 'no tag "nope"')
    await refused({ where: [{ field: 'Notes', operator: 'contains', value: 'x' }] }, 'rich text')
    await refused({ where: [{ match: 'any', where: [{ match: 'all', where: [{ match: 'any', where: [] }] }] }] }, 'Invalid')
    await refused({ sort: [{ field: 'Read' }] }, 'cannot sort by Read')
    await refused({ sort: [{ field: 'manual' }] }, 'only a board')
    await refused({ groupBy: 'Rating' }, 'cannot group by Rating')
    await refused({ groupBy: 'Author.title' }, 'only filters reach through relations')
    await refused({ columns: [{ field: 'Rating' }] }, 'columns are for the table layout')
    await refused({ layout: 'table', columns: [{ field: 'Notes' }] }, 'a table has no column Notes')
    await refused({ layout: 'table', columns: [{ field: 'Rating' }, { field: 'rating' }] }, 'listed twice')
    await refused({ layout: 'table', columns: [{ field: 'Rating', width: 5 }] }, '64 to 2000')
    await refused({ cards: { cover: true } }, 'cards are for the board, gallery, grid and wall layouts, not list')
    await refused({ layout: 'kanban', groupBy: 'Genre', cards: { fields: ['Genre'] } }, 'it is what the columns are')
    await refused({ layout: 'gallery', cards: { fields: ['Notes'] } }, 'cards cannot show Notes')
    await refused({ layout: 'calendar' }, 'Invalid')
    await refused({ layout: 'embed' }, 'Invalid')
    await refused({ swimlanes: 'Genre' }, 'swimlanes are rows of a board')
    await refused({ name: ' ' }, 'a view needs a name')
    await expect(call('create_view', { name: 'X' })).rejects.toThrow()
    await expect(call('create_view', { type: 'Book', name: 'all' })).rejects.toThrow('already has a view "all"')
    await expect(call('update_view', { type: 'Book', view: 'Nope' })).rejects.toThrow('has no view "Nope" (All)')
    await expect(call('update_view', { type: 'Book' })).rejects.toThrow('give the view to change')
    await expect(call('list_views', { type: 'Book', query: 'x' })).rejects.toThrow('give either "type"')
  })

  it('changes a Query object’s view, which can group by type', async () => {
    const { store, call } = await setup()
    const queryType = store.getType(builtinTypeId('s', 'query'))!
    store.putObject({ ...newObject(queryType, { title: 'Reading' }, 'q', AT), query: { typeIds: ['book'] } })
    expect(await call('list_views', { query: 'reading' })).toEqual([{ id: 'q', name: 'Reading', layout: 'list', query: true, types: ['Book'] }])
    const changed = await call('update_view', { query: 'q', layout: 'gallery', where: [{ field: 'Rating', operator: 'gte', value: 4 }], groupBy: 'Genre', cards: { fit: true } })
    expect(changed).toMatchObject({ id: 'q', layout: 'gallery', where: [{ field: 'Rating', operator: 'gte', value: 4 }], groupBy: 'Genre', cards: { fit: true } })
    expect(store.getObject('q')!.query).toMatchObject({ typeIds: ['book'], layout: 'gallery', groupBy: [{ field: 'genre' }], cards: { gallery: { cardFit: true } } })
    expect(store.getObject('q')!.updatedVia).toBe('test')
    await expect(call('create_view', { query: 'q', name: 'More' })).rejects.toThrow('Invalid')
    await expect(call('list_views', { query: 'Nothing' })).rejects.toThrow('no query "Nothing"')
  })

  it('reads but does not change views in a read-only space, and hides hidden spaces', async () => {
    const { store, call } = await setup()
    store.putSpace({ ...store.getSpace('s')!, agents: { readOnly: true } })
    expect((await call('list_views', { type: 'Book' })).map((v: { name: string }) => v.name)).toEqual(['All'])
    await expect(call('create_view', { type: 'Book', name: 'Other' })).rejects.toThrow('read-only for agents')
    await expect(call('update_view', { type: 'Book', view: 'All', layout: 'grid' })).rejects.toThrow('read-only for agents')
    expect(store.getType('book')!.views).toEqual([{ id: 'book:all', name: 'All', layout: 'list' }])
    store.putSpace({ ...store.getSpace('s')!, agents: { hidden: true } })
    await expect(call('list_views', { type: 'Book', space: 'Notes' })).rejects.toThrow('unknown space')
  })

  it('round-trips with the app: a replica opens what an agent saved, and agents read what the app saved', async () => {
    const { store, arie, call } = await setup()
    const made = await call('create_view', { type: 'Book', name: 'Top', layout: 'grid', where: [{ field: 'Rating', operator: 'gte', value: 4 }], sort: [{ field: 'title', direction: 'asc' }], cards: { labels: true } })
    const phone = new Device('phone', arie.request)
    await phone.sync.sync()
    const type = phone.store.getType('book')!
    // The view loader of the type page and of pins in the sidebar.
    expect(resolveView(type, made.id)).toBe(made.id)
    const { view } = pinnedView(new Map([[type.id, type]]), viewItem(type.id, made.id))!
    expect(view).toMatchObject({ name: 'Top', layout: 'grid', cards: { grid: { cardLabels: true } } })
    const context = { types: new Map([[type.id, type]]), today: '2026-10-19', timeZone: 'UTC' }
    expect(titles(runQuery(phone.store.listObjects(type.id), view, context))).toEqual(['Dune', 'The Hobbit'])

    // The app changes it (as TypePage saves a view: the whole type), and the agent sees that.
    phone.store.saveType({ ...type, views: type.views.map((v) => (v.id === made.id ? { ...v, layout: 'kanban', groupBy: [{ field: 'genre' }] } : v)) }, now())
    await phone.sync.sync()
    expect(store.getType('book')!.views[1]).toMatchObject({ layout: 'kanban' })
    expect((await call('list_views', { type: 'Book' }))[1]).toMatchObject({ layout: 'kanban', groupBy: 'Genre', sort: [{ field: 'title', direction: 'asc' }] })
  })
})

describe('query tool: groups and nested filters', () => {
  it('nests and/or groups and groups the results', async () => {
    const { call } = await setup()
    const nested = await call('query', { types: ['Book'], where: [{ field: 'Rating', operator: 'gte', value: 3 }, { match: 'any', where: [{ field: 'Genre', operator: 'is', value: 'Fantasy' }, { field: 'title', operator: 'starts-with', value: 'Dun' }] }], sort: [{ field: 'title' }] })
    expect(titles(nested.objects)).toEqual(['Dune', 'The Hobbit'])
    const grouped = await call('query', { types: ['Book'], groupBy: 'Genre', sort: [{ field: 'Rating', direction: 'desc' }], limit: 1 })
    expect(grouped.total).toBe(4)
    expect(grouped.groups.map((g: { value: string | null; count: number; objects: { title: string }[] }) => [g.value, g.count, titles(g.objects)])).toEqual([
      ['Sci-fi', 2, ['Dune']],
      ['Fantasy', 1, ['The Hobbit']],
      [null, 1, ['Untitled']],
    ])
    await expect(call('query', { types: ['Book'], groupBy: 'Notes' })).rejects.toThrow('cannot be grouped')
  })

  it('gives the fields asked for with each grouped object, and pages only lists without groups', async () => {
    const { call } = await setup()
    const grouped = await call('query', { types: ['Book'], groupBy: 'Genre', sort: [{ field: 'Rating', direction: 'desc' }], fields: ['Rating'] })
    expect(grouped.groups.map((g: { value: string | null; objects: { title: string; properties?: Record<string, unknown> }[] }) => [g.value, g.objects.map((o) => [o.title, o.properties?.Rating])])).toEqual([
      ['Sci-fi', [['Dune', 5], ['Foundation', 3]]],
      ['Fantasy', [['The Hobbit', 4]]],
      [null, [['Untitled', 1]]],
    ])
    await expect(call('query', { types: ['Book'], groupBy: 'Genre', fields: ['Nope'] })).rejects.toThrow('unknown field "Nope"')
    await expect(call('query', { types: ['Book'], groupBy: 'Genre', offset: 1 })).rejects.toThrow('offset pages results without groupBy')
  })
})

// A view the user saved in the app: Books by Herbert, tagged Secret or Work.
async function hiddenTargets() {
  const ctx = await setup()
  const { store } = ctx
  const tagType = store.getType(builtinTypeId('s', 'tag'))!
  const pageType = store.getType(builtinTypeId('s', 'page'))!
  store.putObject(newObject(tagType, { title: 'Secret' }, 'secret', AT))
  store.putObject(newObject(tagType, { title: 'Work' }, 'work', AT))
  store.putObject({ ...newObject(pageType, { title: 'Frank Herbert' }, 'herbert', AT), tagIds: ['secret'] })
  store.putObject(newObject(pageType, { title: 'Tolkien' }, 'tolkien', AT))
  const book = store.getType('book')!
  const filter = {
    kind: 'group' as const,
    operator: 'and' as const,
    items: [
      { kind: 'filter' as const, field: 'author', operator: 'is' as const, value: { kind: 'literal' as const, value: ['herbert'] } },
      { kind: 'group' as const, operator: 'or' as const, items: [{ kind: 'filter' as const, field: 'tags', operator: 'contains' as const, value: { kind: 'literal' as const, value: ['secret', 'work'] } }] },
      { kind: 'filter' as const, field: 'rating', operator: 'gte' as const, value: { kind: 'literal' as const, value: 3 } },
    ],
  }
  store.putType({ ...book, views: [...book.views, { id: 'v', name: 'By author', layout: 'list', filter }] })
  store.putSpace({ ...store.getSpace('s')!, agents: { hiddenTagIds: ['secret'] } })
  return { ...ctx, filter }
}

describe('views and groups name nothing hidden from agents', () => {
  it('list_views redacts filter values hidden from agents, without their ids', async () => {
    const { call } = await hiddenTargets()
    const view = (await call('list_views', { type: 'Book' }))[1]
    expect(view.where).toEqual([
      { field: 'Author', operator: 'is', value: '(hidden)' },
      { match: 'any', where: [{ field: 'tags', operator: 'contains', value: ['(hidden)', 'Work'] }] },
      { field: 'Rating', operator: 'gte', value: 3 },
    ])
    expect(JSON.stringify(view)).not.toMatch(/herbert|secret/i)
  })

  it('update_view keeps a redacted condition sent back as listed, and refuses to change or drop it', async () => {
    const { store, call, filter } = await hiddenTargets()
    const stored = () => store.getType('book')!.views.find((v) => v.id === 'v')!.filter
    const listed = (await call('list_views', { type: 'Book' }))[1]
    // Sent back as listed, with another condition changed and a layout: the hidden values stay.
    const where = structuredClone(listed.where)
    where[2] = { field: 'Rating', operator: 'gte', value: 4 }
    await call('update_view', { type: 'Book', view: 'v', layout: 'grid', where })
    expect(stored()!.items.slice(0, 2)).toEqual(filter.items.slice(0, 2))
    expect(stored()!.items[2]).toMatchObject({ value: { kind: 'literal', value: 4 } })
    // Changing a redacted condition, dropping one or clearing the filter is refused.
    const before = structuredClone(stored())
    const refused = async (w: unknown[], message: string) => {
      await expect(call('update_view', { type: 'Book', view: 'v', where: w })).rejects.toThrow(message)
      expect(stored()).toEqual(before)
    }
    await refused([where[0], where[2]], 'hidden from agents')
    await refused([{ field: 'Author', operator: 'is-not', value: '(hidden)' }, where[1], where[2]], 'hidden from agents')
    await refused([where[0], { match: 'any', where: [{ field: 'tags', operator: 'contains', value: '(hidden)' }] }, where[2]], 'hidden from agents')
    await refused([], 'hidden from agents')
    // A new view cannot name a hidden value either.
    await expect(call('create_view', { type: 'Book', name: 'X', where: [{ field: 'Author', operator: 'is', value: '(hidden)' }] })).rejects.toThrow('no object "(hidden)"')
  })

  it('list_views redacts trashed targets and targets in spaces the user is not in', async () => {
    const { store, call } = await hiddenTargets()
    store.putSpace({ id: 'other', name: 'Other', sidebar: [], createdAt: AT })
    for (const type of createBuiltinTypes('other', AT)) store.putType(type)
    store.putObject(newObject(store.getType(builtinTypeId('other', 'page'))!, { title: 'Elsewhere' }, 'elsewhere', AT))
    store.putObject({ ...store.getObject('tolkien')!, deletedAt: AT })
    const book = store.getType('book')!
    const filter = { kind: 'group' as const, operator: 'and' as const, items: [{ kind: 'filter' as const, field: 'author', operator: 'is' as const, value: { kind: 'literal' as const, value: ['tolkien', 'elsewhere'] } }] }
    store.putType({ ...book, views: [...book.views, { id: 'w', name: 'Gone', layout: 'list', filter }] })
    const view = (await call('list_views', { type: 'Book' })).find((v: { id: string }) => v.id === 'w')
    expect(view.where).toEqual([{ field: 'Author', operator: 'is', value: ['(hidden)', '(hidden)'] }])
  })

  it('query groups objects whose related object is hidden under no value', async () => {
    const { store, call } = await hiddenTargets()
    store.putObject({ ...store.getObject('dune')!, props: { ...store.getObject('dune')!.props, author: { kind: 'relation', value: ['herbert'] } } })
    store.putObject({ ...store.getObject('hobbit')!, props: { ...store.getObject('hobbit')!.props, author: { kind: 'relation', value: ['tolkien'] } } })
    const grouped = await call('query', { types: ['Book'], groupBy: 'Author', sort: [{ field: 'title' }] })
    expect(grouped.groups.map((g: { value: string | null; objects: { title: string }[] }) => [g.value, titles(g.objects)])).toEqual([
      ['Tolkien', ['The Hobbit']],
      [null, ['Dune', 'Foundation', 'Untitled']],
    ])
    expect(JSON.stringify(grouped)).not.toContain('Herbert')
  })

  it('query groups objects whose related object is trashed or in a space the user is not in under no value', async () => {
    const { store, call } = await hiddenTargets()
    store.putSpace({ id: 'other', name: 'Other', sidebar: [], createdAt: AT })
    for (const type of createBuiltinTypes('other', AT)) store.putType(type)
    store.putObject(newObject(store.getType(builtinTypeId('other', 'page'))!, { title: 'Elsewhere' }, 'elsewhere', AT))
    store.putObject({ ...store.getObject('tolkien')!, deletedAt: AT })
    store.putObject({ ...store.getObject('dune')!, props: { ...store.getObject('dune')!.props, author: { kind: 'relation', value: ['elsewhere'] } } })
    store.putObject({ ...store.getObject('hobbit')!, props: { ...store.getObject('hobbit')!.props, author: { kind: 'relation', value: ['tolkien'] } } })
    const grouped = await call('query', { types: ['Book'], groupBy: 'Author' })
    expect(grouped.groups.map((g: { value: string | null }) => g.value)).toEqual([null])
  })
})

describe('view filters offer what the app’s filter editor offers', () => {
  it('a relation to any type reaches only built-in fields in a view, as the filter menu does', async () => {
    const { store, call } = await setup()
    await expect(call('create_view', { type: 'Book', name: 'X', where: [{ field: 'Author.Rating', operator: 'gte', value: 3 }] })).rejects.toThrow('unknown field "Author.Rating"')
    expect(store.getType('book')!.views.map((v) => v.name)).toEqual(['All'])
    expect(await call('create_view', { type: 'Book', name: 'Y', where: [{ field: 'Author.title', operator: 'contains', value: 'Herb' }] })).toMatchObject({ where: [{ field: 'Author.title', operator: 'contains', value: 'Herb' }] })
    // The query tool still reaches every type's fields through such a relation.
    expect((await call('query', { types: ['Book'], where: [{ field: 'Author.Rating', operator: 'gte', value: 3 }] })).total).toBe(0)
  })
})

describe('round 2: structure, variables, formulas and host', () => {
  it('keeps the all/any of every group around a redacted condition, and where it sits', async () => {
    const { store, call, filter } = await hiddenTargets()
    const stored = () => store.getType('book')!.views.find((v) => v.id === 'v')!.filter
    const listed = (await call('list_views', { type: 'Book' }))[1]
    const refused = async (args: Record<string, unknown>) => {
      await expect(call('update_view', { type: 'Book', view: 'v', ...args })).rejects.toThrow('hidden from agents')
      expect(stored()).toEqual(filter)
    }
    await refused({ match: 'any' })
    await refused({ where: listed.where, match: 'any' })
    const where = structuredClone(listed.where)
    await refused({ where: [where[0], { ...where[1], match: 'all' }, where[2]] })
    await refused({ where: [{ match: 'all', where: [where[0]] }, where[1], where[2]] })
    await refused({ where: [where[1], where[0], where[2]] })
    // Visible conditions around them can still move and change; the same match is accepted.
    await call('update_view', { type: 'Book', view: 'v', match: 'all', where: [where[0], where[1], { field: 'Rating', operator: 'gte', value: 2 }, { field: 'title', operator: 'contains', value: 'u' }] })
    expect(stored()!.items.slice(0, 2)).toEqual(filter.items.slice(0, 2))
    expect(stored()!.items).toHaveLength(4)
  })

  it('lists and keeps every filter variable the app saves', async () => {
    const { store, call } = await setup()
    for (const type of createBuiltinTypes('s', AT, ['sprint'])) store.putType(type)
    const book = store.getType('book')!
    store.putType({ ...book, properties: [...book.properties, { id: 'sprint', kind: 'relation', name: 'Sprint', targetTypeIds: [builtinTypeId('s', 'sprint')], multiple: false }] })
    const v = (name: 'parent' | 'today' | 'me' | 'current-sprint', extra = {}) => ({ kind: 'variable' as const, name, ...extra })
    const items = [
      { kind: 'filter' as const, field: 'started', operator: 'after' as const, value: v('parent', { field: 'createdAt' }) },
      { kind: 'filter' as const, field: 'author', operator: 'is' as const, value: v('parent') },
      { kind: 'filter' as const, field: 'sprint', operator: 'contains' as const, value: v('current-sprint') },
      { kind: 'filter' as const, field: 'createdBy', operator: 'contains' as const, value: v('me') },
      { kind: 'filter' as const, field: 'updatedAt', operator: 'after' as const, value: v('today', { offsetDays: -7 }) },
    ]
    const filter = { kind: 'group' as const, operator: 'and' as const, items }
    const fresh = store.getType('book')!
    store.putType({ ...fresh, views: [...fresh.views, { id: 'vars', name: 'Vars', layout: 'list', filter }] })
    const listed = (await call('list_views', { type: 'Book' }))[1]
    expect(listed.where).toEqual([
      { field: 'Started', operator: 'after', value: 'parent.createdAt' },
      { field: 'Author', operator: 'is', value: 'parent' },
      { field: 'Sprint', operator: 'contains', value: 'current-sprint' },
      { field: 'createdBy', operator: 'contains', value: 'me' },
      { field: 'updatedAt', operator: 'after', value: 'today-7' },
    ])
    await call('update_view', { type: 'Book', view: 'vars', layout: 'grid', where: listed.where })
    expect(store.getType('book')!.views[1]!.filter).toEqual(filter)
    const made = await call('create_view', { type: 'Book', name: 'Again', where: listed.where })
    expect(store.getType('book')!.views.find((x) => x.id === made.id)!.filter).toEqual(filter)
    // Each only where the app offers it.
    await expect(call('create_view', { type: 'Book', name: 'X', where: [{ field: 'Author', operator: 'is', value: 'current-sprint' }] })).rejects.toThrow('no object "current-sprint"')
    await expect(call('create_view', { type: 'Book', name: 'X', where: [{ field: 'Genre', operator: 'is', value: 'parent' }] })).rejects.toThrow('no option "parent"')
  })

  it('groups by a formula that reads related objects, as the app does', async () => {
    const { store, call } = await hiddenTargets()
    const book = store.getType('book')!
    store.putType({ ...book, properties: [...book.properties, { id: 'writer', kind: 'formula', name: 'Writer', expression: '{author.title}' }] })
    store.putObject({ ...store.getObject('hobbit')!, props: { ...store.getObject('hobbit')!.props, author: { kind: 'relation', value: ['tolkien'] } } })
    store.putObject({ ...store.getObject('dune')!, props: { ...store.getObject('dune')!.props, author: { kind: 'relation', value: ['herbert'] } } })
    const grouped = await call('query', { types: ['Book'], groupBy: 'Writer', sort: [{ field: 'title' }] })
    const groups = grouped.groups.map((g: { value: string | null; objects: { title: string }[] }) => [g.value, titles(g.objects)])
    expect(groups[0]).toEqual([expect.stringContaining('Tolkien'), ['The Hobbit']])
    expect(JSON.stringify(grouped)).not.toContain('Herbert')
  })

  it('filters a weblink view by host, as the app offers', async () => {
    const { store, call } = await setup()
    const made = await call('create_view', { type: 'Weblink', name: 'Docs', where: [{ field: 'host', operator: 'contains', value: 'example.com' }] })
    expect(made.where).toEqual([{ field: 'host', operator: 'contains', value: 'example.com' }])
    expect(store.getType(builtinTypeId('s', 'weblink'))!.views.find((x) => x.id === made.id)!.filter!.items[0]).toMatchObject({ field: 'host' })
    await expect(call('create_view', { type: 'Book', name: 'X', where: [{ field: 'host', operator: 'contains', value: 'x' }] })).rejects.toThrow('unknown field "host"')
  })
})

describe('round 3: related literals, group bounds, sorts and query lookup', () => {
  it('redacts a literal on a field of related objects when the relation can point at something hidden', async () => {
    const { store, call } = await hiddenTargets()
    const book = store.getType('book')!
    const filter = { kind: 'group' as const, operator: 'and' as const, items: [{ kind: 'filter' as const, field: 'author.title', operator: 'is' as const, value: { kind: 'literal' as const, value: 'Frank Herbert' } }, { kind: 'filter' as const, field: 'title', operator: 'contains' as const, value: { kind: 'literal' as const, value: 'u' } }] }
    store.putType({ ...book, views: [...book.views, { id: 'lit', name: 'Lit', layout: 'list', filter }] })
    const listed = (await call('list_views', { type: 'Book' })).find((v: { id: string }) => v.id === 'lit')
    expect(listed.where).toEqual([{ field: 'Author.title', operator: 'is', value: '(hidden)' }, { field: 'title', operator: 'contains', value: 'u' }])
    expect(JSON.stringify(listed)).not.toContain('Herbert')
    await call('update_view', { type: 'Book', view: 'lit', layout: 'grid', where: listed.where })
    expect(store.getType('book')!.views.find((v) => v.id === 'lit')!.filter).toEqual(filter)
    await expect(call('update_view', { type: 'Book', view: 'lit', where: [listed.where[1]] })).rejects.toThrow('hidden from agents')
  })

  it('bounds a grouped query: at most 100 groups and 500 objects in all, saying so', async () => {
    const { store, call } = await setup()
    const book = store.getType('book')!
    for (let i = 0; i < 700; i++) store.putObject(newObject(book, { title: `Book ${i}` }, `b${i}`, AT))
    const one = await call('query', { types: ['Book'], groupBy: 'title', limit: 1 })
    expect(one.total).toBe(704)
    expect(one.groupCount).toBe(704)
    expect(one.groups).toHaveLength(100)
    expect(one.truncated).toBe(true)
    const many = await call('query', { types: ['Book'], groupBy: 'title', limit: 500 })
    expect(many.groups.reduce((n: number, g: { objects: unknown[] }) => n + g.objects.length, 0)).toBeLessThanOrEqual(500)
    expect(many.truncated).toBe(true)
    const few = await call('query', { types: ['Book'], groupBy: 'Genre' })
    expect(few.truncated).toBeUndefined()
  })

  it('sorts a Query object’s view by what its sort menu offers, and round-trips it', async () => {
    const { store, call } = await setup()
    const queryType = store.getType(builtinTypeId('s', 'query'))!
    store.putObject({ ...newObject(queryType, { title: 'Links' }, 'links', AT), query: { typeIds: [builtinTypeId('s', 'weblink')] } })
    for (const field of ['host', 'date', 'createdVia']) {
      const changed = await call('update_view', { query: 'links', sort: [{ field, direction: 'asc' }] })
      expect(changed.sort).toEqual([{ field, direction: 'asc' }])
      expect(store.getObject('links')!.query!.sort).toEqual([{ field, direction: 'asc' }])
      expect((await call('list_views', { query: 'links' }))[0].sort).toEqual([{ field, direction: 'asc' }])
    }
    await expect(call('update_view', { query: 'links', sort: [{ field: 'tags' }] })).rejects.toThrow('cannot sort by tags')
    // A type's tab offers fewer: its sort menu has no host.
    await expect(call('update_view', { type: 'Weblink', view: 'All', sort: [{ field: 'host' }] })).rejects.toThrow('cannot sort by host')
  })

  it('finds a Query object by title among those agents may see', async () => {
    const { store, call } = await hiddenTargets()
    const queryType = store.getType(builtinTypeId('s', 'query'))!
    store.putObject({ ...newObject(queryType, { title: 'Reading' }, 'shown', AT), query: { typeIds: ['book'] } })
    store.putObject({ ...newObject(queryType, { title: 'Reading' }, 'kept', '2026-10-20T00:00:00.000Z'), tagIds: ['secret'], query: { typeIds: ['book'] } })
    expect((await call('list_views', { query: 'Reading' }))[0].id).toBe('shown')
    expect((await call('update_view', { query: 'Reading', layout: 'grid' })).id).toBe('shown')
    await expect(call('list_views', { query: 'kept' })).rejects.toThrow()
  })
})
