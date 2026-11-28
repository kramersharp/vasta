// Viewers: members who read a space and comment in it, and change nothing else. The store refuses
// their writes whatever the path (REST, sync pushes, rich text, MCP, captures, tokens); the HTTP
// routes answer early. See docs/accounts.md#roles.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it } from 'vitest'
import {
  BODY_PROPERTY_ID,
  SYNC_PROTOCOL,
  VIEW_ONLY_REFUSAL,
  WriteRefused,
  addComment,
  builtinTypeId,
  commentsOf,
  createBuiltinTypes,
  newObject,
  type ObjectRecord,
  type ObjectType,
  type Space,
  type User,
} from '@vasta/core'
import { NodeMediaStore } from '@vasta/core/media-node'
import { NodeStore } from '@vasta/core/node'
import { Y, writeContent } from '@vasta/editor-schema/yjs'
import { AccountService } from '../src/accounts.ts'
import { currentActor, outsideActor, runAs } from '../src/actor.ts'
import { createApp } from '../src/app.ts'
import { CaptureService } from '../src/capture.ts'
import { ChangeFeed } from '../src/events.ts'
import { Device, asUser, now, paragraphs, texts } from './helpers.ts'

const at = '2026-11-20T12:00:00.000Z'
const json = (body: unknown, method = 'POST') => ({ method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
const hlc = () => `${new Date().toISOString()}-0000-device-viewer`

function setup() {
  const store = new NodeStore(':memory:')
  store.putSpace({ id: 's', name: 'Shared', sidebar: [{ id: 'pinned', name: 'Pinned', items: [] }], createdAt: at })
  for (const type of createBuiltinTypes('s', at)) store.putType(type)
  const media = new NodeMediaStore(mkdtempSync(path.join(tmpdir(), 'vasta-viewer-')))
  const feed = new ChangeFeed()
  const capture = new CaptureService({ store, media, feed, now: () => at, timeZone: 'UTC' })
  const app = createApp({ store, media, feed, capture })
  const owner = asUser(app, store, { username: 'arie', spaces: ['s'] })
  const viewer = asUser(app, store, { username: 'staff', spaces: ['s'], role: 'viewer' })
  return { store, app, owner, viewer, media }
}

/** Everything the space holds, to compare before and after refused writes. */
function snapshot(store: NodeStore) {
  const objects = store.listSpaceObjects('s').map((o) => store.getObject(o.id))
  const docs = objects.map((o) => (o ? Buffer.from(Y.encodeStateAsUpdate(store.loadText(o.id) ?? new Y.Doc())).toString('base64') : ''))
  return JSON.stringify({ space: store.getSpace('s'), types: store.listTypes('s'), objects, docs, trash: store.trashCount('s'), sources: store.listCalendarSources('s') })
}

async function made(owner: ReturnType<typeof asUser>, body: Record<string, unknown>) {
  return (await (await owner.request('/api/objects', json(body))).json()) as ObjectRecord
}

describe('viewer role', () => {
  it('reads everything in the space: objects, views, queries, comments, sync pulls', async () => {
    const { owner, viewer } = setup()
    const page = await made(owner, { typeId: builtinTypeId('s', 'page'), title: 'Handbook', content: { [BODY_PROPERTY_ID]: paragraphs('Read me') } })
    expect((await viewer.request(`/api/objects/${page.id}`)).status).toBe(200)
    expect((await viewer.request('/api/spaces/s')).status).toBe(200)
    expect((await viewer.request(`/api/types/${builtinTypeId('s', 'page')}/objects`)).status).toBe(200)
    expect((await viewer.request('/api/spaces/s/query', json({ query: { typeIds: [builtinTypeId('s', 'page')] } }))).status).toBe(200)
    expect((await viewer.request('/api/spaces/s/search?q=handbook')).status).toBe(200)
    const pulled = (await (await viewer.request(`/api/sync/pull?protocol=${SYNC_PROTOCOL}&since=0`)).json()) as { rows: { id: string }[] }
    expect(pulled.rows.some((r) => r.id === page.id)).toBe(true)
    const textAnswer = await viewer.request('/api/sync/text', json({ protocol: SYNC_PROTOCOL, objects: { [page.id]: '' } }))
    expect(textAnswer.status).toBe(200)
    // The app learns the role from the list of spaces.
    expect(await (await viewer.request('/api/spaces')).json()).toMatchObject([{ id: 's', role: 'viewer' }])
  })

  it('refuses every REST write class and leaves the space as it was', async () => {
    const { store, owner, viewer } = setup()
    const pageType = builtinTypeId('s', 'page')
    const page = await made(owner, { typeId: pageType, title: 'Handbook', content: { [BODY_PROPERTY_ID]: paragraphs('Read me') } })
    const trashed = await made(owner, { typeId: pageType, title: 'Old' })
    await owner.request(`/api/objects/${trashed.id}`, { method: 'DELETE' })
    const custom = (await (await owner.request('/api/types', json({ spaceId: 's', name: 'Policy' }))).json()) as ObjectType
    const before = snapshot(store)

    const attempts: [string, string, unknown?][] = [
      // Objects: create, change, trash, restore, delete for good, block ids, quotes, captures done.
      ['POST', '/api/objects', { typeId: pageType, title: 'Mine' }],
      ['POST', '/api/objects', { typeId: pageType, line: 'Mine too' }],
      ['PUT', `/api/objects/${page.id}`, { ...page, title: 'Changed' }],
      ['PUT', `/api/objects/${page.id}`, { ...page, content: { [BODY_PROPERTY_ID]: paragraphs('Rewritten') } }],
      ['DELETE', `/api/objects/${page.id}`],
      ['POST', `/api/objects/${trashed.id}/restore`],
      ['DELETE', `/api/objects/${trashed.id}?forever=1`],
      ['POST', `/api/objects/${page.id}/block-ids`, { field: BODY_PROPERTY_ID, path: [0] }],
      ['POST', `/api/objects/${page.id}/quotes`, { text: 'Read' }],
      ['POST', `/api/objects/${page.id}/occurrences`, { field: 'date', occurrence: '2026-11-20', scope: 'all', change: {} }],
      ['PUT', `/api/objects/${page.id}/weblink`, { url: 'https://example.com' }],
      ['POST', `/api/objects/${page.id}/refresh-link`],
      // Templates are objects too.
      ['POST', '/api/objects', { typeId: pageType, title: '', template: { kind: 'template', name: 'Meeting' } }],
      // Types and views.
      ['POST', '/api/types', { spaceId: 's', name: 'Mine' }],
      ['PUT', `/api/types/${custom.id}`, { ...custom, name: 'Renamed', views: [] }],
      ['DELETE', `/api/types/${custom.id}`],
      // The space: name, sidebar, features, agents, trash, activity, members.
      ['PUT', '/api/spaces/s', { name: 'Mine now', sidebar: [] }],
      ['POST', '/api/spaces/s/nutrition', { enabled: true }],
      ['POST', '/api/spaces/s/sprints', { enabled: true }],
      ['POST', '/api/spaces/s/agent-context', { id: page.id, on: true }],
      ['PUT', '/api/spaces/s/agents', { readOnly: true }],
      ['DELETE', '/api/spaces/s/trash'],
      ['PUT', '/api/spaces/s/activity-settings', { retentionDays: 30 }],
      ['POST', '/api/spaces/s/members', { username: 'arie', role: 'viewer' }],
      ['PUT', `/api/spaces/s/members/${owner.user.id}`, { role: 'viewer' }],
      ['DELETE', '/api/spaces/s', { name: 'Shared' }],
      // Captures, daily notes, food, files, weblinks, calendars, imports.
      ['POST', '/api/spaces/s/captures', { text: 'A thought' }],
      ['POST', '/api/spaces/s/daily-notes/2026-11-20'],
      ['POST', '/api/spaces/s/daily-notes/2026-11-20', { text: 'Written' }],
      ['POST', '/api/spaces/s/food-line', { text: 'an apple' }],
      ['POST', '/api/spaces/s/weblinks', { url: 'https://example.com' }],
      ['POST', '/api/spaces/s/calendar-sources', { name: 'Team', url: 'https://example.com/cal.ics' }],
      ['POST', '/api/spaces/s/import/capacities', { markdown: {} }],
    ]
    for (const [method, url, body] of attempts) {
      const response = await viewer.request(url, body === undefined ? { method } : json(body, method))
      expect([method, url, response.status]).toEqual([method, url, 403])
    }
    const upload = new FormData()
    upload.set('file', new File([new Uint8Array([1, 2, 3])], 'a.bin'))
    expect((await viewer.request('/api/spaces/s/files', { method: 'POST', body: upload })).status).toBe(403)
    // An import into the viewer's space is refused too (imports need an owner).
    const imported = await viewer.request('/api/import', json({ rows: [{ table: 'objects', id: 'x', record: { ...newObject(store.getType(pageType)!, { title: 'In' }, 'x', at) } }] }))
    expect(imported.status).toBe(409)
    expect(snapshot(store)).toBe(before)
    // A viewer may still leave the space.
    expect((await viewer.request(`/api/spaces/s/members/${viewer.user.id}`, { method: 'DELETE' })).status).toBe(204)
  })

  it('opens an existing daily note, without making a missing one', async () => {
    const { store, owner, viewer } = setup()
    expect((await owner.request('/api/spaces/s/daily-notes/2026-11-19', { method: 'POST' })).status).toBe(201)
    expect((await viewer.request('/api/spaces/s/daily-notes/2026-11-19', { method: 'POST' })).status).toBe(200)
    expect((await viewer.request('/api/spaces/s/daily-notes/2026-11-21', { method: 'POST' })).status).toBe(403)
    expect(store.listObjects(builtinTypeId('s', 'daily-note')).length).toBe(1)
  })

  it('lets a viewer add, change and delete their own comments, and nothing more in the same write', async () => {
    const { store, owner, viewer } = setup()
    const task = await made(owner, { typeId: builtinTypeId('s', 'task'), title: 'Policy review' })
    const get = async () => (await (await viewer.request(`/api/objects/${task.id}`)).json()) as ObjectRecord
    const object = await get()
    addComment(object, viewer.user.id, 'Question about section 2', at)
    expect((await viewer.request(`/api/objects/${task.id}`, json(object, 'PUT'))).status).toBe(200)
    expect(commentsOf(store.getObject(task.id)!).map((c) => [c.author, c.text])).toEqual([[viewer.user.id, 'Question about section 2']])

    // A comment together with an edit is refused whole.
    const sneaky = await get()
    addComment(sneaky, viewer.user.id, 'Also renaming', at)
    const refused = await viewer.request(`/api/objects/${task.id}`, json({ ...sneaky, title: 'Mine' }, 'PUT'))
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: VIEW_ONLY_REFUSAL })
    expect(store.getObject(task.id)).toMatchObject({ title: 'Policy review' })
    expect(commentsOf(store.getObject(task.id)!).length).toBe(1)
    // Others' comments stay theirs (as for every member).
    const owners = await get()
    addComment(owners, owner.user.id, 'Forged', at)
    expect((await viewer.request(`/api/objects/${task.id}`, json(owners, 'PUT'))).status).toBe(403)
  })

  it('rejects a replica push of viewer edits change by change, without touching what is stored', async () => {
    const { store, owner, viewer } = setup()
    const page = await made(owner, { typeId: builtinTypeId('s', 'page'), title: 'Handbook', content: { [BODY_PROPERTY_ID]: paragraphs('Read me') } })
    const before = snapshot(store)
    const rev = store.currentRev()
    // A Yjs update built on the server's own copy of the text.
    const doc = store.loadText(page.id)!
    const vector = Y.encodeStateVector(doc)
    writeContent(doc, { [BODY_PROPERTY_ID]: paragraphs('Rewritten offline') }, undefined, [BODY_PROPERTY_ID])
    const update = Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString('base64')
    const comment = { kind: 'comment', value: { author: viewer.user.id, at, text: 'From my phone' } }
    const answer = (await (
      await viewer.request('/api/sync/push', json({
        protocol: SYNC_PROTOCOL,
        changes: [
          { table: 'objects', id: page.id, fields: { title: { value: 'Renamed', hlc: hlc() } } },
          { table: 'objects', id: 'new-object', spaceId: 's', fields: { typeId: { value: builtinTypeId('s', 'page'), hlc: hlc() }, title: { value: 'Mine', hlc: hlc() } } },
          { table: 'objects', id: page.id, text: update },
          { table: 'objects', id: page.id, fields: { deletedAt: { value: at, hlc: hlc() } } },
          { table: 'types', id: builtinTypeId('s', 'page'), fields: { name: { value: 'Docs', hlc: hlc() } } },
          { table: 'spaces', id: 's', fields: { sidebar: { value: [], hlc: hlc() } } },
          { table: 'objects', id: page.id, fields: { 'props.comment:c1': { value: comment, hlc: hlc() }, title: { value: 'Both', hlc: hlc() } } },
        ],
      }))
    ).json()) as { changes: { error?: string }[] }
    expect(answer.changes.map((c) => c.error)).toEqual(Array(7).fill(VIEW_ONLY_REFUSAL))
    expect(snapshot(store)).toBe(before)
    expect(store.currentRev()).toBe(rev)
    expect(store.getObject('new-object')).toBeUndefined()

    // A comment alone goes through, in the same push as refused changes.
    const mixed = (await (
      await viewer.request('/api/sync/push', json({
        protocol: SYNC_PROTOCOL,
        changes: [
          { table: 'objects', id: page.id, fields: { title: { value: 'Renamed', hlc: hlc() } } },
          { table: 'objects', id: page.id, fields: { 'props.comment:c1': { value: comment, hlc: hlc() } } },
        ],
      }))
    ).json()) as { changes: { error?: string }[] }
    expect(mixed.changes.map((c) => c.error)).toEqual([VIEW_ONLY_REFUSAL, undefined])
    expect(store.getObject(page.id)).toMatchObject({ title: 'Handbook' })
    expect(texts(store.getObject(page.id)!.content[BODY_PROPERTY_ID])).toEqual(['Read me'])
    expect(commentsOf(store.getObject(page.id)!).map((c) => c.text)).toEqual(['From my phone'])
  })

  it('a viewer’s device syncs its comments; its other edits come back refused', async () => {
    const { store, owner, viewer } = setup()
    const page = await made(owner, { typeId: builtinTypeId('s', 'page'), title: 'Handbook', content: { [BODY_PROPERTY_ID]: paragraphs('Read me') } })
    const phone = new Device('phone', viewer.request)
    phone.store.user = viewer.user.id
    await phone.sync.sync()
    const local = phone.store.getObject(page.id)!
    addComment(local, viewer.user.id, 'Seen', now())
    phone.store.saveObject(local, now())
    expect((await phone.sync.sync()).refused).toEqual([])
    expect(commentsOf(store.getObject(page.id)!).map((c) => c.text)).toEqual(['Seen'])
    // A change of the same object holding an edit is refused whole; the replica's outbox empties.
    phone.store.saveObject({ ...phone.store.getObject(page.id)!, title: 'Renamed on the phone' }, now())
    const editor = phone.edit(page.id)
    editor.type('Typed on the phone')
    editor.close()
    phone.store.createObject({ typeId: builtinTypeId('s', 'page'), title: 'New on the phone' }, now())
    const result = await phone.sync.sync()
    expect(result.refused.length).toBeGreaterThan(0)
    expect(result.refused.every((r) => r.reason === VIEW_ONLY_REFUSAL)).toBe(true)
    expect(store.getObject(page.id)).toMatchObject({ title: 'Handbook' })
    expect(texts(store.getObject(page.id)!.content[BODY_PROPERTY_ID])).toEqual(['Read me'])
    expect(store.listObjects(builtinTypeId('s', 'page')).map((o) => o.title)).toEqual(['Handbook'])
    expect(phone.store.outboxSize()).toBe(0)
  })

  it('guards the store itself: a viewer’s write is refused on any path, the server’s own jobs are not', () => {
    const { store, viewer } = setup()
    const object = newObject(store.getType(builtinTypeId('s', 'page'))!, { title: 'Direct' }, 'direct', at)
    expect(() => runAs(viewer.user.id, () => store.putObject(object))).toThrow(WriteRefused)
    expect(() => runAs(viewer.user.id, () => store.putSpace({ ...store.getSpace('s')!, name: 'X' }))).toThrow(WriteRefused)
    expect(() => runAs(viewer.user.id, () => store.purgeTrash({ spaceId: 's' }))).toThrow(WriteRefused)
    expect(() => runAs(viewer.user.id, () => store.purgeTrash({ cutoff: at }))).toThrow(WriteRefused)
    expect(() => runAs(viewer.user.id, () => store.setActivityRetention('s', 7))).toThrow(WriteRefused)
    expect(() => runAs(viewer.user.id, () => store.setSpaceDeleted('s', at))).toThrow(WriteRefused)
    expect(() => runAs(viewer.user.id, () => store.putCalendarSource({ id: 'c', spaceId: 's', name: 'Cal', url: 'https://example.com', enabled: true, createdAt: at }))).toThrow(WriteRefused)
    // Someone who is not a member at all: refused too (deny by default).
    expect(() => runAs('stranger', () => store.putObject(object))).toThrow(WriteRefused)
    // Writes nobody made (purges, imports, calendar syncs) are the server's.
    outsideActor(() => store.putObject(object))
    expect(store.getObject('direct')).toBeDefined()
  })

  it('makes a viewer’s tokens read-only too: capture tokens capture nowhere', async () => {
    const { store, app, owner } = setup()
    const capture = asUser(app, store, { username: 'kiosk', spaces: ['s'], role: 'viewer', scope: 'capture' })
    const before = snapshot(store)
    const answer = await capture.request('/api/capture/note', json({ text: 'From the kiosk' }))
    expect(answer.status).toBe(400)
    expect((await capture.request('/api/capture/note', json({ text: 'Here', spaceId: 's' }))).status).toBe(400)
    expect(snapshot(store)).toBe(before)
    // An owner's token still captures.
    expect((await owner.request('/api/capture/note', json({ text: 'Mine' }))).status).toBe(201)
  })

  it('refuses MCP writes for a viewer, but lets them read and comment', async () => {
    const { store, app, owner, viewer } = setup()
    const page = await made(owner, { typeId: builtinTypeId('s', 'page'), title: 'Handbook', content: { [BODY_PROPERTY_ID]: paragraphs('Read me') } })
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://vasta.test/mcp'), {
        fetch: async (url, init) => {
          const headers = new Headers(init?.headers)
          headers.set('authorization', `Bearer ${viewer.secret}`)
          return app.request(url.toString(), { ...init, headers })
        },
      })
    )
    const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    expect(JSON.parse((await call('list_spaces')).content[0]!.text)).toMatchObject([{ id: 's', readOnly: true, viewOnly: true }])
    expect((await call('get_object', { id: page.id })).isError).toBeFalsy()
    expect((await call('search', { query: 'Handbook' })).isError).toBeFalsy()
    const before = snapshot(store)
    for (const [name, args] of [
      ['create_object', { type: 'Page', title: 'Mine', space: 's' }],
      ['update_object', { id: page.id, title: 'Renamed' }],
      ['trash_object', { id: page.id }],
      ['capture', { text: 'A thought', space: 's' }],
      ['write_daily_note', { markdown: 'Hello', space: 's' }],
      ['create_type', { name: 'Mine', space: 's' }],
      ['set_agent_context', { id: page.id, on: true }],
      ['set_pinned', { id: page.id, pinned: true }],
    ] as const) {
      const result = await call(name, args)
      expect([name, result.isError]).toEqual([name, true])
    }
    expect(snapshot(store)).toBe(before)
    const commented = await call('add_comment', { id: page.id, text: 'Looks right' })
    expect(commented.isError).toBeFalsy()
    expect(commentsOf(store.getObject(page.id)!).map((c) => [c.author, c.text])).toEqual([[viewer.user.id, 'Looks right']])
  })
})

describe('inviting viewers', () => {
  const APP = { 'x-requested-with': 'vasta', 'content-type': 'application/json' }
  const PASSWORD = 'correct horse'
  function browser(app: ReturnType<typeof createApp>) {
    let cookie = ''
    return async (url: string, init: RequestInit = {}) => {
      const response = await app.request(url, { ...init, headers: { ...APP, ...(init.headers as Record<string, string>), ...(cookie ? { cookie } : {}) } })
      const set = response.headers.get('set-cookie')
      if (set) cookie = set.split(';')[0]!
      return response
    }
  }

  it('lets owners invite as viewer (the link carries the role), add viewers and change roles', async () => {
    const store = new NodeStore(':memory:')
    const media = new NodeMediaStore(mkdtempSync(path.join(tmpdir(), 'vasta-viewer-invite-')))
    const feed = new ChangeFeed()
    const capture = new CaptureService({ store, media, feed, now, timeZone: 'UTC' })
    const accounts = new AccountService({ store, now, capture })
    const app = createApp({ store, media, feed, capture, accounts })
    await accounts.createUser({ username: 'arie', password: PASSWORD })
    const admin = browser(app)
    await admin('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'arie', password: PASSWORD }) })
    const space = ((await (await admin('/api/spaces')).json()) as Space[])[0]!

    const made = await admin('/api/auth/invites', { method: 'POST', body: JSON.stringify({ spaceId: space.id, role: 'viewer' }) })
    expect(made.status).toBe(201)
    const { code } = (await made.json()) as { code: string }
    const guest = browser(app)
    expect(await (await guest(`/api/auth/invite?code=${code}`)).json()).toMatchObject({ spaceName: space.name, role: 'viewer' })
    const joined = (await (await guest('/api/auth/join', { method: 'POST', body: JSON.stringify({ code, username: 'staff', password: PASSWORD }) })).json()) as User
    expect(store.memberRole(space.id, joined.id)).toBe('viewer')
    expect(await (await guest('/api/spaces')).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: space.id, role: 'viewer' })]))
    // The new account's captures go to a space of its own, not the one it only views.
    expect(accounts.captureSpaceId(store.getUser(joined.id)!)).not.toBe(space.id)
    // Its writes in the shared space are refused, through the app's session too.
    expect((await guest('/api/objects', { method: 'POST', body: JSON.stringify({ typeId: builtinTypeId(space.id, 'page'), title: 'No' }) })).status).toBe(403)

    // The owner changes the role, and adds someone else as viewer by username.
    expect((await admin(`/api/spaces/${space.id}/members/${joined.id}`, { method: 'PUT', body: JSON.stringify({ role: 'editor' }) })).status).toBe(200)
    expect(store.memberRole(space.id, joined.id)).toBe('editor')
    expect((await guest('/api/objects', { method: 'POST', body: JSON.stringify({ typeId: builtinTypeId(space.id, 'page'), title: 'Now yes' }) })).status).toBe(201)
    expect((await admin(`/api/spaces/${space.id}/members/${joined.id}`, { method: 'PUT', body: JSON.stringify({ role: 'viewer' }) })).status).toBe(200)
    expect(store.memberRole(space.id, joined.id)).toBe('viewer')
    expect((await admin(`/api/spaces/${space.id}/members/${joined.id}`, { method: 'PUT', body: JSON.stringify({ role: 'boss' }) })).status).toBe(400)
    await accounts.createUser({ username: 'ana', password: PASSWORD })
    const members = (await (await admin(`/api/spaces/${space.id}/members`, { method: 'POST', body: JSON.stringify({ username: 'ana', role: 'viewer' }) })).json()) as { username: string; role: string }[]
    expect(members.find((m) => m.username === 'ana')?.role).toBe('viewer')
    // The last owner cannot make themself a viewer.
    const me = (await (await admin('/api/auth/me')).json()) as User
    expect((await admin(`/api/spaces/${space.id}/members/${me.id}`, { method: 'PUT', body: JSON.stringify({ role: 'viewer' }) })).status).toBe(400)
  })
})

describe('stored roles', () => {
  it('needs no migration: an existing database takes viewers, and an unknown role writes nothing', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'vasta-viewer-db-')), 'vasta.db')
    const first = new NodeStore(file)
    first.putSpace({ id: 's', name: 'Shared', sidebar: [], createdAt: at })
    for (const type of createBuiltinTypes('s', at)) first.putType(type)
    for (const [id, role] of [['u1', 'owner'], ['u2', 'editor']] as const) {
      first.putUser({ id, username: id, name: id, createdAt: at }, 'x')
      first.putMember({ spaceId: 's', userId: id, role, createdAt: at })
    }
    first.close()

    const store = new NodeStore(file)
    // As createApp wires it: the store asks who the request's user is.
    store.actor = currentActor
    expect(store.listMembers('s').map((m) => m.role)).toEqual(['owner', 'editor'])
    store.putUser({ id: 'u3', username: 'u3', name: 'u3', createdAt: at }, 'x')
    store.putMember({ spaceId: 's', userId: 'u3', role: 'viewer', createdAt: at })
    expect(store.memberRole('s', 'u3')).toBe('viewer')
    // A role this version does not know (a newer server's, a hand-edited row) can only read.
    store.db.prepare("UPDATE space_members SET role = 'guest' WHERE user_id = 'u2'").run()
    const object = newObject(store.getType(builtinTypeId('s', 'page'))!, { title: 'x' }, 'x', at)
    expect(() => runAs('u2', () => store.putObject(object))).toThrow(WriteRefused)
    expect(() => runAs('u3', () => store.putObject(object))).toThrow(WriteRefused)
    runAs('u1', () => store.putObject(object))
    store.close()
  })
})
