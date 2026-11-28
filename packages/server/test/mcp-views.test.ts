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
})
