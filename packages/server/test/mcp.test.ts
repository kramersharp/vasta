import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it } from 'vitest'
import { builtinTypeId, createBuiltinTypes, newObject, newType, setNutritionEnabled, type ObjectType } from '@vasta/core'
import { NodeMediaStore } from '@vasta/core/media-node'
import { NodeStore } from '@vasta/core/node'
import { createApp } from '../src/app.ts'
import { CaptureService } from '../src/capture.ts'
import { ChangeFeed, type ChangeEvent } from '../src/events.ts'
import { asUser } from './helpers.ts'

const AT = '2026-10-19T15:00:00.000Z'

async function setup(clock: { now?: () => string } = {}) {
  const store = new NodeStore(':memory:')
  for (const [id, name] of [['s', 'Notes'], ['x', 'Not mine']] as const) {
    store.putSpace({ id, name, sidebar: [], createdAt: AT })
    for (const type of createBuiltinTypes(id, AT)) store.putType(type)
  }
  const book: ObjectType = {
    ...newType('s', { name: 'Book', pluralName: 'Books' }, 'book', AT),
    properties: [
      { id: 'body', kind: 'rich-text', name: 'Notes' },
      { id: 'author', kind: 'relation', name: 'Author', targetTypeIds: [], multiple: false },
      { id: 'rating', kind: 'number', name: 'Rating' },
      { id: 'genre', kind: 'select', name: 'Genre', multiple: false, options: [{ id: 'g1', label: 'Sci-fi' }] },
      { id: 'started', kind: 'date', name: 'Started' },
    ],
  }
  store.putType(book)
  const media = new NodeMediaStore(mkdtempSync(path.join(tmpdir(), 'vasta-mcp-')))
  const feed = new ChangeFeed()
  const events: ChangeEvent[] = []
  feed.subscribe((e) => events.push(e))
  const capture = new CaptureService({ store, media, feed, now: clock.now ?? (() => AT), timeZone: 'America/Sao_Paulo' })
  const app = createApp({ store, media, feed, capture, now: () => AT, webUrl: 'https://notes.example' })
  const arie = asUser(app, store, { username: 'arie', spaces: ['s'] })
  const connect = async (secret?: string) => {
    const client = new Client({ name: 'test', version: '1' })
    const transport = new StreamableHTTPClientTransport(new URL('http://vasta.test/mcp'), {
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers)
        if (secret) headers.set('authorization', `Bearer ${secret}`)
        return app.request(url.toString(), { ...init, headers })
      },
    })
    await client.connect(transport)
    return client
  }
  const client = await connect(arie.secret)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    if (result.isError) throw new Error(result.content[0]!.text)
    return JSON.parse(result.content[0]!.text)
  }
  return { store, app, events, connect, call, client }
}

describe('MCP endpoint', () => {
  it('assigns tasks to members by username and finds what is assigned to the user', async () => {
    const { store, app, call } = await setup()
    const ana = asUser(app, store, { username: 'ana', spaces: ['s'] })
    store.putUser({ ...store.getUser(ana.user.id)!, name: 'Ana Lima' })
    const types = await call('list_types')
    expect(types.find((t: { name: string }) => t.name === 'Task').properties.find((p: { name: string }) => p.name === 'Assignee')).toEqual({ id: 'assignee', name: 'Assignee', kind: 'person', multiple: false })
    const forAna = await call('create_object', { type: 'Task', title: 'Water the plants', properties: { Assignee: 'ana' } })
    await call('create_object', { type: 'Task', title: 'Pay the bills', properties: { Assignee: 'me' } })
    expect(await call('get_object', { id: forAna.id })).toMatchObject({ properties: { Assignee: 'Ana Lima (ana)' }, createdBy: 'arie (arie)', updatedBy: 'arie (arie)' })
    const mine = await call('query', { types: ['Task'], where: [{ field: 'Assignee', operator: 'contains', value: 'me' }] })
    expect(mine.objects.map((o: { title: string }) => o.title)).toEqual(['Pay the bills'])
    const anas = await call('query', { types: ['Task'], where: [{ field: 'Assignee', operator: 'contains', value: 'Ana Lima' }] })
    expect(anas.objects.map((o: { title: string }) => o.title)).toEqual(['Water the plants'])
    await expect(call('create_object', { type: 'Task', title: 'Nope', properties: { Assignee: 'bob' } })).rejects.toThrow('Assignee')
    await call('add_comment', { id: forAna.id, text: 'Before Friday, @ana' })
    expect((await call('get_object', { id: forAna.id })).comments).toEqual([{ by: 'arie (arie)', at: expect.any(String), text: 'Before Friday, @ana' }])
    await expect(call('add_comment', { id: forAna.id, text: '  ' })).rejects.toThrow('needs text')
  })

  it('makes a repeating task set to done due next time', async () => {
    const { store, call } = await setup()
    const type = store.listTypes('s').find((t) => t.system === 'task')!
    const bins = store.putObject(newObject(type, { title: 'Bins', props: { status: { kind: 'select', value: ['todo'] }, due: { kind: 'date', value: { start: '2026-11-02T00:00:00.000Z', resolution: 'day', rrule: 'FREQ=WEEKLY' } } } }, 'bins', AT))
    await call('update_object', { id: bins.id, properties: { Status: 'Done' } })
    expect(store.getObject(bins.id)!.props).toMatchObject({ status: { value: ['todo'] }, due: { value: { start: '2026-11-09T00:00:00.000Z' } } })
  })

  it('offers the tools, limited to the token user’s spaces', async () => {
    const { client, call } = await setup()
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(['add_comment', 'capture', 'create_object', 'create_type', 'create_view', 'delete_food_entry', 'edit_board', 'get_agent_settings', 'get_board', 'get_daily_note', 'get_object', 'list_habits', 'list_inbox', 'list_spaces', 'list_templates', 'list_types', 'list_views', 'log_food', 'log_habit', 'nutrition_day', 'query', 'recall', 'restore_object', 'save_food', 'search', 'set_agent_context', 'set_pinned', 'suggest_agent_instructions', 'trash_object', 'update_object', 'update_type', 'update_view', 'write_daily_note'])
    expect(await call('list_spaces')).toEqual([{ id: 's', name: 'Notes', default: true }])
    const types = await call('list_types')
    expect(types.find((t: { name: string }) => t.name === 'Book').properties.find((p: { name: string }) => p.name === 'Genre')).toEqual({ id: 'genre', name: 'Genre', kind: 'select', multiple: false, options: ['Sci-fi'] })
    await expect(call('list_types', { space: 'Not mine' })).rejects.toThrow('unknown space')
  })

  it('creates and reads objects with properties and Markdown text', async () => {
    const { call, store, events } = await setup()
    const created = await call('create_object', {
      type: 'books',
      title: 'Dune',
      properties: { author: 'Frank Herbert', rating: 5, Genre: 'Sci-fi', started: '2026-10-01' },
      markdown: '# Thoughts\n\nThe spice **must** flow.\n\n- [ ] finish it',
    })
    expect(created).toMatchObject({
      title: 'Dune',
      type: 'Book',
      space: 'Notes',
      url: `https://notes.example/o/${created.id}`,
      properties: { Author: [{ title: 'Frank Herbert' }], Rating: 5, Genre: 'Sci-fi', Started: '2026-10-01' },
      text: { Notes: '# Thoughts\n\nThe spice **must** flow.\n\n- [ ] finish it' },
    })
    // The author did not exist: a page was made for them, and it links back.
    const author = await call('get_object', { id: created.properties.Author[0].id })
    expect(author).toMatchObject({ title: 'Frank Herbert', type: 'Page', backlinks: [{ id: created.id, title: 'Dune', kind: 'relation' }] })
    // Named on the other side, the link back carries that name.
    const book = store.getType(store.getObject(created.id)!.typeId)!
    store.putType({ ...book, properties: book.properties.map((p) => (p.id === 'author' && p.kind === 'relation' ? { ...p, reverseName: 'Wrote' } : p)) })
    expect((await call('get_object', { id: author.id })).backlinks).toEqual([{ id: created.id, title: 'Dune', kind: 'relation', as: 'Wrote' }])
    expect((await call('list_types', {})).find((t: { name: string }) => t.name === 'Book').properties.find((p: { id: string }) => p.id === 'author')).toMatchObject({ reverseName: 'Wrote' })
    expect(store.getObject(created.id)!.content.body!.content[0]).toMatchObject({ type: 'heading', attrs: { level: 1 } })
    expect(events.filter((e) => e.kind === 'object').map((e) => (e as { id: string }).id)).toEqual(expect.arrayContaining([created.id, author.id]))
    expect((await call('search', { query: 'spice' })).map((o: { id: string }) => o.id)).toEqual([created.id])
    await expect(call('create_object', { type: 'Book', properties: { pages: 3 } })).rejects.toThrow('pages: no such property')
    await expect(call('create_object', { type: 'Movie' })).rejects.toThrow('unknown type "Movie"')
  })

  it('appends to, prepends to and replaces text, and changes properties', async () => {
    const { call } = await setup()
    const { id } = await call('create_object', { type: 'Page', title: 'Plan', markdown: 'first' })
    await call('update_object', { id, markdown: 'second' })
    await call('update_object', { id, markdown: 'zeroth', mode: 'prepend' })
    expect((await call('get_object', { id })).text.Notes).toBe('zeroth\n\nfirst\n\nsecond')
    const book = await call('create_object', { type: 'Book', title: 'Old', properties: { rating: 2 } })
    const changed = await call('update_object', { id: book.id, title: 'New', properties: { rating: null, genre: 'Fantasy' }, markdown: 'all new', mode: 'replace' })
    expect(changed).toMatchObject({ title: 'New', properties: { Genre: 'Fantasy' }, text: { Notes: 'all new' } })
    expect(changed.properties.Rating).toBeUndefined()
    // A new option was added to the type, as the app and the captures do.
    expect((await call('list_types')).find((t: { name: string }) => t.name === 'Book').properties.find((p: { name: string }) => p.name === 'Genre').options).toEqual(['Sci-fi', 'Fantasy'])
    await expect(call('update_object', { id: 'nope' })).rejects.toThrow('no object nope')
  })

  it('shows formula values, filters by them, and refuses to set them', async () => {
    const { call, store } = await setup()
    const book = store.getType('book')!
    store.putType({
      ...book,
      properties: [
        ...book.properties,
        { id: 'score', kind: 'formula', name: 'Score', expression: '{rating} * 2' },
        { id: 'by', kind: 'formula', name: 'By', expression: '"by " + {author}' },
      ],
    })
    const dune = await call('create_object', { type: 'Book', title: 'Dune', properties: { rating: 5, author: 'Frank Herbert' } })
    await call('create_object', { type: 'Book', title: 'Emma', properties: { rating: 3 } })
    expect(dune.properties).toMatchObject({ Score: 10, By: 'by Frank Herbert' })
    const types = await call('list_types')
    expect(types.find((t: { name: string }) => t.name === 'Book').properties.find((p: { name: string }) => p.name === 'Score')).toEqual({ id: 'score', name: 'Score', kind: 'formula', formula: '{Rating} * 2' })
    const titles = async (args: Record<string, unknown>) => (await call('query', { types: ['Book'], ...args })).objects.map((o: { title: string }) => o.title)
    expect(await titles({ where: [{ field: 'Score', operator: 'gt', value: 6 }] })).toEqual(['Dune'])
    expect(await titles({ sort: [{ field: 'score', direction: 'asc' }] })).toEqual(['Emma', 'Dune'])
    // The formula reads the related author, which the query loads for it.
    expect(await titles({ where: [{ field: 'By', operator: 'contains', value: 'herbert' }] })).toEqual(['Dune'])
    await expect(call('update_object', { id: dune.id, properties: { score: 3 } })).rejects.toThrow('computed by a formula')
  })

  it('refuses captures and daily note writes into a daily note hidden from agents', async () => {
    const { store, call, app } = await setup()
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    await call('create_object', { type: 'Page', title: 'Diary', tags: ['private'] })
    const tag = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'private')!
    expect((await owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hiddenTagIds: [tag.id] }) })).status).toBe(200)
    const daily = store.listTypes('s').find((t) => t.system === 'daily-note')!
    // Today's note does not exist yet, and the default template would make it with the hidden tag.
    store.putObject(newObject(daily, { title: 'Day', tagIds: [tag.id], template: { kind: 'template', name: 'Day', default: true } }, 'day-template', AT))
    await expect(call('capture', { text: 'Buy milk' })).rejects.toThrow('hidden from agents')
    await expect(call('write_daily_note', { markdown: 'More' })).rejects.toThrow('hidden from agents')
    expect(store.findObjectOnDay(daily.id, '2026-10-19')).toBeUndefined()
    // Today's note exists, with the hidden tag.
    const body = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Private' }] }] }
    store.putObject(newObject(daily, { title: '2026-10-19', date: { start: '2026-10-19T00:00:00.000Z', resolution: 'day' }, tagIds: [tag.id], content: { body } as never }, 'today-note', AT))
    const before = JSON.stringify(store.getObject('today-note')!.content)
    await expect(call('capture', { text: 'Buy milk' })).rejects.toThrow('hidden from agents')
    await expect(call('write_daily_note', { markdown: 'More' })).rejects.toThrow('hidden from agents')
    expect(JSON.stringify(store.getObject('today-note')!.content)).toBe(before)
  })

  it('shows nothing of hidden, trashed or other spaces’ objects through the objects agents see', async () => {
    const { call, store, app } = await setup()
    const book = store.getType('book')!
    store.putType({
      ...book,
      properties: [...book.properties, { id: 'by', kind: 'formula', name: 'By', expression: '{author}' }, { id: 'byTitle', kind: 'formula', name: 'By title', expression: '{author.title}' }],
    })
    const hidden = await call('create_object', { type: 'Page', title: 'Hidden Author', tags: ['secret'] })
    const trashed = await call('create_object', { type: 'Page', title: 'Trashed Author' })
    await call('create_object', { type: 'Page', title: 'Aaron' })
    store.putObject({ id: 'outsider', spaceId: 'x', typeId: store.listTypes('x').find((t) => t.system === 'page')!.id, title: 'Outsider', aliases: [], tagIds: [], collectionIds: [], props: {}, content: {}, createdAt: AT, updatedAt: AT })
    const dune = await call('create_object', { type: 'Book', title: 'Dune', properties: { Author: 'Hidden Author' }, markdown: `Read with\n\n![Hidden Author](vasta://o/${hidden.id})` })
    const emma = await call('create_object', { type: 'Book', title: 'Emma', properties: { Author: 'Trashed Author' } })
    await call('create_object', { type: 'Book', title: 'Zed', properties: { Author: 'Aaron' } })
    store.putObject(newObject(store.getType('book')!, { title: 'Ubik', props: { author: { kind: 'relation', value: ['outsider'] } } }, 'ubik', AT))
    const board = await call('create_object', { type: 'Whiteboard', title: 'Reading' })
    await call('edit_board', { id: board.id, add: [{ kind: 'card', object: hidden.id }, { kind: 'card', object: trashed.id }] })
    expect((await call('get_object', { id: dune.id })).properties).toMatchObject({ Author: [{ title: 'Hidden Author' }], 'By title': 'Hidden Author' })

    await call('trash_object', { id: trashed.id })
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    const secret = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'secret')!
    await owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hiddenTagIds: [secret.id] }) })

    // Relations, formulas and embeds of a visible object do not reach what agents may not see.
    for (const id of [dune.id, emma.id, 'ubik']) {
      const object = await call('get_object', { id })
      expect(JSON.stringify(object)).not.toMatch(/Hidden Author|Trashed Author|Outsider/)
      expect(object.properties?.By).toBeUndefined()
      expect(object.properties?.['By title']).toBeUndefined()
    }
    // Nor do query filters and sorts on formulas and related fields.
    const titles = async (args: Record<string, unknown>) => (await call('query', { types: ['Book'], ...args })).objects.map((o: { title: string }) => o.title)
    expect(await titles({ where: [{ field: 'By title', operator: 'contains', value: 'hidden' }] })).toEqual([])
    expect(await titles({ where: [{ field: 'Author.Title', operator: 'contains', value: 'hidden' }] })).toEqual([])
    expect(await titles({ where: [{ field: 'By', operator: 'contains', value: 'trashed' }] })).toEqual([])
    expect((await titles({ sort: [{ field: 'By title', direction: 'desc' }] }))[0]).toBe('Zed')
    // Nor a board's cards.
    const elements = (await call('get_board', { id: board.id })).elements.map((e: { object?: { title: string } }) => e.object?.title)
    expect(elements).toEqual(['(hidden)', '(deleted)'])
    expect(JSON.stringify(await call('get_board', { id: board.id, format: 'mermaid' }))).not.toMatch(/Hidden Author|Trashed Author/)
    expect(JSON.stringify(await call('get_board', { id: board.id, format: 'canvas' }))).not.toMatch(/Hidden Author|Trashed Author/)
  })

  it('sets and clears covers, pins and unpins, and writes a daily note only on demand', async () => {
    const { call } = await setup()
    const object = await call('create_object', { type: 'Page', title: 'Covered', coverUrl: 'https://example.com/cover.png' })
    expect(object).toMatchObject({ coverUrl: 'https://example.com/cover.png', pinned: false })
    await call('set_pinned', { id: object.id, pinned: true })
    expect(await call('get_object', { id: object.id })).toMatchObject({ pinned: true, coverUrl: object.coverUrl })
    await call('set_pinned', { id: object.id, pinned: false })
    expect(await call('update_object', { id: object.id, coverUrl: null })).toMatchObject({ pinned: false, coverUrl: null })
    expect(await call('get_daily_note')).toMatchObject({ id: null })
    await expect(call('write_daily_note', { markdown: '  ' })).rejects.toThrow('daily note text is required')
    expect(await call('get_daily_note')).toMatchObject({ id: null })
    expect(await call('write_daily_note', { markdown: 'First entry' })).toMatchObject({ text: { Notes: 'First entry' } })
  })

  it('captures into today’s note, lists the inbox and reads daily notes', async () => {
    const { call } = await setup()
    const captured = await call('capture', { text: 'Call the dentist' })
    const today = await call('get_daily_note')
    expect(today.id).toBe(captured.dailyNoteId)
    expect(today.day).toBe('2026-10-19')
    expect(today.text.Notes).toContain('Call the dentist')
    const inbox = await call('list_inbox')
    expect(inbox).toMatchObject([{ channel: 'agent', day: '2026-10-19', done: false, text: 'Call the dentist', dailyNoteId: today.id }])
    await call('update_object', { id: today.id, markdown: '## Evening\n\nRead [@Dune](vasta://o/dune-id).' })
    const note = await call('get_daily_note', { day: '2026-10-19' })
    expect(note.text.Notes.endsWith('## Evening\n\nRead [@Dune](vasta://o/dune-id).')).toBe(true)
    // The captured item is still a captured item.
    expect(await call('list_inbox')).toHaveLength(1)
    await expect(call('get_daily_note', { day: '19/10' })).rejects.toThrow()
  })

  it('lists habits and logs them, with amounts toward a daily goal', async () => {
    const { call, events } = await setup()
    await call('create_object', { type: 'Habit', title: 'Meditate' })
    await call('create_object', { type: 'Habit', title: 'Água', properties: { 'Daily goal': 8, Unit: 'copos' } })
    let water = await call('log_habit', { habit: 'agua', add: 3 })
    expect(water.day).toEqual({ day: '2026-10-19', scheduled: true, done: false, amount: 3 })
    water = await call('log_habit', { habit: water.id, add: 5 })
    expect(water.day.done).toBe(true)
    expect(water.stats.currentStreak).toBe(1)
    await call('log_habit', { habit: 'Meditate', day: '2026-10-18' })
    const habits = await call('list_habits', { recent: 2 })
    expect(habits.map((h: { title: string; day: { done: boolean } }) => [h.title, h.day.done])).toEqual([['Água', true], ['Meditate', false]])
    expect(habits[1].recent).toEqual([{ day: '2026-10-18', done: true }, { day: '2026-10-19', done: false }])
    expect((await call('log_habit', { habit: 'Meditate', day: '2026-10-18', done: false })).recent.at(-1)).toEqual({ day: '2026-10-18', done: false })
    expect(events.filter((e) => e.kind === 'object').length).toBeGreaterThan(3)
    await expect(call('log_habit', { habit: 'Run' })).rejects.toThrow('no habit "Run"')
  })

  it('logs food, reads a day and fills in foods, in a space that tracks food', async () => {
    const { call, store } = await setup()
    await expect(call('log_food', { text: 'bread' })).rejects.toThrow('does not track food')
    setNutritionEnabled(store, 's', true, AT)
    const bread = await call('save_food', { food: 'White bread', per: 50, nutrients: { kcal: 125, protein: 4.5, carbs: 24, fat: 1.5 }, brand: 'Wickbold', portions: [{ name: 'slice', grams: 25 }] })
    expect(bread).toMatchObject({ title: 'White bread', type: 'Food', properties: { Calories: 250, Protein: 9, Carbs: 48, Fat: 3, Brand: 'Wickbold' }, nutrition: { per100g: { kcal: 250, protein: 9 }, portions: [{ name: 'slice', grams: 25 }] }, timesEaten: 0 })
    // 15:00 UTC is noon in São Paulo: lunch.
    const logged = await call('log_food', { text: '2 slices of white bread, tapioca 100g' })
    expect(logged.summary).toBe('Logged in Lunch: White bread 2 slices (125 kcal), Tapioca 100 g (needs nutrition data).\nToday 125 kcal.\nNew food without nutrition data: Tapioca. Fill it in in Vasta.')
    await call('log_food', { food: 'white bread', amount: '1 slice', meal: 'Dinner', day: '2026-10-18' })
    await expect(call('log_food', { food: 'white bread', amount: '1 cup' })).rejects.toThrow('not a portion')
    const day = await call('nutrition_day')
    expect(day).toMatchObject({ day: '2026-10-19', counted: true, totals: { kcal: 125 } })
    const lunch = day.meals.find((m: { meal: string }) => m.meal === 'Lunch')
    expect(lunch.entries.map((e: { name: string; amount: string; needsData?: boolean }) => [e.name, e.amount, !!e.needsData])).toEqual([['White bread', '2 slices', false], ['Tapioca', '100 g', true]])
    const after = await call('delete_food_entry', { entry: lunch.entries[1].id })
    expect(after.meals.find((m: { meal: string }) => m.meal === 'Lunch').entries).toHaveLength(1)
    expect((await call('nutrition_day', { day: '2026-10-18' })).totals.kcal).toBe(62.5)
    // A habit done from food fills from what was logged, and is not checked by hand.
    await call('create_object', { type: 'Habit', title: 'Protein', properties: { 'From food': 'Protein, at least', 'Daily goal': 100, Unit: 'g' } })
    expect((await call('list_habits', { recent: 0 })).find((h: { title: string }) => h.title === 'Protein')).toMatchObject({ fromFood: 'protein-min', day: { amount: 4.5, done: false } })
    await expect(call('log_habit', { habit: 'Protein' })).rejects.toThrow('done from what is logged in Food')
    // Filled in later from its label, the made food is a food like any other.
    expect((await call('save_food', { food: 'tapioca', nutrients: { kcal: 240 } })).nutrition.per100g.kcal).toBe(240)
  })

  it('queries objects by property names and option labels', async () => {
    const { call } = await setup()
    for (const [title, rating, genre] of [['B', 4, 'Sci-fi'], ['A', 5, 'Sci-fi'], ['C', 1, 'Drama']] as const) await call('create_object', { type: 'Book', title, properties: { rating, genre } })
    const result = await call('query', { types: ['Book'], where: [{ field: 'Genre', operator: 'is', value: 'Sci-fi' }], sort: [{ field: 'title' }] })
    expect(result.total).toBe(2)
    expect(result.objects.map((o: { title: string }) => o.title)).toEqual(['A', 'B'])
    const good = await call('query', { types: ['Book'], where: [{ field: 'rating', operator: 'gte', value: 4 }, { field: 'genre', operator: 'is', value: 'Drama' }], match: 'any' })
    expect(good.objects.map((o: { title: string }) => o.title).sort()).toEqual(['A', 'B', 'C'])
    await expect(call('query', { where: [{ field: 'pages', operator: 'is', value: 1 }] })).rejects.toThrow('unknown field "pages"')
  })

  it('returns field values with each object, as get_object gives them', async () => {
    const { call } = await setup()
    await call('create_type', {
      name: 'Asset',
      properties: [
        { name: 'Key', kind: 'text' },
        { name: 'Status', kind: 'select', options: ['Active', 'Retired'] },
        { name: 'Bought', kind: 'date' },
        { name: 'Managed', kind: 'checkbox' },
        { name: 'Manual', kind: 'relation', to: ['Book'] },
      ],
    })
    const made = await call('create_object', {
      type: 'Asset',
      title: 'Laptop',
      tags: ['hardware/mac'],
      markdown: 'Bought **used**.',
      properties: { Key: 'A-1', Status: 'Active', Bought: '2026-10-01', Managed: true, Manual: 'Field guide' },
    })
    await call('create_object', { type: 'Asset', title: 'Printer', properties: { Key: 'A-2' } })
    const plain = await call('query', { types: ['Asset'], sort: [{ field: 'Key' }] })
    // Without fields, objects are as before.
    expect(Object.keys(plain.objects[0]).sort()).toEqual(['id', 'title', 'type', 'updatedAt', 'url', ...(plain.objects[0].preview ? ['preview'] : [])].sort())
    const result = await call('query', { types: ['Asset'], sort: [{ field: 'Key' }], fields: ['key', 'Status', 'Bought', 'Managed', 'Manual', 'tags', 'Notes', 'createdBy'] })
    expect(result.total).toBe(2)
    const laptop = await call('get_object', { id: made.id })
    expect(result.objects[0]).toMatchObject({ id: made.id, title: 'Laptop', tags: ['hardware/mac'], createdBy: 'arie (arie)', properties: laptop.properties, text: laptop.text })
    expect(result.objects[0].properties).toEqual({ Key: 'A-1', Status: 'Active', Bought: '2026-10-01', Managed: true, Manual: [{ id: expect.any(String), title: 'Field guide' }] })
    expect(result.objects[0].text).toEqual({ Notes: 'Bought **used**.' })
    expect(result.objects[1]).toMatchObject({ title: 'Printer', properties: { Key: 'A-2' } })
    expect(result.objects[1].tags).toBeUndefined()
    await expect(call('query', { types: ['Asset'], fields: ['Key', 'Serial'] })).rejects.toThrow(/unknown field "Serial" \(fields: .*tags.*Key, Status/)
    // A property of another type is not one of these objects' fields.
    await expect(call('query', { types: ['Asset'], fields: ['Rating'] })).rejects.toThrow('unknown field "Rating"')
  })

  it('pages through a query with offset, each object once', async () => {
    const { call } = await setup()
    for (let i = 0; i < 7; i++) await call('create_object', { type: 'Book', title: `Book ${i}` })
    const seen: string[] = []
    let offset: number | undefined = 0
    let pages = 0
    while (offset !== undefined) {
      const page: { total: number; objects: { title: string }[]; nextOffset?: number } = await call('query', { types: ['Book'], sort: [{ field: 'title' }], limit: 3, offset })
      expect(page.total).toBe(7)
      seen.push(...page.objects.map((o) => o.title))
      offset = page.nextOffset
      pages++
    }
    expect(pages).toBe(3)
    expect(seen).toEqual(['Book 0', 'Book 1', 'Book 2', 'Book 3', 'Book 4', 'Book 5', 'Book 6'])
    const last = await call('query', { types: ['Book'], sort: [{ field: 'title' }], limit: 3, offset: 6 })
    expect(last).toMatchObject({ total: 7, offset: 6 })
    expect(last.nextOffset).toBeUndefined()
    expect((await call('query', { types: ['Book'], offset: 50 })).objects).toEqual([])
  })

  it('keeps hidden, trashed and related hidden objects out of query fields and pages', async () => {
    const { store, call, app } = await setup()
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    const secret = await call('create_object', { type: 'Page', title: 'Diagnosis', tags: ['health'] })
    const shown = await call('create_object', { type: 'Book', title: 'Shown', properties: { Author: 'Ana' } })
    const linked = await call('create_object', { type: 'Book', title: 'Linked' })
    await call('update_object', { id: linked.id, properties: { Author: 'Diagnosis' } })
    const gone = await call('create_object', { type: 'Book', title: 'Gone' })
    await call('trash_object', { id: gone.id })
    const healthTag = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'health')!
    await owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hiddenTagIds: [healthTag.id] }) })
    // The relation to the hidden page is left out, as get_object leaves it out.
    expect((await call('get_object', { id: linked.id })).properties).toEqual({ Author: [] })
    const all: { title: string; properties?: Record<string, unknown> }[] = []
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const page: { objects: typeof all; nextOffset?: number } = await call('query', { sort: [{ field: 'title' }], limit: 1, offset, fields: ['Author', 'tags'] })
      all.push(...page.objects)
      offset = page.nextOffset
    }
    const titles = all.map((o) => o.title)
    expect(new Set(titles).size).toBe(titles.length)
    expect(titles.length).toBe((await call('query', {})).total)
    expect(titles).not.toContain('Diagnosis')
    expect(titles).not.toContain('Gone')
    expect(all.find((o) => o.title === 'Linked')!.properties).toEqual({ Author: [] })
    expect(all.find((o) => o.title === 'Shown')!.properties).toEqual({ Author: [{ id: expect.any(String), title: 'Ana' }] })
    expect((await call('query', { types: ['Page'], fields: ['tags'] })).objects.map((o: { id: string }) => o.id)).not.toContain(secret.id)
    expect(shown.id).toBeTruthy()
  })

  it('shows nothing hidden, trashed or of other spaces through query fields', async () => {
    const { store, call, app } = await setup()
    const book = store.getType('book')!
    store.putType({ ...book, properties: [...book.properties, { id: 'byTitle', kind: 'formula', name: 'By title', expression: '{author.title}' }] })
    const hidden = await call('create_object', { type: 'Page', title: 'Hidden Author', tags: ['secret'] })
    const trashed = await call('create_object', { type: 'Page', title: 'Trashed Author' })
    store.putObject({ id: 'outsider', spaceId: 'x', typeId: store.listTypes('x').find((t) => t.system === 'page')!.id, title: 'Outsider', aliases: [], tagIds: [], collectionIds: [], props: {}, content: {}, createdAt: AT, updatedAt: AT })
    await call('create_object', { type: 'Book', title: 'Dune', properties: { Author: 'Hidden Author' }, markdown: `With\n\n![Hidden Author](vasta://o/${hidden.id})` })
    await call('create_object', { type: 'Book', title: 'Emma', properties: { Author: 'Trashed Author' } })
    store.putObject(newObject(store.getType('book')!, { title: 'Ubik', props: { author: { kind: 'relation', value: ['outsider'] } } }, 'ubik', AT))
    await call('trash_object', { id: trashed.id })
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    const tag = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'secret')!
    await owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hiddenTagIds: [tag.id] }) })
    const result = await call('query', { types: ['Book'], fields: ['Author', 'By title', 'Notes'] })
    expect(result.objects.map((o: { title: string }) => o.title).sort()).toEqual(['Dune', 'Emma', 'Ubik'])
    expect(JSON.stringify(result)).not.toMatch(/Hidden Author|Trashed Author|Outsider/)
  })

  it('pages without repeats or gaps when sort keys tie, even after an edit between pages', async () => {
    const { store, call } = await setup()
    for (let i = 0; i < 6; i++) await call('create_object', { type: 'Book', title: 'Same' })
    for (const sort of [[{ field: 'title' }], undefined]) {
      const ids: string[] = []
      const first = await call('query', { types: ['Book'], ...(sort ? { sort } : {}), limit: 3 })
      ids.push(...first.objects.map((o: { id: string }) => o.id))
      // An edit moves the object to the front of the store's own order (latest change first).
      const edited = store.listObjects('book').find((o) => !ids.includes(o.id))!
      store.putObject({ ...store.getObject(edited.id)!, updatedAt: '2026-10-20T00:00:00.000Z' })
      const second = await call('query', { types: ['Book'], ...(sort ? { sort } : {}), limit: 3, offset: first.nextOffset })
      ids.push(...second.objects.map((o: { id: string }) => o.id))
      expect(new Set(ids).size).toBe(6)
    }
  })

  it('asks for a property named like a built-in field as property:Name', async () => {
    const { call } = await setup()
    await call('create_type', { name: 'Swatch', properties: [{ name: 'Color', kind: 'text' }, { name: 'Link', kind: 'url' }, { name: 'Date', kind: 'date' }] })
    await call('create_object', { type: 'Swatch', title: 'Sea', color: 'blue', properties: { Color: 'teal green', Link: 'https://example.com/sea', Date: '2026-10-01' } })
    const builtIn = (await call('query', { types: ['Swatch'], fields: ['Color'] })).objects[0]
    expect(builtIn.color).toBe('blue')
    expect(builtIn.properties).toBeUndefined()
    const custom = (await call('query', { types: ['Swatch'], fields: ['property:Color', 'property:link', 'property:Date'] })).objects[0]
    expect(custom.color).toBeUndefined()
    expect(custom.properties).toEqual({ Color: 'teal green', Link: 'https://example.com/sea', Date: '2026-10-01' })
    await expect(call('query', { types: ['Swatch'], fields: ['property:Rating'] })).rejects.toThrow('unknown field "property:Rating"')
  })

  it('keeps out objects of other spaces and tokens without the api scope', async () => {
    const { call, store, app, connect } = await setup()
    const other = store.putObject({ id: 'secret', spaceId: 'x', typeId: store.listTypes('x').find((t) => t.system === 'page')!.id, title: 'Secret', aliases: [], tagIds: [], collectionIds: [], props: {}, content: {}, createdAt: AT, updatedAt: AT })
    await expect(call('get_object', { id: other.id })).rejects.toThrow('no object secret')
    await expect(call('update_object', { id: other.id, title: 'mine now' })).rejects.toThrow('no object secret')
    const capture = asUser(app, store, { username: 'bot', scope: 'capture' })
    await expect(connect(capture.secret)).rejects.toThrow()
    await expect(connect()).rejects.toThrow()
    expect((await app.request('/mcp', { method: 'POST', body: '{}' })).status).toBe(401)
    // No sessions: nothing to stream on a GET.
    const { secret } = asUser(app, store, { username: 'reader' })
    expect((await app.request('/mcp', { headers: { authorization: `Bearer ${secret}`, accept: 'text/event-stream' } })).status).toBe(405)
  })

  it('reads and edits whiteboards: elements, arrows by ref, Mermaid, JSON Canvas', async () => {
    const { store, events, call } = await setup()
    const page = await call('create_object', { type: 'Page', title: 'Launch plan' })
    const board = await call('create_object', { type: 'Whiteboard', title: 'Roadmap' })
    expect((await call('get_object', { id: board.id })).board).toMatch(/^0 elements/)
    const edited = await call('edit_board', {
      id: board.id,
      add: [
        { ref: 'plan', kind: 'card', object: 'launch plan' },
        { ref: 'note', kind: 'sticky', text: 'Ask Ana', color: 'pink', x: 400, y: 0 },
        { kind: 'frame', title: 'Q1', x: -40, y: -40, w: 800, h: 400 },
      ],
      arrows: [{ from: 'plan', to: 'note', label: 'then' }],
    })
    expect(edited.refs).toEqual({ plan: expect.any(String), note: expect.any(String) })
    expect(edited.elements.map((e: { kind: string }) => e.kind)).toEqual(['frame', 'card', 'sticky'])
    expect(edited.elements[1]).toMatchObject({ object: { id: page.id, title: 'Launch plan' } })
    expect(edited.arrows).toEqual([{ id: expect.any(String), kind: 'arrow', from: edited.refs.plan, to: edited.refs.note, label: 'then' }])
    // The derived text: the card links the page to the board, the note is searchable.
    expect(store.backlinks(page.id).map((b) => b.object.id)).toContain(board.id)
    expect(store.search('s', 'Ana').map((o) => o.id)).toContain(board.id)
    expect(events.some((e) => e.kind === 'object' && e.id === board.id)).toBe(true)

    const styled = await call('edit_board', { id: board.id, update: [{ id: edited.arrows[0].id, path: 'curved', heads: 'both', dashed: true }] })
    expect(styled.arrows[0]).toMatchObject({ path: 'curved', heads: 'both', dashed: true })
    const plain = await call('edit_board', { id: board.id, update: [{ id: edited.arrows[0].id, path: 'straight', heads: 'end', dashed: false }] })
    expect(plain.arrows[0]).not.toHaveProperty('path')
    await expect(call('edit_board', { id: board.id, update: [{ id: edited.arrows[0].id, path: 'zigzag' }] })).rejects.toThrow()
    const viewed = await call('edit_board', { id: board.id, update: [{ id: edited.refs.plan, view: 'compact' }] })
    expect(viewed.elements.find((e: { id: string }) => e.id === edited.refs.plan).view).toBe('compact')
    await expect(call('edit_board', { id: board.id, update: [{ id: edited.refs.note, view: 'compact' }] })).resolves.toBeTruthy()
    // Styles: tips, sides and pattern on arrows; rotation, font size; a frame as the cover.
    const tipped = await call('edit_board', {
      id: board.id,
      update: [
        { id: edited.arrows[0].id, startTip: 'dot', fromSide: 'bottom', dash: 'dotted', width: 3 },
        { id: edited.refs.note, rotation: -10, fontSize: 'lg' },
        { id: edited.elements[0].id, cover: true },
      ],
    })
    expect(tipped.arrows[0]).toMatchObject({ startTip: 'dot', endTip: 'arrow', fromSide: 'bottom', dash: 'dotted', dashed: true, width: 3 })
    expect(tipped.elements.find((e: { id: string }) => e.id === edited.refs.note)).toMatchObject({ rotation: 350, fontSize: 'lg' })
    expect(tipped.elements[0]).toMatchObject({ kind: 'frame', cover: true })
    await expect(call('edit_board', { id: board.id, update: [{ id: edited.arrows[0].id, endTip: 'star' }] })).rejects.toThrow()
    const shaped = await call('edit_board', { id: board.id, add: [{ ref: 's', kind: 'shape', shape: 'ellipse', fill: 'none', border: 3, dash: 'dashed', x: 0, y: 600 }] })
    expect(shaped.elements.find((e: { id: string }) => e.id === shaped.refs.s)).toMatchObject({ fill: 'none', border: 3, dash: 'dashed' })
    await call('edit_board', { id: board.id, remove: [shaped.refs.s] })
    const changed = await call('edit_board', { id: board.id, update: [{ id: edited.refs.note, text: 'Ask Ana on Monday', x: 500 }], remove: [edited.refs.plan] })
    expect(changed.elements.map((e: { kind: string; text?: string }) => e.text ?? e.kind)).toEqual(['frame', 'Ask Ana on Monday'])
    expect(changed.elements[1].x).toBe(500)
    expect(changed.arrows).toEqual([])

    const flow = await call('edit_board', { id: board.id, mermaid: 'graph LR\n  A[Idea] --> B{Launch plan?}\n  B -->|yes| C[Launch plan]' })
    const kinds = flow.elements.map((e: { kind: string }) => e.kind)
    expect(kinds.filter((k: string) => k === 'shape')).toHaveLength(2)
    expect(flow.elements.find((e: { kind: string }) => e.kind === 'card').object.id).toBe(page.id)
    expect(flow.arrows.map((a: { label?: string }) => a.label ?? '')).toEqual(['', 'yes'])
    const mermaid = await call('get_board', { id: board.id, format: 'mermaid' })
    expect(mermaid.mermaid).toMatch(/^flowchart (LR|TD)/)
    expect(mermaid.mermaid).toContain('"Launch plan"')
    const laid = await call('edit_board', { id: board.id, layout: 'down' })
    const ys = ['Idea', 'Launch plan?'].map((t) => laid.elements.find((e: { text?: string }) => e.text === t).y)
    expect(ys[0]).toBeLessThan(ys[1])

    const canvas = await call('get_board', { id: board.id, format: 'canvas' })
    expect(canvas.nodes.find((n: { type: string }) => n.type === 'group').label).toBe('Q1')
    expect(canvas.nodes.some((n: { text?: string }) => n.text === `[Launch plan](https://notes.example/o/${page.id})`)).toBe(true)
    const copy = await call('create_object', { type: 'Whiteboard', title: 'Copy' })
    const imported = await call('edit_board', { id: copy.id, canvas })
    expect(imported.elements.length).toBe(canvas.nodes.length)
    expect(imported.elements.filter((e: { kind: string }) => e.kind === 'card')[0].object.id).toBe(page.id)
    expect(imported.arrows).toHaveLength(canvas.edges.length)

    await expect(call('edit_board', { id: page.id, add: [] })).rejects.toThrow('not a whiteboard')
    await expect(call('edit_board', { id: board.id, add: [{ kind: 'card', object: 'Nothing like this' }] })).rejects.toThrow('no object')
    await expect(call('edit_board', { id: board.id, arrows: [{ from: 'x', to: 'y' }] })).rejects.toThrow('no element')
    await expect(call('edit_board', { id: board.id, mermaid: 'pie title Pets' })).rejects.toThrow('flowcharts')
  })

  it('tags objects, and sets and clears their icon and color', async () => {
    const { store, call } = await setup()
    const existing = await call('create_object', { type: 'Tag', title: 'Books' })
    const tagCount = () => store.listObjects('tag:s').length
    const before = tagCount()

    // A tag the space has is reused, whatever the case.
    const book = await call('create_object', { type: 'Book', title: 'Dune', tags: ['books'] })
    expect(book.tags).toEqual(['Books'])
    expect(store.getObject(book.id)!.tagIds).toEqual([existing.id])
    expect(tagCount()).toBe(before)

    // New tags are made, nested ones level by level; adding keeps the tags it had.
    await call('update_object', { id: book.id, tags: ['sci-fi', 'reading/2026'] })
    expect((await call('get_object', { id: book.id })).tags).toEqual(['Books', 'sci-fi', 'reading/2026'])
    expect(tagCount()).toBe(before + 3)

    // Removing takes off only those; a nested tag by path or by its own title.
    await call('update_object', { id: book.id, tags: ['Books', '2026'], tagsMode: 'remove' })
    expect((await call('get_object', { id: book.id })).tags).toEqual(['sci-fi'])
    await call('update_object', { id: book.id, tags: ['Books', 'reading/2026'], tagsMode: 'replace' })
    expect((await call('get_object', { id: book.id })).tags).toEqual(['Books', 'reading/2026'])
    expect(tagCount()).toBe(before + 3)

    // Icon and color, on a tag and on any object; null clears the color.
    await call('update_object', { id: existing.id, icon: 'ph:book-open', color: 'emerald' })
    let tag = await call('get_object', { id: existing.id })
    expect([tag.icon, tag.color]).toEqual(['ph:book-open', 'emerald'])
    await call('update_object', { id: existing.id, color: null })
    tag = await call('get_object', { id: existing.id })
    expect([tag.icon, tag.color]).toEqual(['ph:book-open', null])
    const emoji = await call('update_object', { id: book.id, icon: '📚', color: 'rose' })
    expect([emoji.icon, emoji.color]).toEqual(['📚', 'rose'])
    expect(store.getObject(book.id)!.icon).toEqual({ kind: 'emoji', value: '📚' })

    await expect(call('update_object', { id: book.id, icon: 'ph:not-an-icon' })).rejects.toThrow(/unknown icon "ph:not-an-icon".*phosphoricons\.com/)
    await expect(call('update_object', { id: book.id, icon: 'bookz' })).rejects.toThrow(/unknown icon/)
    await expect(call('update_object', { id: book.id, icon: 'My books' })).rejects.toThrow(/is not an icon/)
    await expect(call('update_object', { id: book.id, color: 'mauve' })).rejects.toThrow(/color/)
  })

  it('sends each space’s instructions on connect, and recall gives them with the context objects', async () => {
    const { store, connect, call, app } = await setup()
    const space = store.getSpace('s')!
    const about = await call('create_object', { type: 'Page', title: 'About me', markdown: 'I read sci-fi in Portuguese.' })
    await call('create_object', { type: 'Book', title: 'Dune', markdown: 'Spice and sand.' })
    // Instructions are set by owners over HTTP; marking context is open to members.
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    const put = await owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instructions: 'Save quotes as Echo.' }) })
    expect(put.status).toBe(200)
    expect(store.getSpace('s')!.agents).toEqual({ instructions: 'Save quotes as Echo.' })
    await call('set_agent_context', { id: about.id, on: true })
    expect(store.getSpace('s')!.agents).toEqual({ instructions: 'Save quotes as Echo.', context: [about.id] })
    expect(store.getSpace('s')!.sidebar).toEqual(space.sidebar)

    const fresh = await connect((asUser(app, store, { username: 'later', spaces: ['s'] })).secret)
    expect(fresh.getInstructions()).toMatch(/## Notes \(the default space\)\nSave quotes as Echo\./)
    const recall = await call('recall', { topic: 'spice' })
    expect(recall).toMatchObject({ space: 'Notes', instructions: 'Save quotes as Echo.', context: [{ id: about.id, title: 'About me', text: 'I read sci-fi in Portuguese.' }], related: [{ title: 'Dune' }] })
    expect((await call('get_object', { id: about.id })).agentContext).toBe(true)
    // Settings sent again keep the context unless they name it.
    await owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instructions: '' }) })
    expect(store.getSpace('s')!.agents).toEqual({ context: [about.id] })
  })

  it('records the agent behind each write, and queries find what agents wrote', async () => {
    const { store, call, app } = await setup()
    const made = await call('create_object', { type: 'Page', title: 'Agent notes' })
    expect(made).toMatchObject({ createdBy: 'arie (arie)', createdVia: 'test', updatedVia: 'test' })
    expect(store.objectActivity(made.id)).toEqual([expect.objectContaining({ kind: 'created', via: 'test' })])
    // The user editing it in the app clears updatedVia; createdVia stays.
    const arie = store.listUsers().find((u) => u.username === 'arie')!
    const { runAs } = await import('../src/actor.ts')
    runAs(arie.id, () => store.putObject({ ...store.getObject(made.id)!, title: 'My notes' }))
    expect(store.getObject(made.id)).toMatchObject({ createdVia: 'test', updatedBy: arie.id })
    expect(store.getObject(made.id)!.updatedVia).toBeUndefined()
    const page = store.listTypes('s').find((t) => t.system === 'page')!
    runAs(arie.id, () => store.putObject(newObject(page, { title: 'By hand' }, 'by-hand', AT)))
    const byAgents = await call('query', { types: ['Page'], where: [{ field: 'createdVia', operator: 'is-not-empty' }] })
    expect(byAgents.objects.map((o: { title: string }) => o.title)).toEqual(['My notes'])
    void app
  })

  it('moves objects to the trash and back, never deleting them', async () => {
    const { store, call } = await setup()
    const made = await call('create_object', { type: 'Page', title: 'Echo' })
    expect(await call('trash_object', { id: made.id })).toMatchObject({ trashed: true })
    expect(store.getObject(made.id)!.deletedAt).toBe(AT)
    await expect(call('get_object', { id: made.id })).rejects.toThrow('no object')
    expect(store.objectActivity(made.id)[0]).toMatchObject({ kind: 'trashed', via: 'test' })
    expect(await call('restore_object', { id: made.id })).toMatchObject({ title: 'Echo' })
    expect(store.getObject(made.id)!.deletedAt).toBeUndefined()
  })

  it('creates and changes types: description, properties, rules', async () => {
    const { call } = await setup()
    const made = await call('create_type', {
      name: 'Craft',
      plural: 'Crafts',
      description: 'Practical how-tos.',
      icon: 'ph:magic-wand',
      color: 'purple',
      rules: { tags: true },
      properties: [
        { name: 'Time', kind: 'select', options: ['1 min', '5 min', '1 min'] },
        { name: 'Source', kind: 'url' },
        { name: 'Inspired by', kind: 'relation', to: ['Book'], multiple: true },
        { name: 'Steps', kind: 'text', required: true },
      ],
    })
    expect(made).toMatchObject({ name: 'Craft', plural: 'Crafts', description: 'Practical how-tos.', rules: { tags: true }, objects: 0 })
    expect(made.properties.map((p: { name: string; kind: string }) => `${p.name}:${p.kind}`)).toEqual(['Notes:rich-text', 'Time:select', 'Source:url', 'Inspired by:relation', 'Steps:text'])
    expect(made.properties.find((p: { name: string }) => p.name === 'Time').options).toEqual(['1 min', '5 min'])
    expect(made.properties.find((p: { name: string }) => p.name === 'Steps').required).toBe(true)
    await expect(call('create_object', { type: 'Craft', title: 'No tag', properties: { Steps: 'x' } })).rejects.toThrow('Craft rules')
    expect(await call('create_object', { type: 'Craft', title: 'Glamour', tags: ['spell'], properties: { Steps: 'x', Time: '1 min' } })).toMatchObject({ properties: { Time: '1 min' } })
    await expect(call('create_type', { name: 'craft' })).rejects.toThrow('already has a type')
    await expect(call('create_type', { name: 'X', properties: [{ name: 'Y', kind: 'relation', to: ['Nope'] }] })).rejects.toThrow('unknown type')
    const changed = await call('update_type', { type: 'Craft', description: 'How-tos.', rules: { tags: false, cover: true }, properties: [{ name: 'Level', kind: 'number' }] })
    expect(changed).toMatchObject({ description: 'How-tos.', rules: { cover: true } })
    expect(changed.properties.map((p: { name: string }) => p.name)).toContain('Level')
    await expect(call('update_type', { type: 'Craft', properties: [{ name: 'level', kind: 'text' }] })).rejects.toThrow('already has a property')
  })

  it('adds formulas and rollups by property names, and refuses ones that do not read', async () => {
    const { store, call } = await setup()
    await call('create_type', { name: 'Chore', properties: [{ name: 'Hours', kind: 'number' }, { name: 'Done', kind: 'checkbox' }] })
    const made = await call('create_type', {
      name: 'Project',
      properties: [
        { name: 'Budget', kind: 'number' },
        // A rollup can use a relation added after it in the same call; a formula, the formulas before it.
        { name: 'Spent', kind: 'rollup', relation: 'Chores', property: 'Hours', fn: 'sum' },
        { name: 'Chores', kind: 'relation', to: ['Chore'], multiple: true },
        { name: 'Left', kind: 'formula', formula: '{Budget} - {Spent}' },
        { name: 'How many', kind: 'rollup', relation: 'chores' },
        { name: 'Progress', kind: 'rollup', relation: 'Chores', property: 'Done', fn: 'percent_checked' },
      ],
    })
    expect(made.properties.filter((p: { kind: string }) => p.kind === 'formula').map((p: { name: string; formula: string }) => `${p.name}: ${p.formula}`)).toEqual([
      'Spent: sum({Chores.Hours})',
      'Left: {Budget} - {Spent}',
      'How many: count({Chores})',
      'Progress: if(count({Chores.Done}) > 0, round(sum({Chores.Done}) / count({Chores.Done}) * 100))',
    ])
    // Stored with ids, so renaming a property keeps it working.
    const project = store.listTypes('s').find((t) => t.name === 'Project')!
    expect(project.properties.find((p) => p.name === 'Spent')).toMatchObject({ kind: 'formula', expression: `sum({${project.properties.find((p) => p.name === 'Chores')!.id}.${store.listTypes('s').find((t) => t.name === 'Chore')!.properties.find((p) => p.name === 'Hours')!.id}})` })

    const empty = await call('create_object', { type: 'Project', title: 'Empty', properties: { Budget: 10 } })
    expect((await call('get_object', { id: empty.id })).properties).toMatchObject({ Budget: 10, Left: 10, Spent: 0, 'How many': 0 })
    expect((await call('get_object', { id: empty.id })).properties.Progress).toBeUndefined()
    await call('create_object', { type: 'Chore', title: 'Paint', properties: { Hours: 3, Done: true } })
    await call('create_object', { type: 'Chore', title: 'Sand', properties: { Hours: 1.5 } })
    await call('create_object', { type: 'Chore', title: 'Clean', properties: { Hours: 0.5 } })
    const house = await call('create_object', { type: 'Project', title: 'House', properties: { Budget: 8, Chores: ['Paint', 'Sand', 'Clean'] } })
    expect((await call('get_object', { id: house.id })).properties).toMatchObject({ Left: 3, Spent: 5, 'How many': 3, Progress: 33 })
    const big = await call('query', { types: ['Project'], where: [{ field: 'Spent', operator: 'gt', value: 1 }] })
    expect(big.objects.map((o: { title: string }) => o.title)).toEqual(['House'])

    await call('update_type', { type: 'Project', properties: [{ name: 'Average', kind: 'rollup', relation: 'Chores', property: 'Hours', fn: 'avg' }, { name: 'Label', kind: 'formula', formula: 'upper({Title})' }] })
    expect((await call('get_object', { id: house.id })).properties).toMatchObject({ Average: 5 / 3, Label: 'HOUSE' })

    // Bad syntax, unknown fields and functions, wrong rollups: refused, the type unchanged.
    const before = store.getType(project.id)
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'X', kind: 'formula', formula: '{Budget} *' }] })).rejects.toThrow('the formula "X" ({Budget} *) does not work')
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'X', kind: 'formula', formula: '{Nope} + 1' }] })).rejects.toThrow('There is no field “Nope”')
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'X', kind: 'formula', formula: 'frobnicate({Budget})' }] })).rejects.toThrow('Unknown function')
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'X', kind: 'formula', formula: '{X} + 1' }] })).rejects.toThrow('There is no field “X”')
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'X', kind: 'formula' }] })).rejects.toThrow('needs an expression')
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'X', kind: 'rollup', relation: 'Budget', property: 'Hours' }] })).rejects.toThrow('one of Project\'s relations (Chores)')
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'X', kind: 'rollup', relation: 'Chores', property: 'Nope', fn: 'sum' }] })).rejects.toThrow('There is no field “Chores.Nope”')
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'X', kind: 'rollup', relation: 'Chores', property: 'Hours', fn: 'percent_checked' }] })).rejects.toThrow('percent_checked needs a checkbox')
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'X', kind: 'rollup', relation: 'Chores', fn: 'sum' }] })).rejects.toThrow('needs "property"')
    await expect(call('update_type', { type: 'Project', properties: [{ name: 'Spent', kind: 'formula', formula: '1' }] })).rejects.toThrow('already has a property')
    await expect(call('create_type', { name: 'Twice', properties: [{ name: 'A', kind: 'number' }, { name: 'a', kind: 'formula', formula: '1' }] })).rejects.toThrow('already has a property')
    expect(store.getType(project.id)).toEqual(before)
    // Setting a formula's value stays refused.
    await expect(call('update_object', { id: house.id, properties: { Spent: 1 } })).rejects.toThrow('could not set Spent')
  })

  it('computes formulas for agents from the related objects they may see', async () => {
    const { store, call, app } = await setup()
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    await call('create_type', { name: 'Job', properties: [{ name: 'Secret', kind: 'text' }, { name: 'Hours', kind: 'number' }] })
    await call('create_type', { name: 'Project', properties: [{ name: 'Jobs', kind: 'relation', to: ['Job'], multiple: true }] })
    await call('create_object', { type: 'Job', title: 'Open job', properties: { Secret: 'public', Hours: 1 } })
    await call('create_object', { type: 'Job', title: 'Hidden job', properties: { Secret: 'classified', Hours: 5 }, tags: ['private'] })
    const both = await call('create_object', { type: 'Project', title: 'Both', properties: { Jobs: ['Open job', 'Hidden job'] } })
    await call('create_object', { type: 'Project', title: 'Hidden only', properties: { Jobs: ['Hidden job'] } })
    await call('create_object', { type: 'Project', title: 'Open only', properties: { Jobs: ['Open job'] } })
    const privateTag = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'private')!
    const settings = (body: unknown) => owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect((await settings({ hiddenTagIds: [privateTag.id] })).status).toBe(200)
    // Added after the job is hidden: an agent writing a formula must not read through to it.
    await call('update_type', {
      type: 'Project',
      properties: [
        { name: 'Secrets', kind: 'formula', formula: 'join({Jobs.Secret})' },
        { name: 'Names', kind: 'formula', formula: 'join({Jobs})' },
        { name: 'Spent', kind: 'rollup', relation: 'Jobs', property: 'Hours', fn: 'sum' },
      ],
    })
    const read = await call('get_object', { id: both.id })
    expect(read.properties).toMatchObject({ Secrets: 'public', Names: 'Open job', Spent: 1 })
    expect(JSON.stringify(read)).not.toContain('classified')
    expect(JSON.stringify(read)).not.toContain('Hidden job')

    const titles = (result: { objects: { title: string }[] }) => result.objects.map((o) => o.title)
    expect(titles(await call('query', { types: ['Project'], where: [{ field: 'Secrets', operator: 'contains', value: 'classified' }] }))).toEqual([])
    expect(titles(await call('query', { types: ['Project'], where: [{ field: 'Spent', operator: 'gt', value: 2 }] }))).toEqual([])
    expect(titles(await call('query', { types: ['Project'], where: [{ field: 'Jobs.Secret', operator: 'contains', value: 'classified' }] }))).toEqual([])
    // Hidden only reads 0 for agents, the least; with the hidden job it would be 5, above Open only.
    expect(titles(await call('query', { types: ['Project'], sort: [{ field: 'Spent', direction: 'asc' }] }))[0]).toBe('Hidden only')

    // The app still reads every related object for the user.
    const project = store.listTypes('s').find((t) => t.name === 'Project')!
    const spent = project.properties.find((p) => p.name === 'Spent')!
    const res = await owner.request('/api/spaces/s/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: { typeIds: [project.id], filter: { kind: 'group', operator: 'and', items: [{ kind: 'filter', field: spent.id, operator: 'gt', value: { kind: 'literal', value: 2 } }] } } }),
    })
    expect(((await res.json()) as { title: string }[]).map((o) => o.title).sort()).toEqual(['Both', 'Hidden only'])
  })

  it('refuses a field read through a relation when several of its target types have it', async () => {
    const { call } = await setup()
    await call('create_type', { name: 'Chore', properties: [{ name: 'Hours', kind: 'number' }] })
    await call('create_type', { name: 'Errand', properties: [{ name: 'Hours', kind: 'number' }] })
    await call('create_type', { name: 'Idea', properties: [{ name: 'Score', kind: 'number' }] })
    await call('create_type', {
      name: 'Plan',
      properties: [
        { name: 'Anything', kind: 'relation', multiple: true },
        { name: 'Work', kind: 'relation', to: ['Chore', 'Errand'], multiple: true },
        { name: 'Mixed', kind: 'relation', to: ['Chore', 'Idea'], multiple: true },
      ],
    })
    // A relation to any type: a type made later with its own Hours would be left out, so its fields are refused.
    await expect(call('update_type', { type: 'Plan', properties: [{ name: 'X', kind: 'rollup', relation: 'Anything', property: 'Hours', fn: 'sum' }] })).rejects.toThrow(/Anything can point to any type/)
    await expect(call('update_type', { type: 'Plan', properties: [{ name: 'X', kind: 'rollup', relation: 'Anything', property: 'Score', fn: 'sum' }] })).rejects.toThrow(/Anything can point to any type/)
    await expect(call('update_type', { type: 'Plan', properties: [{ name: 'X', kind: 'formula', formula: 'max({Anything.Score})' }] })).rejects.toThrow(/Anything can point to any type/)
    await expect(call('update_type', { type: 'Plan', properties: [{ name: 'X', kind: 'rollup', relation: 'Work', property: 'Hours', fn: 'sum' }] })).rejects.toThrow(/Work\.Hours.*Chore.*Errand/)
    await expect(call('update_type', { type: 'Plan', properties: [{ name: 'X', kind: 'formula', formula: 'max({Work.Hours}) + 1' }] })).rejects.toThrow(/Work\.Hours/)
    // One target type with the field: fine; counts and titles are never ambiguous.
    const ok = await call('update_type', {
      type: 'Plan',
      properties: [
        { name: 'Mixed hours', kind: 'rollup', relation: 'Mixed', property: 'Hours', fn: 'sum' },
        { name: 'Work count', kind: 'rollup', relation: 'Work' },
        { name: 'Work titles', kind: 'formula', formula: 'join({Work.Title})' },
        { name: 'All count', kind: 'rollup', relation: 'Anything' },
        { name: 'All titles', kind: 'formula', formula: 'join({Anything.Title})' },
      ],
    })
    expect(ok.properties.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(['Mixed hours', 'Work count', 'Work titles', 'All count', 'All titles']))
  })

  it('refuses rollups of formulas that may give another kind of value', async () => {
    const { call } = await setup()
    await call('create_type', {
      name: 'Chore',
      properties: [
        { name: 'Hours', kind: 'number' },
        { name: 'Done', kind: 'checkbox' },
        { name: 'Maybe hours', kind: 'formula', formula: 'if({Done}, {Hours}, "n/a")' },
        { name: 'Text first', kind: 'formula', formula: 'if({Done}, "n/a", {Hours})' },
        { name: 'Deep', kind: 'formula', formula: '{Maybe hours}' },
        { name: 'Sure hours', kind: 'formula', formula: 'if({Done}, {Hours}, 0)' },
        { name: 'Done hours', kind: 'formula', formula: 'if({Done}, {Hours})' },
        { name: 'Ticked', kind: 'formula', formula: 'if({Done}, true, false)' },
        { name: 'Maybe ticked', kind: 'formula', formula: 'if({Hours} > 1, {Done}, "no")' },
      ],
    })
    await call('create_type', { name: 'Plan', properties: [{ name: 'Chores', kind: 'relation', to: ['Chore'], multiple: true }] })
    const rollup = (property: string, fn: string) => call('update_type', { type: 'Plan', properties: [{ name: `${fn} ${property}`, kind: 'rollup', relation: 'Chores', property, fn }] })
    await expect(rollup('Maybe hours', 'sum')).rejects.toThrow(/"Maybe hours" can give .*number.*text/)
    await expect(rollup('Text first', 'sum')).rejects.toThrow(/"Text first" can give/)
    await expect(rollup('Deep', 'avg')).rejects.toThrow(/"Deep" can give/)
    await expect(rollup('Maybe ticked', 'percent_checked')).rejects.toThrow(/"Maybe ticked" can give/)
    // Every branch a number (or nothing), or a checkbox: saved; counting reads any.
    for (const [property, fn] of [['Sure hours', 'sum'], ['Done hours', 'max'], ['Ticked', 'percent_checked'], ['Maybe hours', 'count']] as const) await rollup(property, fn)
  })

  it('refuses rollups of a related formula that reads through another relation', async () => {
    const { call } = await setup()
    await call('create_type', { name: 'Part', properties: [{ name: 'Hours', kind: 'number' }] })
    await call('create_type', {
      name: 'Job',
      properties: [
        { name: 'Parts', kind: 'relation', to: ['Part'], multiple: true },
        { name: 'Own', kind: 'number' },
        { name: 'Estimate', kind: 'formula', formula: 'sum({Parts.Hours})' },
        { name: 'Part names', kind: 'formula', formula: 'join({Parts})' },
        { name: 'Padded', kind: 'formula', formula: '{Estimate} + 1' },
        { name: 'Double', kind: 'formula', formula: '{Own} * 2' },
      ],
    })
    await call('create_type', { name: 'Project', properties: [{ name: 'Jobs', kind: 'relation', to: ['Job'], multiple: true }] })
    const add = (property: Record<string, unknown>) => call('update_type', { type: 'Project', properties: [{ name: 'X', ...property }] })
    await expect(add({ kind: 'rollup', relation: 'Jobs', property: 'Estimate', fn: 'sum' })).rejects.toThrow(/Job's "Estimate" reads another relation.*queries read one/)
    await expect(add({ kind: 'rollup', relation: 'Jobs', property: 'Padded', fn: 'max' })).rejects.toThrow(/reads another relation/)
    await expect(add({ kind: 'formula', formula: 'join({Jobs.Part names})' })).rejects.toThrow(/reads another relation/)
    // A related formula of its own fields is fine.
    await add({ kind: 'rollup', relation: 'Jobs', property: 'Double', fn: 'sum' })
  })

  it('refuses rollups of fields whose kind does not fit, and related text blocks', async () => {
    const { store, call } = await setup()
    await call('create_type', { name: 'Chore', properties: [{ name: 'Hours', kind: 'number' }, { name: 'Label', kind: 'text' }, { name: 'Due', kind: 'date' }, { name: 'Done', kind: 'checkbox' }, { name: 'Twice', kind: 'formula', formula: '{Hours} * 2' }] })
    await call('create_type', { name: 'Plan', properties: [{ name: 'Chores', kind: 'relation', to: ['Chore'], multiple: true }, { name: 'Anything', kind: 'relation', multiple: true }] })
    const notes = store.listTypes('s').find((t) => t.name === 'Chore')!.properties.find((p) => p.kind === 'rich-text')!
    const rollup = (property: string, fn: string, relation = 'Chores') => call('update_type', { type: 'Plan', properties: [{ name: `${fn} ${property}`, kind: 'rollup', relation, property, fn }] })
    await expect(rollup('Label', 'sum')).rejects.toThrow('sum needs a number; "Label" is text')
    await expect(rollup('Label', 'avg')).rejects.toThrow('avg needs a number')
    await expect(rollup('Done', 'sum')).rejects.toThrow('sum needs a number; "Done" is checkbox')
    await expect(rollup('Label', 'max')).rejects.toThrow('max needs a number or a date')
    await expect(rollup('Hours', 'percent_checked')).rejects.toThrow('percent_checked needs a checkbox; "Hours" is number')
    await expect(rollup(notes.name, 'count')).rejects.toThrow(/Text blocks/)
    // Unrestricted relations: refused before the kind matters.
    await expect(rollup('Hours', 'percent_checked', 'Anything')).rejects.toThrow(/can point to any type/)
    await expect(rollup('Label', 'sum', 'Anything')).rejects.toThrow(/can point to any type/)
    // A related text block by id, written by hand, is refused like one of the type's own.
    await expect(call('update_type', { type: 'Plan', properties: [{ name: 'X', kind: 'formula', formula: `count({Chores.${notes.id}})` }] })).rejects.toThrow(/Text blocks/)
    // Built-in fields of the related objects are checked the same way.
    await expect(rollup('Title', 'sum')).rejects.toThrow('sum needs a number; "Title" is text')
    await expect(rollup('Title', 'percent_checked')).rejects.toThrow('percent_checked needs a checkbox; "Title" is text')
    await expect(rollup('Created', 'avg')).rejects.toThrow('avg needs a number; "Created" is date')
    for (const [property, fn] of [['Created', 'max'], ['Date', 'min'], ['Title', 'count']] as const) await rollup(property, fn)
    // What fits is saved: a formula giving a number sums, dates have a max, anything counts.
    for (const [property, fn] of [['Hours', 'sum'], ['Twice', 'avg'], ['Due', 'max'], ['Hours', 'min'], ['Done', 'percent_checked'], ['Label', 'count']] as const) await rollup(property, fn)
  })

  it('refuses template-only functions in property formulas', async () => {
    const { call } = await setup()
    await expect(call('create_type', { name: 'Meeting', properties: [{ name: 'Who', kind: 'formula', formula: 'ask("Name")' }] })).rejects.toThrow('only known in templates')
    await expect(call('create_type', { name: 'Meeting', properties: [{ name: 'Has', kind: 'formula', formula: 'has("Due")' }] })).rejects.toThrow('only known in templates')
    await expect(call('create_type', { name: 'Meeting', properties: [{ name: 'Me', kind: 'formula', formula: 'me' }] })).rejects.toThrow('only known in templates')
  })

  it('does not put suggested instructions in a daily note hidden from agents', async () => {
    const { store, call, app } = await setup()
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    const written = await call('write_daily_note', { markdown: 'First entry' })
    await call('create_object', { type: 'Page', title: 'Tagged', tags: ['private'] })
    const privateTag = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'private')!
    store.putObject({ ...store.getObject(written.id)!, tagIds: [privateTag.id] })
    expect((await owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hiddenTagIds: [privateTag.id] }) })).status).toBe(200)
    await expect(call('write_daily_note', { markdown: 'More' })).rejects.toThrow('hidden from agents')
    await expect(call('suggest_agent_instructions', { instructions: 'Read About me first.' })).rejects.toThrow('hidden from agents')
    expect(JSON.stringify(store.getObject(written.id)!.content)).not.toContain('Read About me first')
  })

  it('writes a suggestion into the day it checked, even when the clock passes midnight', async () => {
    // 23:59:59 in São Paulo on Oct 19; every later reading of the clock is past midnight.
    let reads = 0
    const { store, call, app } = await setup({ now: () => (reads++ === 0 ? '2026-10-20T02:59:59.000Z' : '2026-10-20T03:00:30.000Z') })
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    await call('create_object', { type: 'Page', title: 'Tagged', tags: ['private'] })
    const privateTag = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'private')!
    const daily = store.getType(builtinTypeId('s', 'daily-note'))!
    const next = store.putObject(newObject(daily, { title: 'Oct 20', date: { start: '2026-10-20T00:00:00.000Z', resolution: 'day' }, tagIds: [privateTag.id] }, 'oct-20', AT))
    expect((await owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hiddenTagIds: [privateTag.id] }) })).status).toBe(200)
    reads = 0
    const suggested = await call('suggest_agent_instructions', { instructions: 'Read About me first.' })
    expect(JSON.stringify(store.getObject(next.id)!.content)).not.toContain('Read About me first')
    const written = store.getObject(suggested.dailyNoteId)!
    expect(written.date?.start).toBe('2026-10-19T00:00:00.000Z')
    expect(JSON.stringify(written.content)).toContain('Read About me first')
  })

  it('does not make today’s note for a suggestion when its template would hide it from agents', async () => {
    const { store, call, app } = await setup()
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    await call('create_object', { type: 'Page', title: 'Tagged', tags: ['private'] })
    const privateTag = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'private')!
    const daily = store.getType(builtinTypeId('s', 'daily-note'))!
    store.putObject(newObject(daily, { title: 'Day', tagIds: [privateTag.id], template: { kind: 'template', name: 'Day', default: true } }, 'day-template', AT))
    expect((await owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hiddenTagIds: [privateTag.id] }) })).status).toBe(200)
    expect((await call('get_daily_note')).id).toBeNull()
    await expect(call('suggest_agent_instructions', { instructions: 'Read About me first.' })).rejects.toThrow('hidden from agents')
    expect(store.findObjectOnDay(daily.id, '2026-10-19')).toBeUndefined()
  })

  it('reads the agent settings and suggests instructions without applying them', async () => {
    const { store, call, app } = await setup()
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    const about = await call('create_object', { type: 'Page', title: 'About me' })
    const secret = await call('create_object', { type: 'Page', title: 'Diary', tags: ['private'] })
    const privateTag = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'private')!
    const settings = (body: unknown) => owner.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect((await settings({ instructions: 'Read About me first.', hiddenTagIds: [privateTag.id], context: [about.id, secret.id] })).status).toBe(200)
    expect(await call('get_agent_settings')).toEqual({
      space: 'Notes',
      instructions: 'Read About me first.',
      readOnly: false,
      context: [{ id: about.id, title: 'About me' }],
      owner: true,
      changedIn: expect.stringContaining('Settings › Agents'),
    })

    const suggested = await call('suggest_agent_instructions', { instructions: 'Read About me first.\nSave quotes as Echo.', reason: 'Quotes ended up as pages.' })
    expect(suggested).toMatchObject({ applied: false, dailyNoteId: expect.any(String) })
    expect(store.getSpace('s')!.agents).toMatchObject({ instructions: 'Read About me first.', hiddenTagIds: [privateTag.id] })
    const [item] = await call('list_inbox')
    expect(item).toMatchObject({ channel: 'agent' })
    expect(item.text).toContain('Suggested instructions for agents in Notes')
    expect(item.text).toContain('Save quotes as Echo.')
    expect(item.text).toContain('Why: Quotes ended up as pages.')
    await expect(call('suggest_agent_instructions', { instructions: '  ' })).rejects.toThrow('instructions are required')
    await expect(call('suggest_agent_instructions', { instructions: 'x'.repeat(8001) })).rejects.toThrow('at most')

    // A read-only space: the settings read, suggestions and formulas are refused.
    await settings({ instructions: 'Read About me first.', readOnly: true })
    expect(await call('get_agent_settings')).toMatchObject({ readOnly: true, instructions: 'Read About me first.' })
    await expect(call('suggest_agent_instructions', { instructions: 'More.' })).rejects.toThrow('read-only for agents')
    await expect(call('create_type', { name: 'Sum', properties: [{ name: 'One', kind: 'formula', formula: '1' }] })).rejects.toThrow('read-only for agents')
    await expect(call('update_type', { type: 'Book', properties: [{ name: 'Twice', kind: 'formula', formula: '{Rating} * 2' }] })).rejects.toThrow('read-only for agents')
    expect(store.getType('book')!.properties.map((p) => p.name)).not.toContain('Twice')
  })

  it('enforces type rules on agent writes, with what is missing', async () => {
    const { store, call, app } = await setup()
    const book = store.listTypes('s').find((t) => t.name === 'Book')!
    const owner = asUser(app, store, { username: 'owner', spaces: ['s'] })
    await owner.request(`/api/types/${book.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...book, description: 'Always with a cover.', properties: book.properties.map((p) => (p.id === 'author' ? { ...p, required: true } : p)), rules: { cover: true, tags: true, nope: true } }) })
    expect(store.getType(book.id)!.rules).toEqual({ cover: true, tags: true })
    const types = await call('list_types')
    expect(types.find((t: { name: string }) => t.name === 'Book')).toMatchObject({ description: 'Always with a cover.', rules: { cover: true, tags: true } })
    expect(types.find((t: { name: string }) => t.name === 'Book').properties.find((p: { name: string }) => p.name === 'Author')).toMatchObject({ required: true })
    await expect(call('create_object', { type: 'Book', title: 'Dune' })).rejects.toThrow('Book rules: Author is required; a cover is required; at least one tag is required')
    expect(store.listObjects(book.id)).toEqual([])
    const dune = await call('create_object', { type: 'Book', title: 'Dune', properties: { Author: 'Frank Herbert' }, coverUrl: 'https://example.com/dune.jpg', tags: ['sci-fi'] })
    expect(dune.typeDescription).toBe('Always with a cover.')
    await expect(call('update_object', { id: dune.id, coverUrl: null })).rejects.toThrow('a cover is required')
    // A token's HTTP write is held to them too; the app (a session) is not.
    const bad = await owner.request('/api/objects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ typeId: book.id, title: 'Nope' }) })
    expect(bad.status).toBe(422)
  })

  it('hides spaces and tagged objects from agents, and keeps read-only spaces unchanged', async () => {
    const { store, call, app, connect } = await setup()
    const owner = asUser(app, store, { username: 'owner', spaces: ['s', 'x'] })
    const agent = await connect(owner.secret)
    const callAs = async (name: string, args: Record<string, unknown> = {}) => {
      const result = (await agent.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
      if (result.isError) throw new Error(result.content[0]!.text)
      return JSON.parse(result.content[0]!.text)
    }
    const health = await call('create_object', { type: 'Page', title: 'Blood test', tags: ['health/exams'] })
    const plain = await call('create_object', { type: 'Page', title: 'Blood moon', markdown: `See [@Blood test](vasta://o/${health.id})` })
    const healthTag = store.listObjects(store.listTypes('s').find((t) => t.system === 'tag')!.id).find((t) => t.title === 'health')!
    const settings = (body: unknown, space = 's') => owner.request(`/api/spaces/${space}/agents`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect((await settings({ hiddenTagIds: [healthTag.id] })).status).toBe(200)
    // The tag hides what carries it, and its nested tags'.
    expect((await call('search', { query: 'blood' })).map((o: { title: string }) => o.title)).toEqual(['Blood moon'])
    await expect(call('get_object', { id: health.id })).rejects.toThrow('no object')
    await expect(call('get_object', { id: healthTag.id })).rejects.toThrow('no object')
    expect((await call('query', { types: ['Page'] })).objects.map((o: { title: string }) => o.title)).toEqual(['Blood moon'])
    expect((await call('get_object', { id: plain.id })).backlinks).toBeUndefined()
    await expect(call('update_object', { id: health.id, title: 'x' })).rejects.toThrow('no object')

    // Read-only: reads work, writes are refused.
    await settings({ readOnly: true })
    expect(await call('list_spaces')).toEqual([{ id: 's', name: 'Notes', default: true, readOnly: true }])
    await expect(call('create_object', { type: 'Page', title: 'No' })).rejects.toThrow('read-only for agents')
    await expect(call('update_object', { id: plain.id, title: 'No' })).rejects.toThrow('read-only for agents')
    await expect(call('trash_object', { id: plain.id })).rejects.toThrow('read-only for agents')
    expect((await call('get_object', { id: plain.id })).title).toBe('Blood moon')

    // A hidden space is gone for agents; the default falls to another space.
    await settings({ hidden: true }, 's')
    expect(await callAs('list_spaces')).toEqual([{ id: 'x', name: 'Not mine', default: true }])
    await expect(callAs('get_object', { id: plain.id })).rejects.toThrow('no object')
    await expect(callAs('search', { query: 'blood', space: 'Notes' })).rejects.toThrow('unknown space')
    // Only owners change these.
    const member = asUser(app, store, { username: 'member', spaces: [] })
    store.putMember({ spaceId: 's', userId: member.user.id, role: 'editor', createdAt: AT })
    expect((await member.request('/api/spaces/s/agents', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(403)
  })
})
