// What agents (Claude Code, Codex, the Claude app…) can do in Vasta, as one user: the tools of the
// MCP endpoint (mcp.ts), which the remote CLI calls too. Rich text goes in and out as Markdown
// (@vasta/core/markdown). Every write goes through the store and the change feed like the HTTP
// routes, so open apps and synced devices see it. See docs/agents.md.
import { randomUUID } from 'node:crypto'
import type { CardLayout, CardSettings, ColorName, DateValue, Doc, Filter, FilterGroup, FilterOperator, FilterValue, FormulaSubject, FormulaValue, Icon, Id, ObjectRecord, ObjectSummary, ObjectType, PropertyDef, PropertyValue, QueryDef, TableColumn, User, ViewDef, ViewLayout } from '@vasta/core'
import {
  BLOCKED_PROPERTY_ID,
  BODY_PROPERTY_ID,
  OPERATORS,
  RANK_PROPERTY_ID,
  SOURCE_PROPERTY_ID,
  UNARY_OPERATORS,
  fieldKind,
  groupKeys,
  splitPath,
  hiddenByTags,
  hiddenTagSet,
  MAX_AGENT_INSTRUCTIONS,
  typeRuleProblems,
  COLOR_NAMES,
  childTag,
  isColorName,
  tagPath,
  tagPathParts,
  addDays,
  applyTemplate,
  dailyNoteId,
  defaultTemplate,
  findTemplate,
  templateAsks,
  typeTemplates,
  builtinTypeId,
  writeDailyText,
  CommentError,
  canEditSpace,
  addComment,
  commentsOf,
  relationFields,
  checkFormula,
  evaluateFormula,
  findPerson,
  formulaFromNames,
  fieldItemKind,
  formulaKinds,
  formulaText,
  formulaToNames,
  habitDayValue,
  habitDoneKey,
  habitRemindAt,
  habitStats,
  habitTarget,
  habitUnit,
  habitValue,
  habitWeekdays,
  isHabitDone,
  isHabitPaused,
  isHabitScheduled,
  newObject,
  newType,
  normalizeTypeRules,
  parseProperties,
  querySpace,
  AmountError,
  NutritionError,
  dayEntries,
  entryLabel,
  dayTotals,
  deleteFoodEntry,
  foodBrand,
  foodLineAnswer,
  foodNutrients,
  foodPortions,
  habitFoodRule,
  habitsWithFood,
  goalForDay,
  groupByMeal,
  isDayCounted,
  isFood,
  isNutritionOn,
  isRecipe,
  logFood,
  logFoodLine,
  portionsValue,
  readGoals,
  recipeFacts,
  recipeIngredients,
  sourceUsage,
  weekBudget,
  DEFAULT_MEALS,
  type FoodEntry,
  type FoodPortion,
  type Nutrients,
} from '@vasta/core'
import {
  ARROW_HEADS,
  ARROW_PATHS,
  ARROW_TIPS,
  CARD_VIEWS,
  DASHES,
  FILLS,
  FONT_SIZES,
  SIDES,
  CanvasError,
  MermaidError,
  NODE_SIZE,
  addBoardElements,
  arrowDashPatch,
  boardToMermaid,
  layoutBoardElements,
  arrowTips,
  arrowTipsPatch,
  boardToJsonCanvas,
  graphToElements,
  gridBoxes,
  isAttached,
  isPlaced,
  isShapeName,
  jsonCanvasToElements,
  parseMermaidFlowchart,
  readBoard,
  lineDash,
  lineEnds,
  removeBoardElements,
  sendToBack,
  setCover,
  spotAfter,
  updateBoardElements,
  type BoardElement,
  type BoardPatch,
  type Direction,
  type CardView,
  type NewBoardElement,
} from '@vasta/core'
import { completeRepeat } from '@vasta/core/calendar'
import { docToMarkdown, markdownToDoc } from '@vasta/core/markdown'
import type { NodeStore } from '@vasta/core/node'
import { Y, checkDoc } from '@vasta/editor-schema/yjs'
import type { AccountService } from './accounts.ts'
import type { CaptureService } from './capture.ts'
import { isValidDay } from './daily.ts'
import type { ChangeFeed } from './events.ts'
import { parseIcon } from './icons.ts'
import { listInbox } from './inbox.ts'
import { InsistentError, REMINDER_STYLES, type AckMode, type InsistentReminders, type InsistentRule, type LadderStep, type RuleContent, type RuleInput, type RuleWhen } from './insistent.ts'

export class AgentError extends Error {}

/** An element an agent adds to a whiteboard; "ref" names it for arrows in the same edit. */
export interface BoardAddInput extends ElementStyleInput {
  ref?: string
  kind: 'card' | 'text' | 'sticky' | 'shape' | 'frame'
  object?: string
  text?: string
  shape?: string
  title?: string
  color?: string
  x?: number
  y?: number
  w?: number
  h?: number
}
/** An element's look as agents give it (each field for the kinds that have it). */
export interface ElementStyleInput {
  rotation?: number
  fill?: string
  border?: number
  dash?: string
  fontSize?: string
}
/** An arrow's look as agents give it. */
export interface ArrowStyleInput {
  path?: string
  heads?: string
  dashed?: boolean
  dash?: string
  startTip?: string
  endTip?: string
  fromSide?: string
  toSide?: string
  width?: number
}

const oneOf = <T extends string>(what: string, list: readonly T[], value: string): T => {
  if (!list.includes(value as T)) throw new AgentError(`unknown ${what} "${value}" (${list.join(', ')})`)
  return value as T
}

/** An arrow's look checked; defaults ("straight", "end", solid) are left out (or cleared, for a change). */
function arrowStyle(input: ArrowStyleInput, current: BoardElement | undefined, clearing = false): BoardPatch {
  const out: BoardPatch = {}
  if (input.path !== undefined) {
    const path = oneOf('arrow path', ARROW_PATHS, input.path)
    if (path !== 'straight' || clearing) out.path = path === 'straight' ? undefined : path
  }
  if (input.heads !== undefined) {
    const heads = oneOf('arrow heads', ARROW_HEADS, input.heads)
    if (heads !== 'end' || clearing) Object.assign(out, { heads: heads === 'end' ? undefined : heads }, clearing ? { startTip: undefined, endTip: undefined } : {})
  }
  if (input.startTip !== undefined || input.endTip !== undefined) {
    const now = arrowTips(current?.kind === 'arrow' ? current : {})
    Object.assign(out, arrowTipsPatch(input.startTip !== undefined ? oneOf('tip', ARROW_TIPS, input.startTip) : now.start, input.endTip !== undefined ? oneOf('tip', ARROW_TIPS, input.endTip) : now.end))
  }
  if (input.dashed !== undefined && (input.dashed || clearing)) Object.assign(out, arrowDashPatch(input.dashed ? 'dashed' : undefined))
  if (input.dash !== undefined) Object.assign(out, arrowDashPatch(input.dash === 'solid' ? undefined : oneOf('dash', DASHES, input.dash)))
  for (const key of ['fromSide', 'toSide'] as const) if (input[key] !== undefined) out[key] = input[key] === 'auto' ? undefined : oneOf('side', SIDES, input[key])
  if (input.width !== undefined) out.width = input.width > 0 ? input.width : undefined
  return out
}

/** A placed element's look checked, for the fields its kind has; defaults are left out (or cleared). */
function elementStyle(kind: BoardElement['kind'], input: ElementStyleInput): BoardPatch {
  const out: BoardPatch = {}
  if (input.rotation !== undefined && kind !== 'frame') {
    const turn = ((input.rotation % 360) + 360) % 360
    out.rotation = turn === 0 ? undefined : turn
  }
  if (kind === 'shape') {
    if (input.fill !== undefined) out.fill = input.fill === 'tint' ? undefined : oneOf('fill', FILLS, input.fill)
    if (input.border !== undefined) out.border = input.border > 0 ? input.border : undefined
  }
  if ((kind === 'shape' || kind === 'stroke') && input.dash !== undefined) out.dash = input.dash === 'solid' ? undefined : oneOf('dash', DASHES, input.dash)
  if (kind === 'sticky' && input.fontSize !== undefined) out.fontSize = input.fontSize === 'md' ? undefined : oneOf('font size', FONT_SIZES, input.fontSize)
  return out
}

/** What an agent may change in an element. */
export interface BoardPatchInput extends ArrowStyleInput, ElementStyleInput {
  x?: number
  y?: number
  w?: number
  h?: number
  text?: string
  title?: string
  shape?: string
  label?: string
  color?: string | null
  view?: string
  /** A "properties" card's fields: property names (or ids) of its object's type. */
  fields?: string[]
  /** A frame: make it the board's default scene (false: no longer). */
  cover?: boolean
}

export interface AgentOptions {
  store: NodeStore
  accounts: AccountService
  feed: ChangeFeed
  now: () => string
  user: User
  /** The web app's address, for links to objects. */
  webUrl: string
  /** Insistent reminders (docs/reminders.md), when the server sends reminders. */
  insistent?: InsistentReminders
}

export const AGENT_PROPERTY_KINDS = ['text', 'rich-text', 'number', 'checkbox', 'url', 'date', 'select', 'person', 'relation', 'formula', 'rollup'] as const

/**
 * What a rollup does with a relation's objects; each is written as a formula (formula.ts reads a
 * relation's field one level deep). A status's "done" share is not among them: formulas cannot
 * count the items of a list that equal a value.
 */
export const ROLLUP_FUNCTIONS = ['count', 'sum', 'avg', 'min', 'max', 'percent_checked'] as const

/** The kinds of field each rollup function reads (a formula's by the kind of value it gives); count reads any. */
const ROLLUP_FIELD_KINDS: Partial<Record<(typeof ROLLUP_FUNCTIONS)[number], string[]>> = {
  sum: ['number'],
  avg: ['number'],
  min: ['number', 'date'],
  max: ['number', 'date'],
  percent_checked: ['checkbox'],
}

/** A property described in words (create_type, update_type). */
export interface AgentPropertyInput {
  name: string
  kind: (typeof AGENT_PROPERTY_KINDS)[number]
  description?: string
  required?: boolean
  /** A select's options, by label. */
  options?: string[]
  multiple?: boolean
  /** A relation's target types, by name (any type when empty). */
  to?: string[]
  /** A date with a time of day. */
  withTime?: boolean
  /** A formula's expression, with fields by name in braces: `{Price} * {Quantity}`, `sum({Tasks.Hours})`. */
  formula?: string
  /** A rollup: the relation (by name), a property of the objects it points to, and what to compute. */
  relation?: string
  property?: string
  fn?: (typeof ROLLUP_FUNCTIONS)[number]
}

export interface AgentTypeInput {
  plural?: string
  description?: string | null
  icon?: string | null
  color?: string | null
  rules?: { cover?: boolean; tags?: boolean }
  /** Properties to add. */
  properties?: AgentPropertyInput[]
}

/** What an agent sends for a reminder's content: a tag by title or path, a saved query by title or id. */
export type AgentReminderContent =
  | { kind: 'target' }
  | { kind: 'tasks' }
  | { kind: 'tag'; tag: string; count?: number }
  | { kind: 'query'; query: string; count?: number }

export interface AgentReminderInput {
  /** The reminder to change; a new one without it. */
  id?: string
  /** What it is about (new reminders only): a habit, a task, an event, any object. */
  object?: Id
  title?: string
  space?: string
  when?: RuleWhen
  content?: AgentReminderContent
  ack?: AckMode
  /** A style (its ladder and repeat); `steps` and `repeat` given too win over it. */
  style?: keyof typeof REMINDER_STYLES
  repeat?: number | null
  steps?: LadderStep[]
  snooze?: number
  climbAfter?: number | null
  escapeAfter?: number
  paused?: boolean
  /** For `tasks`, `tag` and `query`: skip when nothing matches at start time (defaults to true for `tasks`). */
  skipIfEmpty?: boolean
  /** An object to open once it is answered; null: none (the default, the app stays out of the way). */
  openAfter?: Id | null
}

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()

export class AgentTools {
  private readonly options: AgentOptions
  private readonly captures: CaptureService

  constructor(options: AgentOptions) {
    this.options = options
    this.captures = options.accounts.captureFor(options.user)
  }

  private get store() {
    return this.options.store
  }

  private url(id: Id) {
    return `${this.options.webUrl.replace(/\/$/, '')}/o/${id}`
  }

  private changed(object: ObjectRecord) {
    this.options.feed.emit({ kind: 'object', id: object.id, spaceId: object.spaceId, typeId: object.typeId, updatedAt: object.updatedAt })
  }

  /** The user's spaces agents may see (a space's owners can hide it from them). */
  private visibleSpaces() {
    return this.options.accounts.spacesOf(this.options.user).filter((s) => !s.agents?.hidden)
  }

  /**
   * A space of the user by id or name; their capture space when not given. `write`: the change
   * about to be made there is refused when the space is read-only for agents.
   */
  private space(query?: string, write = false) {
    const spaces = this.visibleSpaces()
    let space: (typeof spaces)[number] | undefined
    if (!query) {
      const id = this.options.accounts.captureSpaceId(this.options.user)
      space = spaces.find((s) => s.id === id) ?? spaces[0]
      if (!space) throw new AgentError('you have no spaces')
    } else {
      space = spaces.find((s) => s.id === query) ?? spaces.find((s) => fold(s.name) === fold(query))
      if (!space) throw new AgentError(`unknown space "${query}" (list_spaces shows yours)`)
    }
    if (write) this.writable(space.id)
    return space
  }

  /**
   * Refuse a change in a space that is read-only for agents, or that the user only views (viewers
   * may still comment: `comment`). The store refuses a viewer's writes too; this says so first.
   */
  private writable(spaceId: Id, comment = false) {
    const space = this.store.getSpace(spaceId)
    const role = this.store.memberRole(spaceId, this.options.user.id)
    if (!canEditSpace(role) && !(comment && role === 'viewer')) throw new AgentError(`you can only view the space "${space?.name ?? spaceId}" (your role there is viewer${comment ? '' : '; viewers may only comment'}); nothing was changed`)
    if (space?.agents?.readOnly) throw new AgentError(`the space "${space.name}" is read-only for agents (the user set it so in Settings › Agents); nothing was changed`)
  }

  private readonly hiddenTagCache = new Map<Id, Set<Id>>()
  /** A space's tags hidden from agents, with the ones nested under them. */
  private hiddenTags(spaceId: Id): Set<Id> {
    let hidden = this.hiddenTagCache.get(spaceId)
    if (!hidden) {
      const settings = this.store.getSpace(spaceId)?.agents
      hidden = settings?.hiddenTagIds?.length ? hiddenTagSet(settings, this.store.listObjects(builtinTypeId(spaceId, 'tag'))) : new Set()
      this.hiddenTagCache.set(spaceId, hidden)
    }
    return hidden
  }

  /** Whether agents may see an object: not in a hidden space, without a hidden tag. */
  private visible(object: Pick<ObjectSummary, 'id' | 'spaceId' | 'tagIds'>) {
    const space = this.store.getSpace(object.spaceId)
    return !!space && !space.agents?.hidden && !hiddenByTags(object, this.hiddenTags(object.spaceId))
  }

  /**
   * Whether the user reaches an object and agents may see it: in one of the user's spaces, not in
   * the trash, not hidden. Everything an object shows of others (relations, formulas, embeds,
   * cards) goes through this, as `object()` does for the object itself.
   */
  private reachable(object: Pick<ObjectSummary, 'id' | 'spaceId' | 'tagIds' | 'deletedAt'>) {
    return !object.deletedAt && this.options.accounts.canUse(this.options.user.id, object.spaceId) && this.visible(object)
  }

  private visibleId = (id: Id) => {
    const summary = this.store.getObjectSummaries([id])[0]
    return !!summary && this.reachable(summary)
  }

  /** The title of an object agents may see; undefined for one they may not (or that is gone). */
  private visibleTitle = (id: Id) => {
    const summary = this.store.getObjectSummaries([id])[0]
    return summary && this.reachable(summary) ? summary.title : undefined
  }

  /** How a card or an ingredient names an object: its title, "(deleted)" when gone or trashed, else "(hidden)". */
  private labelOf(id: Id) {
    const summary = this.store.getObjectSummaries([id])[0]
    if (!summary || summary.deletedAt) return '(deleted)'
    return this.reachable(summary) ? summary.title : '(hidden)'
  }

  private type(spaceId: Id, query: string): ObjectType {
    const type = this.captures.resolveType(spaceId, query)
    if (!type || type.deletedAt) throw new AgentError(`unknown type "${query}" (list_types shows the space's types)`)
    return type
  }

  /** An object the user can reach (not in the trash) and agents may see; `write`: and change (`comment`: comment on). */
  private object(id: Id, write: boolean | 'comment' = false): ObjectRecord {
    const object = this.store.getObject(id)
    if (!object || !this.reachable(object)) throw new AgentError(`no object ${id}`)
    if (write) this.writable(object.spaceId, write === 'comment')
    return object
  }

  private context(spaceId?: Id) {
    return spaceId ? this.captures.lineContext(spaceId) : { today: this.captures.today(), timeZone: this.captures.timeZone }
  }

  private titleOf = (id: Id) => this.store.getObjectSummaries([id])[0]?.title

  /** The properties of an object's type. */
  private propertiesOf(objectId: Id) {
    const object = this.store.getObject(objectId)
    return (object && this.store.getType(object.typeId)?.properties) || []
  }
  private propertyName = (objectId: Id, propertyId: string) => this.propertiesOf(objectId).find((p) => p.id === propertyId)?.name
  /** A property of an object's type by id or name (any case). */
  private propertyId(objectId: Id, key: string) {
    const properties = this.propertiesOf(objectId)
    const found = properties.find((p) => p.id === key) ?? properties.find((p) => fold(p.name) === fold(key))
    if (!found) throw new AgentError(`no property "${key}" on that card's type (${properties.map((p) => p.name).join(', ') || 'it has none'})`)
    return found.id
  }

  /** A person as agents see them: "Name (username)". */
  private personName = (id: Id) => {
    const user = this.store.getUser(id)
    return user ? `${user.name} (${user.username})` : id
  }

  // Reading -------------------------------------------------------------------

  spaces() {
    const captureSpace = this.options.accounts.captureSpaceId(this.options.user)
    const spaces = this.visibleSpaces()
    const fallback = spaces.some((s) => s.id === captureSpace) ? captureSpace : spaces[0]?.id
    return spaces.map((s) => ({
      id: s.id,
      name: s.name,
      ...(s.id === fallback ? { default: true } : {}),
      ...(s.agents?.readOnly || !this.options.accounts.canEdit(this.options.user.id, s.id) ? { readOnly: true } : {}),
      ...(this.options.accounts.canEdit(this.options.user.id, s.id) ? {} : { viewOnly: true }),
      ...(s.agents?.instructions ? { instructions: s.agents.instructions } : {}),
    }))
  }

  /**
   * The user's instructions for agents, from each space they can see (Settings › Agents), as the
   * MCP sends them when an agent connects; empty when no space has any.
   */
  instructions(): string {
    const spaces = this.spaces().filter((s) => s.instructions)
    if (!spaces.length) return ''
    const parts = spaces.map((s) => `## ${s.name}${s.default ? ' (the default space)' : ''}${s.readOnly ? ' (read-only for agents)' : ''}\n${s.instructions}`)
    return `The user's own instructions for agents, by space. Follow them:\n\n${parts.join('\n\n')}`
  }

  types(spaceQuery?: string) {
    const space = this.space(spaceQuery)
    const all = this.store.listTypes(space.id)
    const typeNames = new Map(all.map((t) => [t.id, t.name]))
    const counts = this.store.typeCounts(space.id)
    return this.store
      .listTypes(space.id)
      .filter((t) => !t.deletedAt)
      .map((t) => ({
        id: t.id,
        name: t.name,
        plural: t.pluralName,
        ...(t.system ? { builtIn: t.system } : {}),
        ...(t.description ? { description: t.description } : {}),
        ...(this.rulesOf(t) ? { rules: this.rulesOf(t) } : {}),
        objects: counts[t.id] ?? 0,
        properties: t.properties.map((p) => describeProperty(p, typeNames, t, all)),
      }))
  }

  // Types --------------------------------------------------------------------------------

  /** A property an agent describes in words, as the type keeps it. */
  private propertyDef(spaceId: Id, input: AgentPropertyInput): PropertyDef {
    const name = input.name?.trim()
    if (!name) throw new AgentError('a property needs a name')
    const base = { id: randomUUID(), name, ...(input.description?.trim() ? { description: input.description.trim() } : {}), ...(input.required ? { required: true } : {}) }
    switch (input.kind) {
      case 'text':
      case 'rich-text':
      case 'checkbox':
      case 'url':
        return { ...base, kind: input.kind }
      case 'number':
        return { ...base, kind: 'number' }
      case 'date':
        return { ...base, kind: 'date', ...(input.withTime ? { withTime: true } : {}) }
      case 'select': {
        const labels = [...new Set((input.options ?? []).map((o) => o.trim()).filter(Boolean))]
        return { ...base, kind: 'select', multiple: !!input.multiple, options: labels.map((label) => ({ id: randomUUID(), label })) }
      }
      case 'person':
        return { ...base, kind: 'person', multiple: !!input.multiple }
      case 'relation': {
        const targetTypeIds = (input.to ?? []).map((t) => this.type(spaceId, t).id)
        return { ...base, kind: 'relation', multiple: !!input.multiple, targetTypeIds }
      }
      default:
        throw new AgentError(`property kinds: ${AGENT_PROPERTY_KINDS.join(', ')}`)
    }
  }

  private typeView(type: ObjectType) {
    return this.types(type.spaceId).find((t) => t.id === type.id)!
  }

  /** A new type in a space: its name, a description of how its objects are written, properties and rules. */
  createType(input: AgentTypeInput & { name: string; space?: string }) {
    const space = this.space(input.space, true)
    const name = input.name?.trim()
    if (!name) throw new AgentError('a type needs a name')
    if (this.store.listTypes(space.id).some((t) => !t.deletedAt && fold(t.name) === fold(name))) throw new AgentError(`the space already has a type "${name}"`)
    const at = this.options.now()
    const type: ObjectType = newType(space.id, { name, ...(input.plural ? { pluralName: input.plural } : {}) }, randomUUID(), at)
    this.applyType(type, input)
    this.store.putType(type)
    this.options.feed.emit({ kind: 'type', id: type.id, spaceId: type.spaceId })
    return this.typeView(type)
  }

  /** Change a type: its name, description, icon, color and rules, and new properties (none are removed here). */
  updateType(input: AgentTypeInput & { type: string; space?: string; name?: string }) {
    const space = this.space(input.space, true)
    const current = this.type(space.id, input.type)
    const type: ObjectType = structuredClone(current)
    if (input.name !== undefined) {
      const name = input.name.trim()
      if (!name) throw new AgentError('a type needs a name')
      if (this.store.listTypes(space.id).some((t) => t.id !== type.id && !t.deletedAt && fold(t.name) === fold(name))) throw new AgentError(`the space already has a type "${name}"`)
      type.name = name
    }
    this.applyType(type, input)
    type.updatedAt = this.options.now()
    this.store.putType(type)
    this.options.feed.emit({ kind: 'type', id: type.id, spaceId: type.spaceId })
    return this.typeView(type)
  }

  private applyType(type: ObjectType, input: AgentTypeInput) {
    if (input.plural !== undefined) type.pluralName = input.plural.trim() || type.name
    if (input.description !== undefined) {
      const text = input.description?.trim()
      if (text) type.description = text
      else delete type.description
    }
    if (input.icon !== undefined) {
      if (input.icon === null) delete type.icon
      else type.icon = this.icon(input.icon)
    }
    if (input.color !== undefined) {
      if (input.color === null) delete type.color
      else type.color = this.color(input.color)
    }
    if (input.rules !== undefined) {
      const rules = normalizeTypeRules({ ...type.rules, ...input.rules })
      if (rules) type.rules = rules
      else delete type.rules
    }
    const added = input.properties ?? []
    added.forEach((property, i) => {
      const taken = [...type.properties.map((p) => p.name), ...added.slice(0, i).map((p) => p.name ?? '')]
      if (taken.some((name) => fold(name) === fold(property.name ?? ''))) throw new AgentError(`${type.name} already has a property "${property.name}"`)
    })
    // Formulas and rollups are made after the other properties, so they can read the ones added with
    // them (and the formulas before them).
    const computed = (p: AgentPropertyInput) => p.kind === 'formula' || p.kind === 'rollup'
    const defs = added.map((p) => (computed(p) ? undefined : this.propertyDef(type.spaceId, p)))
    const scope: ObjectType = { ...type, properties: [...type.properties, ...defs.filter((d) => d !== undefined)] }
    added.forEach((p, i) => {
      if (defs[i]) return
      const def = this.formulaDef(scope, p)
      defs[i] = def
      scope.properties.push(def)
    })
    type.properties.push(...(defs as PropertyDef[]))
  }

  /** A formula or rollup property, its expression turned from names into ids and checked. */
  private formulaDef(type: ObjectType, input: AgentPropertyInput): PropertyDef {
    const name = input.name?.trim()
    if (!name) throw new AgentError('a property needs a name')
    const text = input.kind === 'rollup' ? this.rollupFormula(type, name, input) : input.formula?.trim()
    if (!text) throw new AgentError(`the formula "${name}" needs an expression in "formula", with fields by name in braces: {Price} * {Quantity}`)
    const types = [...this.store.listTypes(type.spaceId).filter((t) => t.id !== type.id && !t.deletedAt), type]
    const expression = formulaFromNames(text, type, types)
    const problem = checkFormula(expression, type, types)
    if (problem) throw new AgentError(`the formula "${name}" (${text}) does not work: ${problem}. Fields of ${type.name}: ${type.properties.filter((p) => p.kind !== 'rich-text').map((p) => p.name).join(', ') || 'none'}; a relation's with {Relation.Field}`)
    // A formula keeps one property per field read through a relation: the relation must point to
    // types the agent can name, one of which has the field, or other types' values would be left out.
    for (const read of relationFields(expression, type, types)) {
      if (read.anyType) throw new AgentError(this.anyTypeProblem(name, read.relation, read.field))
      if (read.readsRelation) throw new AgentError(`the formula "${name}" (${text}) cannot read {${read.field}}: ${read.readsRelation} reads another relation, and queries read one relation deep, so filters and sorts on it would be wrong. Formulas and rollups over a related formula that reads another relation are not supported for agents; read that relation's own fields instead`)
      if (read.types.length > 1) throw new AgentError(`the formula "${name}" (${text}) cannot read {${read.field}}: ${read.types.join(', ')} each have their own ${read.field.slice(read.relation.length + 1)}, and a formula reads only one of them. Use a relation that points to one of these types (the user can limit ${read.relation}'s types in Type settings)`)
    }
    return { id: randomUUID(), name, ...(input.description?.trim() ? { description: input.description.trim() } : {}), kind: 'formula', expression }
  }

  /** A rollup as a formula with names: `sum({Tasks.Hours})`, or the share of related objects with a checkbox ticked. */
  private rollupFormula(type: ObjectType, name: string, input: AgentPropertyInput): string {
    const relations = type.properties.filter((p) => p.kind === 'relation')
    const relation = relations.find((p) => fold(p.name) === fold(input.relation ?? ''))
    if (!relation) throw new AgentError(`the rollup "${name}" needs "relation", one of ${type.name}'s relations (${relations.map((p) => p.name).join(', ') || 'it has none'})`)
    const fn = input.fn ?? 'count'
    if (!ROLLUP_FUNCTIONS.includes(fn)) throw new AgentError(`rollup functions: ${ROLLUP_FUNCTIONS.join(', ')}`)
    if (!input.property?.trim()) {
      if (fn === 'count') return `count({${relation.name}})`
      throw new AgentError(`the rollup "${name}" needs "property", a field of the objects ${relation.name} points to`)
    }
    const field = `{${relation.name}.${input.property.trim()}}`
    if (relation.kind === 'relation' && !relation.targetTypeIds.length) throw new AgentError(this.anyTypeProblem(name, relation.name, `${relation.name}.${input.property.trim()}`))
    // The field's kind must fit what the rollup does (a sum of text would be saved and read empty).
    const targets = relation.targetTypeIds.flatMap((id) => (id === type.id ? [type] : (this.store.getType(id) ?? [])))
    const matches = targets.flatMap((t) => t.properties).filter((p) => fold(p.name) === fold(input.property!))
    const target = matches.find((p) => p.kind !== 'rich-text') ?? matches[0]
    if (target?.kind === 'rich-text') throw new AgentError(`the rollup "${name}" cannot read "${target.name}": Text blocks like “${target.name}” can't be used in formulas`)
    const needs = ROLLUP_FIELD_KINDS[fn]
    if (needs) {
      // Resolved as the saved formula will read it: properties, formulas by the value they give, and
      // built-in fields (Title, Created, Date…). One that does not resolve is reported by checkFormula.
      const types = [...this.store.listTypes(type.spaceId).filter((t) => t.id !== type.id && !t.deletedAt), type]
      // A formula's every possible value must fit (`if({Done}, {Hours}, "n/a")` can give text).
      if (target?.kind === 'formula') {
        const kinds = formulaKinds(target, types)
        if (!kinds || kinds.some((k) => !needs.includes(k))) throw new AgentError(`${fn} needs ${needs.map((k) => `a ${k}`).join(' or ')}; "${target.name}" can give ${kinds ? kinds.join(' or ') : 'values whose kind cannot be told'}`)
      }
      const kind = fieldItemKind(formulaFromNames(field, type, types).slice(1, -1), type, types)
      if (kind && !needs.includes(kind)) throw new AgentError(`${fn} needs ${needs.map((k) => `a ${k}`).join(' or ')}; "${input.property.trim()}" is ${kind}`)
    }
    if (fn !== 'percent_checked') return `${fn}(${field})`
    return `if(count(${field}) > 0, round(sum(${field}) / count(${field}) * 100))`
  }

  private anyTypeProblem(name: string, relation: string, field: string) {
    return `the formula "${name}" cannot read {${field}}: ${relation} can point to any type, and a formula reads the field of one type only, so the objects of other types (and of types made later) would be left out. Use a relation limited to the types it points to (the user can set ${relation}'s types in Type settings); counting {${relation}} works on any`
  }

  /** What every object of a type must have besides its required properties (marked on them), if anything. */
  private rulesOf(type: ObjectType) {
    const out = { ...(type.rules?.cover ? { cover: true } : {}), ...(type.rules?.tags ? { tags: true } : {}) }
    return Object.keys(out).length ? out : undefined
  }

  /** Refuse a write that leaves an object without what its type's rules ask for. */
  private followRules(type: ObjectType, object: ObjectRecord) {
    const problems = typeRuleProblems(type, object)
    if (problems.length) throw new AgentError(`${type.name} rules: ${problems.join('; ')}. Nothing was saved: give them and try again (list_types shows each type's rules).`)
  }

  // Views ------------------------------------------------------------------------------
  // Saved views live on a type (its tabs) or are a Query object's own display. Agents make and
  // change them with fields by name, checked against what the app's view menus offer, so every
  // view they save is one the app shows and edits. They do not delete views: that has no trash,
  // and pins in the sidebar point at them (docs/agents.md).

  /** Where views are: a type's, or a Query object's single one. */
  private viewTarget(input: { space?: string; type?: string; query?: string }, write = false) {
    if (!!input.type === !!input.query) throw new AgentError('give either "type" (its saved views) or "query" (a Query object, by id or title)')
    const space = this.space(input.space, write)
    const all = this.store.listTypes(space.id).filter((t) => !t.deletedAt)
    if (input.type) return { kind: 'type' as const, space, all, type: this.type(space.id, input.type) }
    const queryType = builtinTypeId(space.id, 'query')
    const byId = this.store.getObject(input.query!)
    // By title, only among the Query objects agents may see, so one hidden from them does not stand in the way.
    const match = byId?.typeId === queryType ? byId : this.store.listObjects(queryType).find((o) => !o.template && !o.deletedAt && this.visible(o) && fold(o.title) === fold(input.query!))
    if (!match) throw new AgentError(`no query "${input.query}" in ${space.name}`)
    const object = this.object(match.id, write)
    const typeIds = object.query?.typeIds ?? []
    return { kind: 'query' as const, space, all, object, types: typeIds.length ? all.filter((t) => typeIds.includes(t.id)) : all }
  }

  /** The saved views of a type, or a Query object's view, with fields by name. */
  listViews(input: { space?: string; type?: string; query?: string }) {
    const target = this.viewTarget(input)
    if (target.kind === 'query') return [this.viewOut({ id: target.object.id, name: target.object.title, layout: 'list', ...target.object.query }, target.types, target.all, true)]
    return target.type.views.map((v) => this.viewOut(v, [target.type], target.all, false))
  }

  /** A new view on a type, after its others. */
  createView(input: AgentViewInput & { space?: string; type: string; name: string }) {
    const target = this.viewTarget({ ...(input.space ? { space: input.space } : {}), type: input.type }, true)
    if (target.kind !== 'type') throw new AgentError('give the type')
    const name = input.name?.trim()
    if (!name) throw new AgentError('a view needs a name')
    if (target.type.views.some((v) => fold(v.name) === fold(name))) throw new AgentError(`${target.type.name} already has a view "${name}"`)
    const view: ViewDef = { id: randomUUID(), name, layout: 'list' }
    this.applyView(view, input, target.space.id, [target.type], target.all, false)
    return this.saveViews(target.type, (views) => views.push(view), view.id)
  }

  /** Change a view of a type (by id or name), or a Query object's view: what is left out stays. */
  updateView(input: AgentViewInput & { space?: string; type?: string; query?: string; view?: string; name?: string }) {
    const target = this.viewTarget(input, true)
    if (target.kind === 'query') {
      const existing = target.object
      const query: QueryDef = structuredClone(existing.query ?? { typeIds: [] })
      this.applyView(query, input, target.space.id, target.types, target.all, true)
      const object: ObjectRecord = { ...existing, query, updatedAt: this.options.now() }
      if (input.name !== undefined) {
        if (!input.name.trim()) throw new AgentError('a view needs a name')
        object.title = input.name.trim()
      }
      const type = this.store.getType(object.typeId)!
      this.followRules(type, object)
      const stored = this.store.putObject(object)
      this.changed(stored)
      return this.viewOut({ id: stored.id, name: stored.title, layout: 'list', ...stored.query }, target.types, target.all, true)
    }
    const { type } = target
    if (!input.view) throw new AgentError(`give the view to change, by id or name (${type.views.map((v) => v.name).join(', ') || `${type.name} has none yet: create_view makes one`})`)
    const current = type.views.find((v) => v.id === input.view) ?? type.views.find((v) => fold(v.name) === fold(input.view!))
    if (!current) throw new AgentError(`${type.name} has no view "${input.view}" (${type.views.map((v) => v.name).join(', ') || 'none yet'})`)
    const view = structuredClone(current)
    if (input.name !== undefined) {
      const name = input.name.trim()
      if (!name) throw new AgentError('a view needs a name')
      if (type.views.some((v) => v.id !== view.id && fold(v.name) === fold(name))) throw new AgentError(`${type.name} already has a view "${name}"`)
      view.name = name
    }
    this.applyView(view, input, target.space.id, [type], target.all, false)
    return this.saveViews(type, (views) => views.splice(views.findIndex((v) => v.id === view.id), 1, view), view.id)
  }

  /** Save a type's views as the app does (the type through the store and the change feed), and answer with one. */
  private saveViews(current: ObjectType, change: (views: ViewDef[]) => void, id: Id) {
    const type: ObjectType = structuredClone(current)
    change(type.views)
    type.updatedAt = this.options.now()
    this.store.putType(type)
    this.options.feed.emit({ kind: 'type', id: type.id, spaceId: type.spaceId })
    return this.viewOut(type.views.find((v) => v.id === id)!, [type], this.store.listTypes(type.spaceId), false)
  }

  /**
   * Apply what an agent gives to a view (or a query's display), checked against what the app's
   * menus offer for it: one sort and one grouping field, table columns on tables, cards on boards,
   * galleries, grids and walls. `query`: a Query object, which can also group by type.
   */
  private applyView(view: Omit<ViewDef, 'id' | 'name' | 'layout'> & { layout?: ViewLayout }, input: AgentViewInput, spaceId: Id, types: ObjectType[], all: ObjectType[], query: boolean) {
    const field = (name: string) => {
      const found = resolveField(name, types, all, true)
      if (splitPath(found.path)) throw new AgentError(`"${name}" is a field of related objects: only filters reach through relations`)
      return found
    }
    const unset = (key: keyof ViewDef) => delete (view as Record<string, unknown>)[key]
    if (input.layout !== undefined) view.layout = oneOf('layout', AGENT_VIEW_LAYOUTS, input.layout)
    const layout = view.layout ?? 'list'
    if (input.where !== undefined) {
      // Conditions the user saved on something hidden from agents come back as they were listed,
      // and stay as saved: agents can neither read their values nor change or drop them.
      // So do the groups around them: where each sits, and the all/any of its group and the outer ones.
      const keep = this.redactedConditions(view.filter, all)
      const filter = input.where.length ? this.filterGroup(spaceId, { where: input.where, ...(input.match ? { match: input.match } : {}) }, types, all, true, keep.length ? keep : undefined) : undefined
      if (keep.some((k) => !k.used)) throw new AgentError(`this view's filter has conditions on something hidden from agents ("${HIDDEN_VALUE}" in list_views): send each back unchanged, as list_views shows it; they cannot be changed or removed here. Nothing was saved`)
      if (filter && keep.length) {
        const placed = new Map<Filter, string>()
        groupChains(filter, (item, chain) => placed.set(item, chain))
        if (keep.some((k) => placed.get(k.placed!) !== k.chain)) throw new AgentError(KEEP_GROUPS)
      }
      if (filter) view.filter = filter
      else unset('filter')
    } else if (input.match !== undefined && view.filter) {
      const operator = input.match === 'any' ? 'or' : 'and'
      if (operator !== view.filter.operator && this.redactedConditions(view.filter, all).length) throw new AgentError(KEEP_GROUPS)
      view.filter.operator = operator
    }
    if (input.sort !== undefined) {
      if (input.sort.length > 1) throw new AgentError('a view sorts by one field')
      const rule = input.sort[0]
      if (!rule || fold(rule.field) === 'manual') {
        if (rule && layout !== 'kanban') throw new AgentError('only a board (kanban) has a manual order')
        unset('sort')
      } else {
        const { path, def } = field(rule.field)
        // A type's tab sorts by what its menu lists; a Query object's editor offers every field that is not a list of ids, and selects.
        if (query ? (fieldKind(path, def, all) === 'ids' && def?.kind !== 'select') || def?.kind === 'rich-text' : !['title', 'createdAt', 'updatedAt'].includes(path) && !(def && SORT_KINDS.includes(def.kind)))
          throw new AgentError(query ? `a view cannot sort by ${rule.field}: sort by a field that is not tags, types, collections, people or related objects` : `a view cannot sort by ${rule.field}: sort by title, createdAt, updatedAt or a ${SORT_KINDS.join(', ')} property`)
        view.sort = [{ field: path, direction: rule.direction ?? (path === 'title' ? 'asc' : 'desc') }]
      }
    }
    const groupable = (name: string) => {
      const { path, def } = field(name)
      if (!(['tags', 'createdBy', 'updatedBy', ...(query ? ['type'] : [])].includes(path) || (def && GROUP_KINDS.includes(def.kind)))) throw new AgentError(`cannot group by ${name}: group by tags, createdBy, updatedBy${query ? ', type' : ''} or a ${GROUP_KINDS.join(', ')} property`)
      return path
    }
    if (input.groupBy !== undefined) {
      const before = view.groupBy?.[0]?.field
      const path = input.groupBy === null ? undefined : groupable(input.groupBy)
      if (path) view.groupBy = [{ field: path }]
      else unset('groupBy')
      // A board's folded columns and their order belong to the field it was grouped by.
      if (path !== before && view.board) {
        const { collapsed: _c, columnOrder: _o, ...rest } = view.board
        view.board = rest
      }
    }
    if (input.swimlanes !== undefined) {
      if (layout !== 'kanban') throw new AgentError('swimlanes are rows of a board: set layout "kanban"')
      const { swimlanes: _s, collapsedLanes: _c, laneOrder: _o, ...rest } = view.board ?? {}
      view.board = input.swimlanes === null ? rest : { ...rest, swimlanes: groupable(input.swimlanes) }
    }
    if (input.columns !== undefined || input.wrap !== undefined) {
      if (layout !== 'table') throw new AgentError('columns are for the table layout: set layout "table"')
      if (input.columns === null) unset('table')
      else if (input.columns) view.table = this.columns(input.columns, types, field)
      if (input.wrap !== undefined) {
        view.table ??= { columns: [] }
        if (input.wrap) view.table.wrap = true
        else delete view.table.wrap
      }
    }
    if (input.cards !== undefined) {
      if (!isCardLayout(layout)) throw new AgentError(`cards are for the board, gallery, grid and wall layouts, not ${layout}`)
      const now = layout === 'kanban' ? view.board : view.cards?.[layout]
      const others = Object.fromEntries(Object.entries(now ?? {}).filter(([key]) => !CARD_KEYS.includes(key as keyof CardSettings)))
      const card = input.cards === null ? {} : this.cardSettings(input.cards, now, layout, types, field, view.groupBy?.[0]?.field)
      const next = { ...others, ...card }
      if (layout === 'kanban') view.board = next
      else {
        const cards = { ...view.cards }
        if (Object.keys(next).length) cards[layout] = next
        else delete cards[layout]
        view.cards = cards
      }
    }
    if (input.openIn !== undefined) {
      if (input.openIn === null) unset('openIn')
      else view.openIn = oneOf('openIn', ['page', 'pane'] as const, input.openIn)
    }
    if (view.board && !Object.keys(view.board).length) unset('board')
    if (view.cards && !Object.keys(view.cards).length) unset('cards')
  }

  /**
   * Table columns from names, in order, shown unless `hidden`; every other field follows hidden, so
   * the table shows exactly these. The title is always first, as in the app.
   */
  private columns(input: AgentColumnInput[], types: ObjectType[], field: (name: string) => { path: string; def?: PropertyDef }) {
    const fields = [...TABLE_FIELDS, ...types.flatMap((t) => t.properties).filter((p) => p.kind !== 'rich-text').map((p) => p.id)]
    const columns: TableColumn[] = []
    for (const column of input) {
      const { path, def } = field(column.field)
      if (def?.kind === 'rich-text' || !fields.includes(path)) throw new AgentError(`a table has no column ${column.field}`)
      if (columns.some((c) => c.field === path)) throw new AgentError(`column ${column.field} is listed twice`)
      if (column.width !== undefined && (!Number.isInteger(column.width) || column.width < 64 || column.width > 2000)) throw new AgentError(`column ${column.field}: a width is 64 to 2000 pixels`)
      columns.push({ field: path, ...(column.width ? { width: column.width } : {}), ...(column.hidden && path !== 'title' ? { hidden: true } : {}), ...(column.wrap ? { wrap: true } : {}) })
    }
    const title = columns.findIndex((c) => c.field === 'title')
    if (title < 0) columns.unshift({ field: 'title' })
    else if (title > 0) columns.unshift(...columns.splice(title, 1))
    for (const path of new Set(fields)) if (!columns.some((c) => c.field === path)) columns.push({ field: path, hidden: true })
    return { columns }
  }

  /** Card settings from words onto what a layout has; values equal to the layout's defaults are left out, as the app saves them. */
  private cardSettings(input: AgentCardInput, current: CardSettings | undefined, layout: CardLayout | 'kanban', types: ObjectType[], field: (name: string) => { path: string; def?: PropertyDef }, groupField: string | undefined): CardSettings {
    const out: CardSettings = Object.fromEntries(Object.entries(current ?? {}).filter(([key]) => CARD_KEYS.includes(key as keyof CardSettings)))
    if (input.fields !== undefined) {
      if (input.fields === null) delete out.cardFields
      else {
        out.cardFields = []
        for (const name of input.fields) {
          const { path, def } = field(name)
          const own = def && types.some((t) => t.properties.includes(def))
          if (path !== 'tags' && (!own || def.kind === 'rich-text' || def.id === BLOCKED_PROPERTY_ID)) throw new AgentError(`cards cannot show ${name}: show tags or a property of the type that is not rich text`)
          if (layout === 'kanban' && path === (groupField ?? '')) throw new AgentError(`a board's cards do not show ${name}: it is what the columns are`)
          if (!out.cardFields.includes(path)) out.cardFields.push(path)
        }
      }
    }
    const defaults = { cardCover: layout !== 'kanban', cardFit: false, cardPreview: layout !== 'gallery', cardLabels: false, cardSize: 'md' }
    const given = { cardCover: input.cover, cardFit: input.fit, cardPreview: input.preview, cardLabels: input.labels, cardSize: input.size === undefined ? undefined : oneOf('card size', ['sm', 'md', 'lg'] as const, input.size) }
    for (const [key, value] of Object.entries(given) as [keyof typeof defaults, unknown][]) {
      if (value === undefined) continue
      if (value === defaults[key]) delete out[key]
      else Object.assign(out, { [key]: value })
    }
    return out
  }

  /** A view as agents read it: fields, values and columns by name, and only the card settings of its layout. */
  private viewOut(view: Omit<ViewDef, 'layout'> & { layout?: ViewLayout; typeIds?: Id[] }, types: ObjectType[], all: ObjectType[], query: boolean) {
    const layout = view.layout ?? 'list'
    const name = (path: string) => fieldName(path, all)
    const card = layout === 'kanban' ? view.board : isCardLayout(layout) ? view.cards?.[layout] : undefined
    const cards = card && {
      ...(card.cardFields ? { fields: card.cardFields.map(name) } : {}),
      ...(card.cardCover !== undefined ? { cover: card.cardCover } : {}),
      ...(card.cardFit !== undefined ? { fit: card.cardFit } : {}),
      ...(card.cardPreview !== undefined ? { preview: card.cardPreview } : {}),
      ...(card.cardLabels !== undefined ? { labels: card.cardLabels } : {}),
      ...(card.cardSize ? { size: card.cardSize } : {}),
    }
    return {
      id: view.id,
      name: view.name,
      layout,
      ...(query ? { query: true, types: view.typeIds?.length ? types.map((t) => t.name) : 'all' } : {}),
      ...(view.filter?.items.length ? this.filterOut(view.filter, all) : {}),
      ...(view.sort?.length ? { sort: view.sort.map((r) => ({ field: name(r.field), direction: r.direction })) } : layout === 'kanban' ? { sort: [{ field: 'manual', direction: 'asc' }] } : {}),
      ...(view.groupBy?.[0] ? { groupBy: name(view.groupBy[0].field) } : {}),
      ...(view.table ? { columns: view.table.columns.filter((c) => !c.hidden).map((c) => ({ field: name(c.field), ...(c.width ? { width: c.width } : {}), ...(c.wrap ? { wrap: true } : {}) })), ...(view.table.wrap ? { wrap: true } : {}) } : {}),
      ...(cards && Object.keys(cards).length ? { cards } : {}),
      ...(layout === 'kanban' && view.board?.swimlanes ? { swimlanes: name(view.board.swimlanes) } : {}),
      ...(view.openIn ? { openIn: view.openIn } : {}),
    }
  }

  /** A filter group as agents write one: `{ match, where }`, with fields and values by name. */
  private filterOut(group: FilterGroup, all: ObjectType[]): { match: 'all' | 'any'; where: unknown[] } {
    return {
      match: group.operator === 'or' ? 'any' : 'all',
      where: group.items.map((item) => {
        if (item.kind === 'group') return this.filterOut(item, all)
        const path = splitPath(item.field)
        const def = all.flatMap((t) => t.properties).find((p) => p.id === (path?.field ?? item.field))
        const inner = path?.field ?? item.field
        const value = item.value?.kind === 'variable' ? variableName(item.value, all) : item.value?.kind === 'literal' && !Array.isArray(item.value.value) && this.hidesThrough(item.field, all) ? HIDDEN_VALUE : item.value && Array.isArray(item.value.value) ? item.value.value.map((id) => (this.hiddenValue(inner, def, id) ? HIDDEN_VALUE : this.valueName(inner, def, id, all))) : item.value?.value
        return { field: fieldName(item.field, all), operator: item.operator, ...(value !== undefined ? { value: Array.isArray(value) && value.length === 1 ? value[0] : value } : {}) }
      }),
    }
  }

  private readonly hidesThroughCache = new Map<string, boolean>()
  /**
   * Whether a value compared with a field of related objects ("Author.title is …") could tell about
   * one hidden from agents: the relation can point at an object they may not see. Such values are
   * redacted like hidden ids.
   */
  private hidesThrough(field: string, all: ObjectType[]): boolean {
    const split = splitPath(field)
    if (!split) return false
    const owner = all.find((t) => t.properties.some((p) => p.id === split.relation))
    const relation = owner?.properties.find((p) => p.id === split.relation)
    if (!owner || relation?.kind !== 'relation') return true
    const key = `${owner.spaceId}:${relation.targetTypeIds.join(',')}`
    let hides = this.hidesThroughCache.get(key)
    if (hides === undefined) {
      const targets = relation.targetTypeIds.length ? relation.targetTypeIds.flatMap((id) => this.store.listObjects(id)) : this.store.listSpaceObjects(owner.spaceId)
      hides = targets.some((o) => !this.visible(o))
      this.hidesThroughCache.set(key, hides)
    }
    return hides
  }

  /** Whether an id a filter compares names an object or tag agents may not see. */
  private hiddenValue(inner: string, def: PropertyDef | undefined, id: Id) {
    return (inner === 'tags' || inner === 'collections' || def?.kind === 'relation') && !this.visibleId(id)
  }

  /** The conditions of a saved filter that name something hidden from agents, with the values agents read for them. */
  private redactedConditions(group: FilterGroup | undefined, all: ObjectType[]): KeptConditions {
    const out: KeptConditions = []
    if (!group) return out
    groupChains(group, (item, chain) => {
      if (item.value?.kind !== 'literal') return
      if (!Array.isArray(item.value.value)) {
        if (this.hidesThrough(item.field, all)) out.push({ filter: item, shape: [HIDDEN_VALUE], chain, used: false })
        return
      }
      const inner = splitPath(item.field)?.field ?? item.field
      const def = all.flatMap((t) => t.properties).find((p) => p.id === inner)
      const shape = item.value.value.map((id) => (this.hiddenValue(inner, def, id) ? HIDDEN_VALUE : id))
      if (shape.includes(HIDDEN_VALUE)) out.push({ filter: item, shape, chain, used: false })
    })
    return out
  }

  /**
   * A condition sent back with "(hidden)" values: the saved one it stands for, unchanged (same field,
   * operator and visible values, as many hidden ones). Refused when none matches, or when several
   * that look alike to agents differ in what they hide.
   */
  private keptCondition(spaceId: Id, input: AgentFilter, path: string, inner: string, def: PropertyDef | undefined, keep: KeptConditions): Filter {
    const names = (Array.isArray(input.value) ? input.value : [String(input.value)]).map((n) => String(n).trim())
    const shape = names.map((name) => (name === HIDDEN_VALUE ? HIDDEN_VALUE : this.idOf(spaceId, input.field, inner, def, name)))
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])
    const matches = keep.filter((k) => !k.used && k.filter.field === path && k.filter.operator === input.operator && same(k.shape, shape))
    if (!matches.length) throw new AgentError(`${input.field} ${input.operator}: "${HIDDEN_VALUE}" stands for something hidden from agents in a condition the user saved; send that condition back unchanged, as list_views shows it (it cannot be changed here). Nothing was saved`)
    if (new Set(matches.map((k) => JSON.stringify(k.filter.value))).size > 1) throw new AgentError(`${input.field} ${input.operator}: several saved conditions with "${HIDDEN_VALUE}" look alike to agents; change this view's filter in the app. Nothing was saved`)
    const kept = matches[0]!
    kept.used = true
    kept.placed = structuredClone(kept.filter)
    return kept.placed
  }

  private summary(object: ObjectSummary) {
    const type = this.store.getType(object.typeId)
    return {
      id: object.id,
      title: object.title,
      type: type?.name ?? '',
      updatedAt: object.updatedAt,
      ...(object.date ? { date: dateText(object.date) } : {}),
      ...(object.preview ? { preview: object.preview } : {}),
      url: this.url(object.id),
    }
  }

  search(text: string, options: { space?: string; limit?: number } = {}) {
    const space = this.space(options.space)
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100)
    // Some matches may be hidden from agents: ask for more, then keep what they may see.
    const extra = this.hiddenTags(space.id).size ? limit * 3 : limit
    return this.store.search(space.id, text, extra).filter((o) => this.visible(o)).slice(0, limit).map((o) => this.summary(o))
  }

  /** An object with its properties in words and its text as Markdown. */
  private coverUrl(value: string): string {
    const url = URL.parse(value.trim())
    if (!url || !['http:', 'https:'].includes(url.protocol)) throw new AgentError('coverUrl must be an HTTP(S) URL')
    return url.href
  }

  private icon(value: string): Icon {
    const icon = parseIcon(value)
    if ('error' in icon) throw new AgentError(icon.error)
    return icon
  }

  private color(value: string): ColorName {
    const color = value.trim().toLowerCase()
    if (!isColorName(color)) throw new AgentError(`unknown color "${value}": use ${COLOR_NAMES.join(', ')} (null for the default)`)
    return color
  }

  /** Icon and color as given (null clears one), onto an object. */
  private looks(object: ObjectRecord, input: { icon?: string | null; color?: string | null }) {
    if (input.icon === null) delete object.icon
    else if (input.icon !== undefined) object.icon = this.icon(input.icon)
    if (input.color === null) delete object.color
    else if (input.color !== undefined) object.color = this.color(input.color)
  }

  /**
   * The ids of the tags paths name ("recipe/breakfast"), level by level as the app does; missing
   * levels are made (into `made`, to be saved with the object) unless `made` is not given, when a
   * path that names no tag is left out.
   */
  private tagIds(spaceId: Id, paths: string[], made?: ObjectRecord[]): Id[] {
    const tagType = this.store.getType(builtinTypeId(spaceId, 'tag'))
    if (!tagType) throw new AgentError('this space has no tags')
    const tags: Pick<ObjectRecord, 'id' | 'title' | 'parentId'>[] = [...this.store.listObjects(tagType.id), ...(made ?? [])]
    const ids: Id[] = []
    for (const path of paths) {
      const parts = tagPathParts(path)
      if (!parts.length) throw new AgentError(`"${path}" is not a tag`)
      let parentId: Id | undefined
      for (const title of parts) {
        let tag = childTag(tags, parentId, title)
        if (!tag && made) {
          const created = newObject(tagType, { title, ...(parentId ? { parentId } : {}) }, randomUUID(), this.options.now())
          made.push(created)
          tags.push(created)
          tag = created
        }
        parentId = tag?.id
        if (!tag) break
      }
      if (parentId && !ids.includes(parentId)) ids.push(parentId)
    }
    return ids
  }

  /** An object's tags after a change: added, removed or replaced by paths. */
  private retag(object: ObjectRecord, paths: string[], mode: 'add' | 'remove' | 'replace', made: ObjectRecord[]): Id[] {
    if (mode === 'replace') return this.tagIds(object.spaceId, paths, made)
    if (mode === 'add') return [...new Set([...object.tagIds, ...this.tagIds(object.spaceId, paths, made)])]
    // A one-part path also removes a nested tag of that title ("breakfast" for recipe/breakfast).
    const titles = new Set(paths.map(tagPathParts).filter((p) => p.length === 1).map((p) => p[0]!.toLowerCase()))
    const gone = new Set(this.tagIds(object.spaceId, paths))
    return object.tagIds.filter((id) => !gone.has(id) && !titles.has((this.titleOf(id) ?? '').trim().toLowerCase()))
  }

  setPinned(id: Id, pinned: boolean) {
    const object = this.object(id, true)
    const space = this.store.getSpace(object.spaceId)!
    const alreadyPinned = space.sidebar.some((section) => section.items.includes(id))
    if (pinned && !alreadyPinned) {
      const section = space.sidebar[0] ?? { id: randomUUID(), name: 'Pinned', items: [] }
      if (!space.sidebar.length) space.sidebar.push(section)
      section.items.push(id)
    } else if (!pinned && alreadyPinned) {
      for (const section of space.sidebar) section.items = section.items.filter((item) => item !== id)
    }
    if (pinned !== alreadyPinned) {
      this.store.putSpace(space)
      this.options.feed.emit({ kind: 'space', id: space.id, spaceId: space.id })
    }
    return this.getObject(id)
  }

  /**
   * Property values of an object in words, as get_object and query's `fields` return them:
   * relations as { id, title } (those agents may see), people as "Name (username)", options by
   * label, formulas computed; rich-text fields as Markdown in `text` (read from `content`, which
   * a summary leaves out). Empty values are left out.
   */
  private propertyValues(object: FormulaSubject & { content?: ObjectRecord['content'] }, defs: PropertyDef[], types: Map<Id, ObjectType>) {
    const titles = (ids: Id[]) => ids.filter(this.visibleId).map((i) => ({ id: i, title: this.visibleTitle(i) ?? '' }))
    const properties: Record<string, unknown> = {}
    const text: Record<string, string> = {}
    for (const def of defs) {
      if (def.kind === 'formula') {
        const related = (id: Id) => this.store.getObjectSummaries([id]).find((o) => o.spaceId === object.spaceId && this.reachable(o))
        const value = evaluateFormula(object, def, { types, related, personName: (id) => this.store.getUser(id)?.name, ...this.context() })
        if (value.kind !== 'empty') properties[def.name] = formulaOutput(value, this.captures.timeZone)
        continue
      }
      if (def.kind === 'rich-text') {
        const markdown = docToMarkdown(object.content?.[def.id], { titleOf: this.visibleTitle })
        if (markdown.trim()) text[def.name] = markdown
        continue
      }
      const value = object.props[def.id]
      if (value) properties[def.name] = valueOf(def, value, titles, this.personName)
    }
    return { properties, text }
  }

  /** An object's tags as paths ("recipe/breakfast"), as get_object lists them. */
  private tagPaths(object: Pick<ObjectSummary, 'tagIds'>) {
    return object.tagIds.map((id) => tagPath(id, (at) => this.store.getObjectSummaries([at])[0]))
  }

  getObject(id: Id) {
    const object = this.object(id)
    const type = this.store.getType(object.typeId)
    const types = new Map(this.store.listTypes(object.spaceId).map((t) => [t.id, t]))
    const { properties, text } = this.propertyValues(object, type?.properties ?? [], types)
    const backlinks = this.store
      .backlinks(object.id)
      .filter((b) => this.options.accounts.canUse(this.options.user.id, b.object.spaceId) && !b.object.deletedAt && this.visible(b.object))
      .map((b) => {
        // A relation pointing here, under the name its type gives this side ("Wrote").
        const def = b.kind === 'relation' ? this.store.getType(b.object.typeId)?.properties.find((p) => p.id === b.via) : undefined
        const as = def?.kind === 'relation' ? def.reverseName?.trim() : undefined
        return { id: b.object.id, title: b.object.title, kind: b.kind, ...(as ? { as } : {}) }
      })
    const space = this.store.getSpace(object.spaceId)
    const missing = type ? typeRuleProblems(type, object) : []
    return {
      id: object.id,
      title: object.title,
      type: type?.name ?? '',
      // The user's own description of the type: how they want its objects written.
      ...(type?.description ? { typeDescription: type.description } : {}),
      space: space?.name ?? '',
      url: this.url(object.id),
      coverUrl: object.coverUrl ?? null,
      icon: object.icon?.value ?? null,
      color: object.color ?? null,
      pinned: this.store.getSpace(object.spaceId)?.sidebar.some((section) => section.items.includes(id)) ?? false,
      createdAt: object.createdAt,
      updatedAt: object.updatedAt,
      ...(object.createdBy ? { createdBy: this.personName(object.createdBy) } : {}),
      ...(object.updatedBy ? { updatedBy: this.personName(object.updatedBy) } : {}),
      ...(object.createdVia ? { createdVia: object.createdVia } : {}),
      ...(object.updatedVia ? { updatedVia: object.updatedVia } : {}),
      ...(space?.agents?.context?.includes(object.id) ? { agentContext: true } : {}),
      ...(missing.length ? { missing } : {}),
      ...(object.date ? { date: dateText(object.date) } : {}),
      ...(object.tagIds.length ? { tags: this.tagPaths(object) } : {}),
      ...(object.media?.url ? { link: object.media.url } : {}),
      ...(Object.keys(properties).length ? { properties } : {}),
      ...(commentsOf(object).length ? { comments: commentsOf(object).map((c) => ({ by: this.personName(c.author), at: c.at, text: c.text })) } : {}),
      ...this.foodFacts(object),
      text,
      ...(type?.system === 'whiteboard' ? { board: `${readBoard(this.store.loadText(object.id) ?? new Y.Doc()).length} elements; read them with get_board, change them with edit_board` } : {}),
      ...(backlinks.length ? { backlinks } : {}),
    }
  }

  // Whiteboards ---------------------------------------------------------------------------------
  // A board's elements live in its Y.Doc (core board.ts); agents read and write them as nodes and
  // arrows with ids, and the change syncs like an edit made on a device.

  private whiteboard(id: Id) {
    const object = this.object(id)
    if (this.store.getType(object.typeId)?.system !== 'whiteboard') throw new AgentError(`"${object.title}" is not a whiteboard`)
    return object
  }

  /** An object of the board's space by id, link or exact title. */
  private boardObject(spaceId: Id, query: string): Id {
    const link = /\/o\/([^/?#\s]+)/.exec(query)?.[1]
    const byId = this.store.getObject(link ? decodeURIComponent(link) : query)
    if (byId && !byId.deletedAt && byId.spaceId === spaceId && this.visible(byId)) return byId.id
    const found = this.store.search(spaceId, query, 20).find((o) => fold(o.title) === fold(query) && this.visible(o))
    if (!found) throw new AgentError(`no object "${query}" in the board's space (search finds objects; use its id)`)
    return found.id
  }

  /** What an agent sees of an element (a stroke's ink left out; boxes in board coordinates). */
  private boardElement(element: BoardElement, all: Map<Id, BoardElement>) {
    if (element.kind === 'arrow') {
      const { id, from, to, label, color, relation, path, heads, fromSide, toSide, width, mentioned } = element
      const tips = arrowTips(element)
      const dash = lineDash(element)
      return {
        id, kind: 'arrow', from, to,
        ...{ label, color, relation, path, heads, fromSide, toSide, width },
        ...(tips.start !== 'none' || tips.end !== 'arrow' ? { startTip: tips.start, endTip: tips.end } : {}),
        ...(dash ? { dash, dashed: true } : {}),
        ...(mentioned ? { mentioned } : {}),
      }
    }
    let box = { x: element.x, y: element.y, w: element.w, h: element.h }
    if (isAttached(element)) {
      const parent = all.get(element.parent)
      if (parent && isPlaced(parent)) box = { x: parent.x + element.x * parent.w, y: parent.y + element.y * parent.h, w: element.w * parent.w, h: element.h * parent.h }
    }
    const rounded = { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) }
    const base = { id: element.id, kind: element.kind, ...rounded, ...(element.color ? { color: element.color } : {}), ...(element.rotation ? { rotation: element.rotation } : {}) }
    switch (element.kind) {
      case 'card': {
        const fields = element.fields?.length ? { fields: element.fields.map((f) => this.propertyName(element.objectId, f) ?? f) } : {}
        const title = this.labelOf(element.objectId)
        return { ...base, object: { id: element.objectId, title }, ...(element.view ? { view: element.view } : {}), ...fields }
      }
      case 'text':
        return { ...base, text: element.text }
      case 'sticky':
        return { ...base, text: element.text, ...(element.fontSize ? { fontSize: element.fontSize } : {}) }
      case 'shape':
        return { ...base, shape: element.shape, text: element.text, ...(element.fill ? { fill: element.fill } : {}), ...(element.border ? { border: element.border } : {}), ...(element.dash ? { dash: element.dash } : {}) }
      case 'frame':
        return { ...base, ...(element.title ? { title: element.title } : {}), ...(element.cover ? { cover: true } : {}) }
      case 'line': {
        // A loose arrow: its ends rather than its box.
        const { start, end } = lineEnds(element)
        const tips = arrowTips(element)
        return {
          id: element.id, kind: 'line', start, end,
          ...(element.color ? { color: element.color } : {}),
          ...(element.path ? { path: element.path } : {}),
          ...(tips.start !== 'none' || tips.end !== 'arrow' ? { startTip: tips.start, endTip: tips.end } : {}),
          ...(element.dash ? { dash: element.dash } : {}),
          ...(element.width ? { width: element.width } : {}),
        }
      }
      case 'stroke':
        return { ...base, ...(element.parent ? { drawnOn: element.parent } : {}), ...(element.highlight ? { highlight: true } : {}), ...(element.dash ? { dash: element.dash } : {}) }
    }
  }

  /** A board's elements and arrows; "canvas" gives it as a JSON Canvas (jsoncanvas.org) instead. */
  getBoard(id: Id, format: 'elements' | 'canvas' | 'mermaid' = 'elements') {
    const object = this.whiteboard(id)
    const elements = readBoard(this.store.loadText(id) ?? new Y.Doc())
    if (format === 'mermaid') return { id: object.id, title: object.title, mermaid: boardToMermaid(elements, (objectId) => this.visibleTitle(objectId) ?? this.labelOf(objectId)) }
    if (format === 'canvas') return boardToJsonCanvas(elements, (objectId) => {
        const title = this.visibleTitle(objectId)
        return title !== undefined ? { title, url: this.url(objectId) } : undefined
      })
    const all = new Map(elements.map((e) => [e.id, e]))
    return {
      id: object.id,
      title: object.title,
      url: this.url(object.id),
      elements: elements.filter((e) => e.kind !== 'arrow').map((e) => this.boardElement(e, all)),
      arrows: elements.filter((e) => e.kind === 'arrow').map((e) => this.boardElement(e, all)),
    }
  }

  /**
   * Change a board in one step: add elements (placed where given, else in a grid to the right of
   * what is there) and arrows between new ("ref") or existing elements, change or remove
   * elements, add a Mermaid flowchart or a JSON Canvas. Returns the board, and the ids given to refs.
   */
  editBoard(input: {
    id: Id
    add?: BoardAddInput[]
    arrows?: ({ from: string; to: string; label?: string; color?: string } & ArrowStyleInput)[]
    update?: (BoardPatchInput & { id: Id })[]
    remove?: Id[]
    mermaid?: string
    canvas?: unknown
    /** Lay the whole board out afterwards: in layers along its arrows, or in a grid. */
    layout?: Direction | 'grid'
  }) {
    const object = this.whiteboard(input.id)
    this.writable(object.spaceId)
    const doc = this.store.loadText(object.id) ?? new Y.Doc()
    const existing = readBoard(doc)
    const known = new Map(existing.map((e) => [e.id, e]))
    const refs: Record<string, Id> = {}
    const color = (value: string | undefined | null) => {
      if (value === undefined || value === null) return undefined
      if (!isColorName(value)) throw new AgentError(`unknown color "${value}" (${COLOR_NAMES.join(', ')})`)
      return value
    }

    // New elements: their boxes where given, else laid out together after the board's content.
    const additions: (NewBoardElement & { id: Id })[] = []
    const unplaced: { element: NewBoardElement & { id: Id }; size: { w: number; h: number } }[] = []
    for (const item of input.add ?? []) {
      const id = randomUUID()
      if (item.ref) {
        if (refs[item.ref]) throw new AgentError(`ref "${item.ref}" is used twice`)
        refs[item.ref] = id
      }
      const usual = item.kind === 'sticky' ? { w: 180, h: 180 } : item.kind === 'frame' ? { w: 640, h: 420 } : item.kind === 'text' ? { w: 240, h: 40 } : item.kind === 'card' ? { w: 260, h: 150 } : NODE_SIZE
      const size = { w: Math.max(24, Math.round(item.w ?? usual.w)), h: Math.max(24, Math.round(item.h ?? usual.h)) }
      const look = color(item.color) ? { color: color(item.color)! } : {}
      let element: NewBoardElement & { id: Id }
      const box = { x: Math.round(item.x ?? 0), y: Math.round(item.y ?? 0), ...size }
      if (item.kind === 'card') {
        if (!item.object) throw new AgentError('a card needs "object" (an object id or exact title)')
        element = { id, kind: 'card', objectId: this.boardObject(object.spaceId, item.object), ...box }
      } else if (item.kind === 'shape') {
        if (item.shape !== undefined && !isShapeName(item.shape)) throw new AgentError(`unknown shape "${item.shape}"`)
        element = { id, kind: 'shape', shape: item.shape ?? 'rectangle', text: item.text ?? '', ...box, ...look }
      } else if (item.kind === 'frame') element = { id, kind: 'frame', ...box, ...look, ...(item.title ? { title: item.title } : {}) }
      else if (item.kind === 'sticky' || item.kind === 'text') element = { id, kind: item.kind, text: item.text ?? '', ...box, ...look }
      else throw new AgentError(`unknown kind "${String((item as { kind: unknown }).kind)}" (card, text, sticky, shape, frame)`)
      Object.assign(element, Object.fromEntries(Object.entries(elementStyle(element.kind, item)).filter(([, v]) => v !== undefined)))
      additions.push(element)
      if (item.x === undefined || item.y === undefined) unplaced.push({ element, size })
    }
    const spots = gridBoxes(unplaced.map((u) => u.size), spotAfter([...existing, ...additions.filter((a) => !unplaced.some((u) => u.element === a))] as BoardElement[]))
    unplaced.forEach((u, i) => Object.assign(u.element, spots[i]))

    const resolve = (key: string) => {
      const id = refs[key] ?? (known.has(key) ? key : undefined)
      if (!id) throw new AgentError(`no element "${key}" (an id from get_board, or a ref of an added element)`)
      return id
    }
    for (const arrow of input.arrows ?? []) {
      const from = resolve(arrow.from)
      const to = resolve(arrow.to)
      if (from === to) throw new AgentError('an arrow needs two different elements')
      additions.push({ id: randomUUID(), kind: 'arrow', from, to, ...(arrow.label ? { label: arrow.label } : {}), ...(color(arrow.color) ? { color: color(arrow.color)! } : {}), ...arrowStyle(arrow, undefined) })
    }

    // A flowchart or a canvas goes after everything else.
    const after = () => spotAfter([...existing, ...additions] as BoardElement[])
    if (input.mermaid) {
      try {
        const graph = parseMermaidFlowchart(input.mermaid)
        additions.push(...graphToElements(graph, after(), randomUUID, (label) => this.store.search(object.spaceId, label, 10).find((o) => fold(o.title) === fold(label) && o.id !== object.id)?.id))
      } catch (error) {
        if (error instanceof MermaidError) throw new AgentError(error.message)
        throw error
      }
    }
    if (input.canvas !== undefined) {
      try {
        const canvas = typeof input.canvas === 'string' ? JSON.parse(input.canvas) : input.canvas
        const linked = (text: string) => {
          const match = /^\[[^\]]*\]\(([^)]+)\)$|^(\S+)$/.exec(text)
          const target = match?.[1] ?? match?.[2]
          if (!target || !/\/o\//.test(target)) return undefined
          try {
            return this.boardObject(object.spaceId, target)
          } catch {
            return undefined
          }
        }
        // The canvas's own corner goes where new content goes.
        const at = after()
        const nodes = Array.isArray(canvas?.nodes) ? canvas.nodes : []
        const minX = Math.min(0, ...nodes.map((n: { x?: number }) => n.x ?? 0))
        const minY = Math.min(0, ...nodes.map((n: { y?: number }) => n.y ?? 0))
        additions.push(...jsonCanvasToElements(canvas, randomUUID, linked, { x: at.x - minX, y: at.y - minY }))
      } catch (error) {
        if (error instanceof CanvasError || error instanceof SyntaxError) throw new AgentError(`canvas: ${error.message}`)
        throw error
      }
    }

    const patches: Record<Id, BoardPatch> = {}
    let cover: Id | null | undefined
    for (const change of input.update ?? []) {
      const element = known.get(change.id)
      if (!element) throw new AgentError(`no element "${change.id}" on the board`)
      const patch: BoardPatch = {}
      if (element.kind === 'arrow') {
        if (change.label !== undefined) patch.label = change.label || undefined
        Object.assign(patch, arrowStyle(change, element, true))
      } else {
        Object.assign(patch, elementStyle(element.kind, change))
        if (change.fields !== undefined && element.kind === 'card') patch.fields = change.fields.length ? change.fields.map((f) => this.propertyId(element.objectId, f)) : undefined
        for (const key of ['x', 'y', 'w', 'h'] as const) if (change[key] !== undefined && !isAttached(element)) patch[key] = Math.round(change[key])
        if (change.text !== undefined && 'text' in element) patch.text = change.text
        if (change.title !== undefined && element.kind === 'frame') patch.title = change.title || undefined
        if (change.cover !== undefined && element.kind === 'frame') cover = change.cover ? element.id : cover === undefined && element.cover ? null : cover
        if (change.view !== undefined && element.kind === 'card') {
          if (!CARD_VIEWS.includes(change.view as CardView)) throw new AgentError(`unknown card view "${change.view}" (${CARD_VIEWS.join(', ')})`)
          patch.view = change.view === 'card' ? undefined : (change.view as CardView)
        }
        if (change.shape !== undefined && element.kind === 'shape') {
          if (!isShapeName(change.shape)) throw new AgentError(`unknown shape "${change.shape}"`)
          patch.shape = change.shape
        }
      }
      if (change.color !== undefined && element.kind !== 'card') patch.color = change.color === null ? undefined : color(change.color)
      patches[change.id] = patch
    }
    for (const id of input.remove ?? []) if (!known.has(id)) throw new AgentError(`no element "${id}" on the board`)

    doc.transact(() => {
      const ids = addBoardElements(doc, additions)
      const frames = additions.filter((a) => a.kind === 'frame').map((a) => a.id)
      if (frames.length) sendToBack(doc, frames)
      if (Object.keys(patches).length) updateBoardElements(doc, patches)
      if (input.remove?.length) removeBoardElements(doc, input.remove)
      if (cover !== undefined) setCover(doc, cover)
      if (input.layout) {
        if (!['down', 'right', 'up', 'left', 'grid'].includes(input.layout)) throw new AgentError(`unknown layout "${input.layout}" (down, right, up, left, grid)`)
        updateBoardElements(doc, layoutBoardElements(readBoard(doc), input.layout))
      }
      return ids
    })
    const saved = this.store.putObject({ ...object, updatedAt: this.options.now() }, undefined, doc)
    this.changed(saved)
    return { ...this.getBoard(saved.id), ...(Object.keys(refs).length ? { refs } : {}) }
  }

  /** A day's note ("YYYY-MM-DD", today by default, in the user's calendar). */
  dailyNote(options: { day?: string; space?: string } = {}) {
    const space = this.space(options.space)
    const day = options.day ?? this.captures.today()
    if (!isValidDay(day)) throw new AgentError('day must be YYYY-MM-DD')
    const note = this.store.findObjectOnDay(builtinTypeId(space.id, 'daily-note'), day)
    return note && this.visible(note) ? { day, ...this.getObject(note.id) } : { day, id: null }
  }

  writeDailyNote(markdown: string, spaceQuery?: string, day = this.captures.today()) {
    if (!isValidDay(day)) throw new AgentError('day must be YYYY-MM-DD')
    const blocks = this.doc(markdown).content
    if (!blocks.some((block) => block.type !== 'paragraph' || block.content?.length)) throw new AgentError('daily note text is required')
    const space = this.space(spaceQuery, true)
    this.assertDailyNoteVisible(space.id, day)
    const note = writeDailyText(this.store, space.id, day, this.options.now(), blocks)
    this.changed(note)
    return { day, ...this.getObject(note.id) }
  }

  /**
   * Refuse a write into a day's note agents may not see: the note there is hidden (a hidden tag, or
   * a space hidden from agents), or, when there is none yet, the note made now would be: it gets
   * the id of the day's note and its default template's tags.
   */
  private assertDailyNoteVisible(spaceId: Id, day: string) {
    const typeId = builtinTypeId(spaceId, 'daily-note')
    const existing = this.store.findObjectOnDay(typeId, day)
    const template = existing ? undefined : defaultTemplate(this.store.listTemplates(spaceId), typeId)
    const note = existing ?? (template ? { id: dailyNoteId(spaceId, day), spaceId, tagIds: template.tagIds } : undefined)
    if (note && !this.visible(note)) throw new AgentError(`the daily note of ${day} is hidden from agents`)
  }

  /**
   * Objects of some types (names or ids; all types when empty), filtered and sorted like a query
   * in the app. Fields are property names (or ids), a relation's field as "Author.Country", or
   * built-in fields: title, tags, createdAt, updatedAt, createdBy, updatedBy, date, type. Select values
   * are option labels; people are usernames or names ("me": the user). Conditions nest in groups
   * (`{ match, where }`); with `groupBy`, the objects come in groups by that field's values.
   *
   * `fields`: property names (or ids) and built-in fields whose values come with each object, as
   * get_object gives them, so a list is read in one call instead of one get_object per object
   * (in groups too). `offset` pages a list without `groupBy`: `nextOffset` is there while more
   * objects follow. Pages are slices of the same sorted result; ties in the sort come in id order
   * (`tiesById`), so an edit between pages moves only the object whose sort key it changes.
   */
  query(options: { space?: string; types?: string[]; where?: AgentWhere[]; match?: 'all' | 'any'; sort?: { field: string; direction?: 'asc' | 'desc' }[]; groupBy?: string; limit?: number; offset?: number; fields?: string[] } = {}) {
    const space = this.space(options.space)
    const types = (options.types ?? []).map((t) => this.type(space.id, t))
    const all = this.store.listTypes(space.id).filter((t) => !t.deletedAt)
    const among = types.length ? types : all
    const field = (name: string) => resolveField(name, among, all)
    const filter = options.where?.length ? this.filterGroup(space.id, { where: options.where, ...(options.match ? { match: options.match } : {}) }, among, all, false) : undefined
    const query: QueryDef = {
      typeIds: types.map((t) => t.id),
      ...(filter ? { filter } : {}),
      ...(options.sort?.length ? { sort: options.sort.map((r) => ({ field: field(r.field).path, direction: r.direction ?? 'asc' })) } : {}),
    }
    const group = options.groupBy ? field(options.groupBy) : undefined
    if (group && (splitPath(group.path) || group.def?.kind === 'rich-text')) throw new AgentError(`results cannot be grouped by "${options.groupBy}"`)
    // Groups are capped (limit per group, MAX_GROUPS, MAX_GROUPED) rather than paged.
    if (group && options.offset) throw new AgentError('offset pages results without groupBy; with groupBy, each group lists up to limit objects')
    // Checked before the query runs: an unknown field is refused at once.
    const values = options.fields?.length ? this.fieldReader(options.fields, types.length ? types : all, space.id) : undefined
    const rows = querySpace(this.store, space.id, { query, today: this.captures.today(), timeZone: this.captures.timeZone, me: this.options.user.id, people: this.store.people(space.id), canSee: (o) => this.reachable(o), tiesById: true }, this.options.now())
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500)
    const offset = Math.max(Math.floor(options.offset ?? 0), 0)
    const seen = rows.filter((o) => this.visible(o))
    const row = (o: ObjectSummary) => ({ ...this.summary(o), ...values?.(o) })
    if (group) {
      const groups = this.groups(seen, group.path, group.def, all, limit, row)
      return { total: seen.length, groupBy: options.groupBy, groupCount: groups.count, groups: groups.groups, ...(groups.truncated ? { truncated: true } : {}) }
    }
    const page = seen.slice(offset, offset + limit)
    return {
      total: seen.length,
      ...(offset ? { offset } : {}),
      objects: page.map(row),
      ...(offset + page.length < seen.length ? { nextOffset: offset + page.length } : {}),
    }
  }

  /**
   * What query's `fields` adds to each object: built-in fields under get_object's names, the
   * properties of the object's own type named so in `properties` (rich text in `text`). A bare
   * name is the built-in field when there is one; `property:Name` (or a property's id) is always
   * the property, for one named like a built-in (Link, Color, Date). A name that is neither a
   * built-in nor a property of `types` is refused, listing the valid ones.
   */
  private fieldReader(names: string[], types: ObjectType[], spaceId: Id) {
    const builtIns: string[] = []
    const wanted: string[] = []
    for (const name of names) {
      // "property:Link" is the property, where a bare "Link" would be the built-in field.
      const property = /^property:/i.test(name) ? name.slice('property:'.length).trim() : undefined
      const byId = types.some((t) => t.properties.some((p) => p.id === name))
      const builtIn = property === undefined && !byId ? QUERY_VALUE_FIELDS.find((f) => fold(f) === fold(name)) : undefined
      const asked = property ?? name
      if (builtIn) builtIns.push(builtIn)
      else if (types.some((t) => t.properties.some((p) => p.id === asked || fold(p.name) === fold(asked)))) wanted.push(asked)
      else {
        const names = [...new Set(types.flatMap((t) => t.properties.map((p) => (QUERY_VALUE_FIELDS.some((f) => fold(f) === fold(p.name)) ? `property:${p.name}` : p.name))))]
        throw new AgentError(`unknown field "${name}" (fields: ${[...QUERY_VALUE_FIELDS, ...names].join(', ')})`)
      }
    }
    const typesById = new Map(this.store.listTypes(spaceId).map((t) => [t.id, t]))
    // Per type: the properties asked for, found by id or name on that type.
    const defsOf = new Map<Id, PropertyDef[]>()
    const defs = (typeId: Id) => {
      let found = defsOf.get(typeId)
      if (!found) {
        const properties = typesById.get(typeId)?.properties ?? []
        found = properties.filter((p) => wanted.some((w) => p.id === w || fold(p.name) === fold(w)))
        defsOf.set(typeId, found)
      }
      return found
    }
    return (object: ObjectSummary) => {
      const out: Record<string, unknown> = {}
      for (const field of builtIns) {
        switch (field) {
          case 'tags':
            if (object.tagIds.length) out.tags = this.tagPaths(object)
            break
          case 'createdBy':
          case 'updatedBy':
            if (object[field]) out[field] = this.personName(object[field])
            break
          case 'createdVia':
          case 'updatedVia':
          case 'createdAt':
            if (object[field]) out[field] = object[field]
            break
          case 'coverUrl':
            out.coverUrl = object.coverUrl ?? null
            break
          case 'icon':
            out.icon = object.icon?.value ?? null
            break
          case 'color':
            out.color = object.color ?? null
            break
          case 'link':
            if (object.media?.url) out.link = object.media.url
            break
          // title, type, updatedAt and date are in every object already.
        }
      }
      const asked = defs(object.typeId)
      if (asked.length) {
        // Rich text lives in the object's content, which a summary leaves out. One read per row:
        // the store has no batch read of full objects, and this one is a primary-key lookup in
        // the same process (SQLite): 500 of them, with twenty-paragraph texts, took about 25 ms
        // on a laptop (Nov 2026), little next to rendering the Markdown.
        const full = asked.some((d) => d.kind === 'rich-text') ? this.store.getObject(object.id) : undefined
        const { properties, text } = this.propertyValues(full ?? object, asked, typesById)
        if (Object.keys(properties).length) out.properties = properties
        if (Object.keys(text).length) out.text = text
      }
      return out
    }
  }

  /**
   * Objects in groups by a field's values, as a grouped view shows them: a select's options in
   * their order, days in order, anything else largest first; objects without a value last. One
   * object is in every group it has a value of (each of its tags).
   */
  private groups(objects: ObjectSummary[], path: string, def: PropertyDef | undefined, all: ObjectType[], limit: number, row: (object: ObjectSummary) => Record<string, unknown> = (o) => this.summary(o)) {
    // Formulas read through relations and tags as in a query; what agents may not see reads as missing.
    const related = (id: Id) => {
      const found = this.store.getObjectSummaries([id])[0]
      return found && objects.some((o) => o.spaceId === found.spaceId) && this.visibleId(id) ? found : undefined
    }
    const context = { types: new Map(all.map((t) => [t.id, t])), today: this.captures.today(), timeZone: this.captures.timeZone, related }
    const buckets = new Map<string, ObjectSummary[]>()
    const none: ObjectSummary[] = []
    const ids = fieldKind(path, def, all) === 'ids'
    for (const object of objects) {
      // What agents may not see (a hidden related object) names no group.
      const keys = groupKeys(object, path, context).filter((key) => !ids || path === 'type' || def?.kind === 'select' || def?.kind === 'person' || path === 'createdBy' || path === 'updatedBy' || this.visibleId(key))
      if (!keys.length) none.push(object)
      for (const key of keys) buckets.set(key, [...(buckets.get(key) ?? []), object])
    }
    let keys = [...buckets.keys()]
    if (def?.kind === 'select') keys = def.options.map((o) => o.id).filter((id) => buckets.has(id))
    else if (fieldKind(path, def, all) === 'date') keys.sort()
    else keys.sort((a, b) => buckets.get(b)!.length - buckets.get(a)!.length)
    // `limit` objects per group, at most MAX_GROUPS groups and MAX_GROUPED objects in all, so a
    // field with a value per object (a title) does not list the whole space.
    const entries = [...keys.map((key) => ({ key: key as string | null, objects: buckets.get(key)! })), ...(none.length ? [{ key: null, objects: none }] : [])]
    let room = MAX_GROUPED
    let truncated = entries.length > MAX_GROUPS
    const groups = entries.slice(0, MAX_GROUPS).map(({ key, objects: members }) => {
      const listed = members.slice(0, Math.min(limit, room))
      room -= listed.length
      if (listed.length < Math.min(limit, members.length)) truncated = true
      return { value: key === null ? null : this.valueName(path, def, key, all), count: members.length, objects: listed.map(row) }
    })
    return { count: entries.length, groups, truncated }
  }

  /** An id a field holds as agents name it: an option's label, a person, a tag's path, a type's or an object's title. */
  private valueName(path: string, def: PropertyDef | undefined, id: string, all: ObjectType[]): string {
    if (def?.kind === 'select') return def.options.find((o) => o.id === id)?.label ?? id
    if (def?.kind === 'person' || path === 'createdBy' || path === 'updatedBy') return this.store.getUser(id)?.username ?? id
    if (path === 'type') return all.find((t) => t.id === id)?.name ?? id
    if (path === 'tags') return tagPath(id, (tag) => this.store.getObjectSummaries([tag])[0])
    if (def?.kind === 'relation' || path === 'collections') return this.titleOf(id) ?? id
    return id
  }

  /**
   * A filter group from conditions in words, nested in `{ match, where }` groups. `strict` (saved
   * views): every field, operator and value must be one the app's filter editor offers, and values
   * must name what exists, so the view shows what was meant; "me" and "today" ("today-7") are kept
   * as the variables the app resolves for whoever looks.
   */
  private filterGroup(spaceId: Id, input: { where: AgentWhere[]; match?: 'all' | 'any' }, types: ObjectType[], all: ObjectType[], strict: boolean, keep?: KeptConditions, depth = 0): FilterGroup {
    // The app's filter editor nests groups two levels deep.
    if (strict && depth > 2) throw new AgentError('filter groups nest two levels deep at most, as in the app')
    return {
      kind: 'group',
      operator: input.match === 'any' ? 'or' : 'and',
      items: input.where.map((item) => ('where' in item ? this.filterGroup(spaceId, item, types, all, strict, keep, depth + 1) : this.condition(spaceId, item, types, all, strict, keep))),
    }
  }

  private condition(spaceId: Id, input: AgentFilter, types: ObjectType[], all: ObjectType[], strict: boolean, keep?: KeptConditions): Filter {
    const { path, def } = resolveField(input.field, types, all, strict)
    const inner = splitPath(path)?.field ?? path
    const kind = fieldKind(inner, def, all)
    if (strict) {
      if (def?.kind === 'rich-text') throw new AgentError(`${input.field} is rich text: filter on title or another field`)
      if (!OPERATORS[kind].includes(input.operator)) throw new AgentError(`${input.field}: "${input.operator}" does not apply to it (${OPERATORS[kind].join(', ')})`)
    }
    const filter: Filter = { kind: 'filter', field: path, operator: input.operator }
    const values = Array.isArray(input.value) ? input.value : [input.value]
    if (keep && values.includes(HIDDEN_VALUE)) return this.keptCondition(spaceId, input, path, inner, def, keep)
    if (UNARY_OPERATORS.includes(input.operator)) return filter
    const value = this.filterValue(spaceId, input, inner, def, kind, strict, all)
    return value ? { ...filter, value } : filter
  }

  private filterValue(spaceId: Id, input: AgentFilter, inner: string, def: PropertyDef | undefined, kind: ReturnType<typeof fieldKind>, strict: boolean, all: ObjectType[]): FilterValue | undefined {
    const raw = input.value
    if (raw === undefined) {
      if (strict) throw new AgentError(`${input.field} ${input.operator}: give a value`)
      return undefined
    }
    const person = def?.kind === 'person' || inner === 'createdBy' || inner === 'updatedBy'
    if (person && typeof raw === 'string' && fold(raw) === 'me') return { kind: 'variable', name: 'me' }
    const today = kind === 'date' && typeof raw === 'string' ? /^today\s*([+-]\s*\d+)?$/i.exec(raw.trim()) : null
    if (today) return { kind: 'variable', name: 'today', ...(today[1] ? { offsetDays: Number(today[1].replace(/\s/g, '')) } : {}) }
    // The other variables a view's filter editor offers: the page a view is embedded in ("parent",
    // for related objects, tags and collections; "parent.createdAt" for dates), the current sprint.
    if (strict && typeof raw === 'string') {
      const word = raw.trim()
      const objects = inner === 'tags' || inner === 'collections' || def?.kind === 'relation'
      if (objects && fold(word) === 'parent') return { kind: 'variable', name: 'parent' }
      if (def?.kind === 'relation' && fold(word) === 'current-sprint' && def.targetTypeIds.includes(builtinTypeId(spaceId, 'sprint'))) return { kind: 'variable', name: 'current-sprint' }
      const parentField = kind === 'date' ? /^parent\.(.+)$/i.exec(word) : null
      if (parentField) {
        const name = parentField[1]!.trim()
        const field = PARENT_DATE_FIELDS.find((f) => fold(f) === fold(name)) ?? all.flatMap((t) => t.properties).find((p) => p.kind === 'date' && (p.id === name || fold(p.name) === fold(name)))?.id
        if (!field) throw new AgentError(`${input.field} ${input.operator}: the page has no date "${name}" (parent.createdAt, parent.updatedAt, parent.date or a date property)`)
        return { kind: 'variable', name: 'parent', field }
      }
    }
    if (!strict) {
      const value = def?.kind === 'select' ? selectValue(def, raw) : person ? this.personValue(spaceId, raw) : raw
      return value === undefined ? undefined : { kind: 'literal', value }
    }
    const where = `${input.field} ${input.operator}`
    if (kind === 'number') {
      const number = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN
      if (!Number.isFinite(number)) throw new AgentError(`${where}: give a number`)
      return { kind: 'literal', value: number }
    }
    if (kind === 'date') {
      if (typeof raw !== 'string' || Number.isNaN(Date.parse(raw))) throw new AgentError(`${where}: give a date as YYYY-MM-DD, or "today" ("today-7", "today+3")`)
      return { kind: 'literal', value: raw }
    }
    if (kind !== 'ids') {
      if (Array.isArray(raw)) throw new AgentError(`${where}: give one value`)
      return { kind: 'literal', value: String(raw) }
    }
    const names = (Array.isArray(raw) ? raw : [String(raw)]).map((n) => n.trim()).filter(Boolean)
    if (!names.length) throw new AgentError(`${where}: give a value`)
    return { kind: 'literal', value: names.map((name) => this.idOf(spaceId, input.field, inner, def, name)) }
  }

  /** What a name in an ids filter stands for: an option, a person, a tag, a type or an object; refused when nothing is. */
  private idOf(spaceId: Id, field: string, inner: string, def: PropertyDef | undefined, name: string): Id {
    if (def?.kind === 'select') {
      const option = def.options.find((o) => o.id === name || fold(o.label) === fold(name))
      if (!option) throw new AgentError(`${field} has no option "${name}" (${def.options.map((o) => o.label).join(', ') || 'it has none'})`)
      return option.id
    }
    if (def?.kind === 'person' || inner === 'createdBy' || inner === 'updatedBy') {
      const found = findPerson(this.store.people(spaceId), name, this.options.user.id)
      if (!found) throw new AgentError(`${field}: no member "${name}" in this space`)
      return found.id
    }
    if (inner === 'type') return this.type(spaceId, name).id
    if (inner === 'tags') {
      const [id] = this.tagIds(spaceId, [name])
      if (!id || this.hiddenTags(spaceId).has(id)) throw new AgentError(`${field}: no tag "${name}"`)
      return id
    }
    const typeIds = def?.kind === 'relation' ? def.targetTypeIds : inner === 'collections' ? [builtinTypeId(spaceId, 'collection')] : []
    const byId = this.store.getObjectSummaries([name])[0]
    const candidates = byId ? [byId] : typeIds.length ? typeIds.flatMap((id) => this.store.listObjects(id)) : this.store.listSpaceObjects(spaceId)
    const found = candidates.find((o) => o.spaceId === spaceId && !o.deletedAt && !o.template && (o.id === name || fold(o.title) === fold(name)) && this.visible(o))
    if (!found) throw new AgentError(`${field}: no object "${name}"`)
    return found.id
  }

  /** Usernames or names (or "me") as the user ids a person filter compares; unknown ones stay as given. */
  private personValue(spaceId: Id, value: AgentFilter['value']) {
    if (value === undefined) return value
    const people = this.store.people(spaceId)
    const id = (name: string) => findPerson(people, name, this.options.user.id)?.id ?? name
    return Array.isArray(value) ? value.map(id) : [id(String(value))]
  }

  /** What was captured in the last days (newest first), with the objects in each item. */
  inbox(options: { space?: string; days?: number; includeDone?: boolean } = {}) {
    const space = this.space(options.space)
    const items = listInbox(this.store, space.id, this.captures.today(), Math.min(Math.max(options.days ?? 7, 1), 365)).filter((i) => options.includeDone || !i.done)
    return items.map((item) => ({
      id: item.id,
      day: item.day,
      at: item.at,
      channel: item.channel,
      done: item.done,
      dailyNoteId: item.noteId,
      text: docToMarkdown({ type: 'doc', content: item.content }, { titleOf: this.visibleTitle }),
      objects: item.objectIds.filter(this.visibleId).map((id) => ({ id, title: this.visibleTitle(id) ?? '' })),
    }))
  }

  // Writing -------------------------------------------------------------------

  private doc(markdown: string): Doc {
    try {
      return checkDoc(markdownToDoc(markdown) as never) as Doc
    } catch (error) {
      throw new AgentError(`the Markdown does not make a valid document: ${(error as Error).message}`)
    }
  }

  /** Values by property name; select options and related objects are created when missing. */
  private props(type: ObjectType, values: Record<string, unknown>) {
    const toClear = Object.entries(values).flatMap(([key, value]) => (value === null || value === '' ? [key] : []))
    const parsed = parseProperties(type, Object.fromEntries(Object.entries(values).filter(([key]) => !toClear.includes(key))), this.context(type.spaceId))
    if (parsed.errors.length) throw new AgentError(`could not set ${parsed.errors.join('; ')}`)
    const cleared = toClear.map((key) => {
      const def = type.properties.find((p) => p.id === key || fold(p.name) === fold(key))
      if (!def) throw new AgentError(`could not set ${key}: no such property`)
      return def.id
    })
    const { props, related } = this.captures.applyLine(type.spaceId, type, parsed)
    return { props, related, cleared }
  }

  private textField(type: ObjectType, field?: string): Id {
    const fields = type.properties.filter((p) => p.kind === 'rich-text')
    if (!field) return fields[0]?.id ?? BODY_PROPERTY_ID
    const def = fields.find((p) => p.id === field || fold(p.name) === fold(field))
    if (!def) throw new AgentError(`${type.name} has no text field "${field}" (it has ${fields.map((p) => p.name).join(', ') || 'none'})`)
    return def.id
  }

  /** The space's templates (by type) and snippets, with the questions each asks. */
  templates(spaceQuery?: string) {
    const space = this.space(spaceQuery)
    const typeNames = new Map(this.store.listTypes(space.id).map((t) => [t.id, t.name]))
    return this.store.listTemplates(space.id).map((t) => ({
      id: t.id,
      name: t.template!.name,
      kind: t.template!.kind,
      ...(t.template!.kind === 'template' ? { type: typeNames.get(t.typeId) ?? '', ...(t.template!.default ? { default: true } : {}) } : {}),
      ...(t.template!.kind === 'snippet' && t.template!.trigger ? { trigger: t.template!.trigger } : {}),
      asks: templateAsks(t),
    }))
  }

  /**
   * A new object. It starts from the type's default template, or the one `template` names
   * ("blank" for none), its questions answered by `answers`; the given title, properties and
   * Markdown win over the template's (the Markdown goes after its text).
   */
  createObject(input: { type: string; coverUrl?: string; title?: string; space?: string; properties?: Record<string, unknown>; markdown?: string; template?: string; answers?: Record<string, string>; tags?: string[]; icon?: string | null; color?: string | null }) {
    const space = this.space(input.space, true)
    const type = this.type(space.id, input.type)
    if (type.system === 'daily-note') throw new AgentError('daily notes are written by write_daily_note')
    const { props: given, related } = this.props(type, input.properties ?? {})
    const templates = this.store.listTemplates(space.id)
    const wanted = input.template?.trim()
    const template = wanted?.toLowerCase() === 'blank' ? undefined : wanted ? findTemplate(templates, type.id, wanted) : defaultTemplate(templates, type.id)
    if (wanted && wanted.toLowerCase() !== 'blank' && !template) {
      const names = typeTemplates(templates, type.id).map((t) => t.template!.name)
      throw new AgentError(`${type.name} has no template “${wanted}”${names.length ? ` (it has ${names.join(', ')})` : ''}`)
    }
    const at = this.options.now()
    const made = template
      ? applyTemplate(template, type, {
          at,
          today: this.captures.today(),
          timeZone: this.captures.timeZone,
          ...(input.title?.trim() ? { title: input.title.trim() } : {}),
          me: this.options.user.id,
          people: this.store.people(space.id),
          answers: input.answers ?? {},
          types: new Map(this.store.listTypes(space.id).map((t) => [t.id, t])),
        })
      : undefined
    const field = this.textField(type)
    const content = { ...made?.content }
    if (input.markdown?.trim()) content[field] = { type: 'doc' as const, content: [...(content[field]?.content ?? []), ...this.doc(input.markdown).content] }
    const props = { ...made?.props, ...given }
    const extra = template ? { tagIds: [...template.tagIds], ...(template.icon ? { icon: template.icon } : {}) } : {}
    const object = newObject(type, { ...extra, ...(input.coverUrl !== undefined ? { coverUrl: this.coverUrl(input.coverUrl) } : {}), title: made?.title ?? input.title?.trim() ?? '', props, content }, randomUUID(), at)
    this.looks(object, input)
    const tags: ObjectRecord[] = []
    if (input.tags?.length) object.tagIds = this.retag(object, input.tags, 'add', tags)
    this.followRules(type, object)
    const stored = this.store.transaction(() => {
      for (const other of [...tags, ...related]) this.store.putObject(other)
      return this.store.putObject(object)
    })
    for (const other of [...tags, ...related]) this.changed(other)
    this.changed(stored)
    return this.getObject(stored.id)
  }

  /**
   * Change an object: its title, properties (null clears one), and text: Markdown appended to a
   * text field (the first by default), put before it, or replacing it.
   */
  /** A comment on an object, as the user (@username mentions a member). */
  addComment(input: { id: Id; text: string }) {
    const existing = this.object(input.id, 'comment')
    const object: ObjectRecord = { ...existing, props: { ...existing.props }, updatedAt: this.options.now() }
    try {
      addComment(object, this.options.user.id, input.text, this.options.now())
    } catch (error) {
      if (error instanceof CommentError) throw new AgentError(error.message)
      throw error
    }
    const saved = this.store.putObject(object)
    this.changed(saved)
    return { id: saved.id, comments: commentsOf(saved).length, url: this.url(saved.id) }
  }

  updateObject(input: {
    id: Id
    coverUrl?: string | null
    title?: string
    properties?: Record<string, unknown>
    markdown?: string
    mode?: 'append' | 'prepend' | 'replace'
    field?: string
    tags?: string[]
    tagsMode?: 'add' | 'remove' | 'replace'
    icon?: string | null
    color?: string | null
  }) {
    const existing = this.object(input.id, true)
    const type = this.store.getType(existing.typeId)
    if (!type) throw new AgentError(`no type for ${input.id}`)
    const object: ObjectRecord = { ...existing, props: { ...existing.props }, content: { ...existing.content } }
    if (input.coverUrl === null) delete object.coverUrl
    else if (input.coverUrl !== undefined) object.coverUrl = this.coverUrl(input.coverUrl)
    if (input.title !== undefined) object.title = input.title.trim()
    this.looks(object, input)
    const tags: ObjectRecord[] = []
    if (input.tags) object.tagIds = this.retag(object, input.tags, input.tagsMode ?? 'add', tags)
    let related: ObjectRecord[] = []
    if (input.properties) {
      const changes = this.props(type, input.properties)
      Object.assign(object.props, changes.props)
      for (const id of changes.cleared) delete object.props[id]
      related = changes.related
    }
    if (input.markdown !== undefined) {
      const field = this.textField(type, input.field)
      const mode = input.mode ?? 'append'
      if (mode === 'replace') {
        if (input.markdown.trim()) object.content[field] = this.doc(input.markdown)
        else delete object.content[field]
      } else {
        const added = this.doc(input.markdown).content
        const current = [...(object.content[field]?.content ?? [])]
        // An empty last (or first) line is where the editor's cursor waits; the new text takes it.
        const blank = (node: (typeof current)[number] | undefined) => node?.type === 'paragraph' && !node.content?.length
        if (mode === 'append') while (blank(current.at(-1))) current.pop()
        else while (blank(current[0])) current.shift()
        object.content[field] = { type: 'doc', content: mode === 'append' ? [...current, ...added] : [...added, ...current] }
      }
    }
    object.updatedAt = this.options.now()
    this.followRules(type, object)
    related = [...tags, ...related]
    const stored = this.store.transaction(() => {
      for (const other of related) this.store.putObject(other)
      return this.store.putObject(completeRepeat(object, existing, type, this.captures.timeZone))
    })
    for (const other of related) this.changed(other)
    this.changed(stored)
    return this.getObject(stored.id)
  }

  // Habits --------------------------------------------------------------------

  /** A habit by id or title (accents and case ignored) in a space. */
  private habit(query: string, spaceId: Id): ObjectRecord {
    const byId = this.store.getObject(query)
    if (byId && !byId.deletedAt && byId.spaceId === spaceId && this.store.getType(byId.typeId)?.system === 'habit') return byId
    const type = this.store.getType(builtinTypeId(spaceId, 'habit'))
    const match = type ? this.store.listObjects(type.id).find((h) => fold(h.title) === fold(query)) : undefined
    if (!match) throw new AgentError(`no habit "${query}" (list_habits shows them)`)
    return this.object(match.id)
  }

  private habitInfo(habit: Pick<ObjectSummary, 'id' | 'title' | 'props' | 'createdAt'>, day: string, recent: number) {
    const stats = habitStats(habit, this.captures.today())
    const target = habitTarget(habit)
    const weekdays = habitWeekdays(habit)
    return {
      id: habit.id,
      title: habit.title,
      url: this.url(habit.id),
      ...(weekdays.length ? { repeatsOn: weekdays } : { repeatsOn: 'every day' }),
      ...(target ? { dailyGoal: target, unit: habitUnit(habit) || undefined } : {}),
      ...(habitFoodRule(habit) ? { fromFood: habitFoodRule(habit) } : {}),
      ...(habitRemindAt(habit) ? { remindAt: habitRemindAt(habit) } : {}),
      ...(isHabitPaused(habit) ? { paused: true } : {}),
      day: { day, scheduled: isHabitScheduled(habit, day), done: isHabitDone(habit, day), ...(target ? { amount: habitValue(habit, day) } : {}) },
      stats: {
        currentStreak: stats.current,
        bestStreak: stats.best,
        thisWeek: `${stats.weekDone}/${stats.weekScheduled}`,
        last30Days: `${Math.round(stats.rate30 * 100)}%`,
        timesDone: stats.total,
        ...(target ? { averagePerDay: Math.round(stats.average30 * 10) / 10 } : {}),
      },
      ...(recent > 0
        ? {
            recent: Array.from({ length: recent }, (_, i) => addDays(day, i - recent + 1)).map((d) =>
              target ? { day: d, amount: habitValue(habit, d), done: isHabitDone(habit, d) } : { day: d, done: isHabitDone(habit, d) }
            ),
          }
        : {}),
    }
  }

  /** The habits of a space with a day's state (today by default), streaks and rates, and the last `recent` days. */
  habits(options: { space?: string; day?: string; recent?: number } = {}) {
    const space = this.space(options.space)
    const day = options.day ?? this.captures.today()
    if (!isValidDay(day)) throw new AgentError('day must be YYYY-MM-DD')
    const type = this.store.getType(builtinTypeId(space.id, 'habit'))
    if (!type) return []
    const recent = Math.min(Math.max(options.recent ?? 7, 0), 60)
    const habits = habitsWithFood(this.store, space.id, this.store.listObjects(type.id).filter((h) => this.visible(h)), this.captures.today())
    return habits.sort((a, b) => a.title.localeCompare(b.title)).map((habit) => this.habitInfo(habit, day, recent))
  }

  /**
   * Log a habit on a day (today by default): done or not, or for a habit with a daily goal an
   * amount (set it, or `add` to what is there).
   */
  logHabit(input: { habit: string; space?: string; day?: string; done?: boolean; amount?: number; add?: number }) {
    const space = this.space(input.space, true)
    const day = input.day ?? this.captures.today()
    if (!isValidDay(day)) throw new AgentError('day must be YYYY-MM-DD')
    const habit = this.habit(input.habit, space.id)
    if (habitFoodRule(habit)) throw new AgentError(`"${habit.title}" is done from what is logged in Food; log food instead (log_food)`)
    const target = habitTarget(habit)
    let amount: number
    if (input.add !== undefined) amount = habitValue(habit, day) + input.add
    else if (input.amount !== undefined) amount = input.amount
    else amount = input.done === false ? 0 : (target ?? 1)
    if (!Number.isFinite(amount) || amount < 0) throw new AgentError('the amount must be 0 or more')
    if (!target) amount = amount > 0 ? 1 : 0
    const object: ObjectRecord = { ...habit, props: { ...habit.props }, updatedAt: this.options.now() }
    const value = habitDayValue(habit, amount)
    if (value) object.props[habitDoneKey(day)] = value
    else delete object.props[habitDoneKey(day)]
    const stored = this.store.putObject(object)
    this.changed(stored)
    return this.habitInfo(stored, day, 7)
  }

  // Nutrition -------------------------------------------------------------------

  /** A food's nutrients per 100 g and portions, or a recipe's ingredients and what it comes to, for get_object. */
  private foodFacts(object: ObjectRecord): Record<string, unknown> {
    if (isFood(object)) {
      const per100 = foodNutrients(object)
      return { nutrition: { per100g: per100 ?? 'no data yet', portions: foodPortions(object), ...(foodBrand(object) ? { brand: foodBrand(object) } : {}) } }
    }
    if (!isRecipe(object)) return {}
    const lookup = (id: Id) => this.store.getObjectSummaries([id])[0]
    const facts = recipeFacts(object, lookup)
    return {
      nutrition: {
        ingredients: recipeIngredients(object).map((i) => ({ id: i.id, title: this.labelOf(i.id), grams: i.grams })),
        grams: facts.grams,
        ...(facts.per100 ? { per100g: facts.per100 } : {}),
        ...(facts.servingGrams ? { servingGrams: facts.servingGrams } : {}),
        ...(facts.missing.length ? { missingData: facts.missing.map((id) => this.labelOf(id)) } : {}),
      },
    }
  }

  private nutritionSpace(query?: string, write = false) {
    const space = this.space(query, write)
    if (!isNutritionOn(space)) throw new AgentError(`${space.name} does not track food (Settings › Food tracking in the app turns it on)`)
    return space
  }

  /** A food or recipe by id or title (accents, case and plurals ignored). */
  private foodSource(query: string, spaceId: Id): ObjectSummary {
    const sources = [...this.store.listObjects(builtinTypeId(spaceId, 'food')), ...this.store.listObjects(builtinTypeId(spaceId, 'recipe'))].filter((s) => !s.deletedAt)
    const found = sources.find((s) => s.id === query) ?? sources.find((s) => fold(s.title) === fold(query))
    if (!found) throw new AgentError(`no food or recipe "${query}" (search for it, or save_food makes one)`)
    return found
  }

  /**
   * Log what was eaten: a line as after /food ("2 slices of bread, coffee 200 ml at breakfast"),
   * or one food or recipe with an amount. Today by default.
   */
  logFood(input: { text?: string; food?: string; amount?: string; meal?: string; day?: string; space?: string }) {
    const space = this.nutritionSpace(input.space, true)
    const today = this.captures.today()
    const day = input.day ?? today
    if (!isValidDay(day)) throw new AgentError('day must be YYYY-MM-DD')
    const now = this.options.now()
    try {
      if (input.food) {
        const meals = space.nutrition?.meals ?? DEFAULT_MEALS
        const meal = input.meal ? meals.find((m) => m.id === input.meal || fold(m.name) === fold(input.meal!)) : undefined
        if (input.meal && !meal) throw new AgentError(`no meal "${input.meal}" (${meals.map((m) => m.name).join(', ')})`)
        const source = this.foodSource(input.food, space.id)
        const result = logFood(this.store, space.id, { sourceId: source.id, amount: input.amount ?? '', day, ...(meal ? { meal: meal.id } : {}), timeZone: this.captures.timeZone }, now)
        this.changed(result.note)
        return { logged: [{ id: result.entryId, ...result.entry }], ...this.nutritionDay({ space: space.id, day }) }
      }
      if (!input.text?.trim()) throw new AgentError('give text (as after /food) or a food and an amount')
      const result = logFoodLine(this.store, space.id, input.text, { today: day, timeZone: this.captures.timeZone }, now)
      for (const food of result.created) this.changed(food)
      if (result.note) this.changed(result.note)
      const answer = foodLineAnswer(result, today)
      return { day: result.day, logged: answer.entries, created: answer.created, problems: answer.problems, summary: answer.summary }
    } catch (error) {
      if (error instanceof NutritionError || error instanceof AmountError) throw new AgentError(error.message)
      throw error
    }
  }

  /** A day of food: its meals with their entries, totals, the goal and the week's budget. Today by default. */
  nutritionDay(input: { day?: string; space?: string } = {}) {
    const space = this.nutritionSpace(input.space)
    const day = input.day ?? this.captures.today()
    if (!isValidDay(day)) throw new AgentError('day must be YYYY-MM-DD')
    const dailyType = builtinTypeId(space.id, 'daily-note')
    const noteOn = (d: string) => this.store.findObjectOnDay(dailyType, d)
    const note = noteOn(day)
    const entries = note ? dayEntries(note) : []
    const goals = readGoals(this.store.listObjects(builtinTypeId(space.id, 'nutrition-goal')))
    const goal = goalForDay(goals, day)
    const week = weekBudget(goals, day, (d) => {
      const n = noteOn(d)
      return n ? dayTotals(dayEntries(n)).kcal : 0
    })
    const entry = (id: Id, e: FoodEntry) => ({ id, name: entryLabel(e), amount: e.amount, grams: e.grams, ...(e.nutrients ? { nutrients: e.nutrients } : { needsData: true }), ...(e.sourceId ? { foodId: e.sourceId } : {}), ...(e.quick ? { quick: true } : {}) })
    return {
      day,
      ...(note ? { dailyNoteId: note.id, url: this.url(note.id) } : {}),
      counted: isDayCounted(note),
      totals: dayTotals(entries),
      ...(goal ? { goal } : {}),
      ...(week ? { week } : {}),
      meals: groupByMeal(entries, space.nutrition?.meals ?? DEFAULT_MEALS, this.captures.timeZone).map((g) => ({
        meal: g.meal.name,
        totals: g.totals,
        entries: g.entries.map((e) => entry(e.id, e.entry)),
      })),
    }
  }

  /** Take an entry off a day (its id from nutrition_day). */
  deleteFoodEntry(input: { day?: string; entry: string; space?: string }) {
    const space = this.nutritionSpace(input.space, true)
    const day = input.day ?? this.captures.today()
    const note = this.store.findObjectOnDay(builtinTypeId(space.id, 'daily-note'), day)
    const stored = note ? deleteFoodEntry(this.store, note.id, input.entry, this.options.now()) : undefined
    if (!stored) throw new AgentError(`no entry ${input.entry} on ${day} (nutrition_day lists them)`)
    this.changed(stored)
    return this.nutritionDay({ space: space.id, day })
  }

  /**
   * Make a food or change one (by id or title): nutrients as on a label, per `per` grams (100 by
   * default; kept per 100 g), its brand and portions. Portions given replace the ones it had.
   */
  saveFood(input: { food: string; space?: string; per?: number; nutrients?: Partial<Nutrients>; brand?: string; portions?: FoodPortion[] }) {
    const space = this.nutritionSpace(input.space, true)
    const type = this.store.getType(builtinTypeId(space.id, 'food'))!
    let existing: ObjectSummary | undefined
    try {
      existing = this.foodSource(input.food, space.id)
    } catch {}
    if (existing && !isFood(existing)) throw new AgentError(`"${existing.title}" is a recipe; edit its ingredients in the app`)
    const now = this.options.now()
    const object: ObjectRecord = existing ? { ...this.object(existing.id), updatedAt: now } : newObject(type, { title: input.food.trim() }, randomUUID(), now)
    object.props = { ...object.props }
    const per = input.per && input.per > 0 ? input.per : 100
    for (const [key, value] of Object.entries(input.nutrients ?? {})) {
      if (!['kcal', 'protein', 'carbs', 'fat', 'fiber'].includes(key) || typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
      object.props[key] = { kind: 'number', value: Math.round(((value * 100) / per) * 100) / 100 }
    }
    if (input.brand !== undefined) {
      if (input.brand.trim()) object.props.brand = { kind: 'text', value: input.brand.trim() }
      else delete object.props.brand
    }
    if (input.portions) {
      const portions = input.portions.filter((p) => p.name?.trim() && p.grams > 0).map((p) => ({ name: p.name.trim(), grams: p.grams }))
      if (portions.length) object.props.portions = portionsValue(portions)
      else delete object.props.portions
    }
    const stored = this.store.putObject(object)
    this.changed(stored)
    const usage = sourceUsage(this.store.listObjects(builtinTypeId(space.id, 'daily-note')), stored.id)
    return { ...this.getObject(stored.id), timesEaten: usage.count }
  }

  /** A note into today's daily note, like the quick capture (links in it are saved as weblinks). */
  async capture(input: { text: string; space?: string }) {
    const space = this.space(input.space, true)
    // Checked now and again in the write's transaction, on the same day (as suggestInstructions does).
    const day = this.captures.today()
    this.assertDailyNoteVisible(space.id, day)
    const before = () => {
      this.hiddenTagCache.delete(space.id)
      this.assertDailyNoteVisible(space.id, day)
    }
    const result = await this.captures.note({ text: input.text, spaceId: space.id, channel: 'agent', day, before })
    return { dailyNoteId: result.dailyNote!.id, url: this.url(result.dailyNote!.id), objects: result.objects.map((o) => ({ id: o.id, title: o.title })) }
  }

  // Agent context, recall and the trash ---------------------------------------------------------

  /** Mark an object as agent context (what recall returns first), or unmark it. */
  setAgentContext(id: Id, on: boolean) {
    const object = this.object(id, true)
    const space = this.store.getSpace(object.spaceId)!
    const context = space.agents?.context ?? []
    if (on !== context.includes(id)) {
      const next = on ? [...context, id] : context.filter((item) => item !== id)
      const { context: _old, ...rest } = space.agents ?? {}
      const agents = { ...rest, ...(next.length ? { context: next } : {}) }
      const { agents: _agents, ...base } = space
      this.store.putSpace(Object.keys(agents).length ? { ...base, agents } : base)
      this.options.feed.emit({ kind: 'space', id: space.id, spaceId: space.id })
    }
    return this.getObject(id)
  }

  /**
   * What an agent needs to get its bearings in a space, in one call: the user's instructions for
   * agents, the objects marked as agent context (with their text), and with a topic, the objects
   * that match it.
   */
  recall(input: { topic?: string; space?: string; limit?: number } = {}) {
    const space = this.space(input.space)
    const settings = this.store.getSpace(space.id)?.agents
    const context = (settings?.context ?? [])
      .map((id) => this.store.getObject(id))
      .filter((o): o is ObjectRecord => !!o && !o.deletedAt && o.spaceId === space.id && this.visible(o))
      .map((o) => {
        const full = this.getObject(o.id)
        const text = Object.entries(full.text).map(([name, markdown]) => (Object.keys(full.text).length > 1 ? `### ${name}\n${markdown}` : markdown)).join('\n\n')
        return {
          id: full.id,
          title: full.title,
          type: full.type,
          url: full.url,
          ...(full.properties ? { properties: full.properties } : {}),
          ...(full.tags ? { tags: full.tags } : {}),
          ...(text ? { text: text.length > RECALL_TEXT ? `${text.slice(0, RECALL_TEXT)}… (get_object has the rest)` : text } : {}),
        }
      })
    const topic = input.topic?.trim()
    const related = topic ? this.search(topic, { space: space.id, limit: input.limit ?? 10 }).filter((o) => !context.some((c) => c.id === o.id)) : undefined
    return {
      space: space.name,
      ...(settings?.readOnly ? { readOnly: true } : {}),
      ...(settings?.instructions ? { instructions: settings.instructions } : {}),
      context,
      ...(related ? { related } : {}),
    }
  }

  /**
   * A space's settings for agents (Settings › Agents) as far as agents may know them: the user's
   * instructions, whether the space is read-only for agents, and the agent context. Which tags hide
   * objects is left out, like the tags themselves. Only owners change these, in the app.
   */
  agentSettings(spaceQuery?: string) {
    const space = this.space(spaceQuery)
    const settings = this.store.getSpace(space.id)?.agents
    const context = (settings?.context ?? []).flatMap((id) => {
      const object = this.store.getObject(id)
      return object && object.spaceId === space.id && this.reachable(object) ? [{ id, title: object.title }] : []
    })
    return {
      space: space.name,
      instructions: settings?.instructions ?? '',
      readOnly: !!settings?.readOnly,
      context,
      owner: this.options.accounts.isOwner(this.options.user.id, space.id),
      changedIn: "Settings › Agents, by the space's owners; suggest_agent_instructions proposes instructions to them",
    }
  }

  /**
   * Propose instructions for agents in a space. They are not applied: they go to the inbox as a
   * captured item for the user to copy into Settings › Agents, since instructions are what every
   * later agent is told to follow, and only the space's owners set them.
   */
  async suggestInstructions(input: { instructions: string; reason?: string; space?: string }) {
    const space = this.space(input.space, true)
    const text = input.instructions?.trim()
    if (!text) throw new AgentError('instructions are required')
    if (text.length > MAX_AGENT_INSTRUCTIONS) throw new AgentError(`instructions are at most ${MAX_AGENT_INSTRUCTIONS} characters`)
    const reason = input.reason?.trim()
    // The day is picked once: checked here, and again as the note is written, in the same
    // transaction (the settings may have changed meanwhile), so a call at midnight cannot land in
    // the next day's note unchecked.
    const day = this.captures.today()
    this.assertDailyNoteVisible(space.id, day)
    const note = [`Suggested instructions for agents in ${space.name}, to copy into Settings › Agents if you agree (nothing was changed):`, ...(reason ? [`Why: ${reason}`] : []), text].join('\n\n')
    const before = () => {
      this.hiddenTagCache.delete(space.id)
      this.assertDailyNoteVisible(space.id, day)
    }
    const result = await this.captures.note({ text: note, spaceId: space.id, channel: 'agent', saveLinks: false, day, before })
    return { applied: false, dailyNoteId: result.dailyNote!.id, url: this.url(result.dailyNote!.id) }
  }

  /** Move an object to the trash, where the user can restore it for TRASH_DAYS; never a deletion for good. */
  trash(id: Id) {
    const object = this.object(id, true)
    const at = this.options.now()
    this.store.deleteObject(object.id, at)
    const trashed = this.store.getObject(object.id)
    if (trashed) this.changed(trashed)
    // A quote's source lost its highlight.
    const source = trashed?.props[SOURCE_PROPERTY_ID]
    if (source?.kind === 'relation') for (const sourceId of source.value) {
      const record = this.store.getObject(sourceId)
      if (record) this.changed(record)
    }
    return { id: object.id, title: object.title, trashed: true, note: 'In the trash: the user can restore it there for 30 days (or restore_object can).' }
  }

  /** Take an object out of the trash. */
  restore(id: Id) {
    const object = this.store.getObject(id)
    if (!object || !object.deletedAt || !this.options.accounts.canUse(this.options.user.id, object.spaceId) || !this.visible(object)) throw new AgentError(`no object ${id} in the trash`)
    this.writable(object.spaceId)
    const result = this.store.restoreObject(id, this.options.now())
    if (!result) throw new AgentError(`no object ${id} in the trash`)
    if (result.type) this.options.feed.emit({ kind: 'type', id: result.type.id, spaceId: result.type.spaceId })
    this.changed(result.object)
    return this.getObject(id)
  }

  // Reminders (docs/reminders.md) ------------------------------------------

  /** Whether the server sends reminders (the MCP offers the reminder tools only then). */
  get remindersOn() {
    return !!this.options.insistent
  }

  private get insistent(): InsistentReminders {
    if (!this.options.insistent) throw new AgentError('reminders are off on this server')
    return this.options.insistent
  }

  /** A rule agents may see: in a space they see, about an object they see, showing a tag or query they see. */
  private reminderVisible(rule: InsistentRule) {
    if (!this.visibleSpaces().some((s) => s.id === rule.spaceId)) return false
    // A reminder about an object in the trash still shows (the user may restore the object).
    const seen = (id: Id) => {
      const summary = this.store.getObjectSummaries([id])[0]
      return !!summary && this.reachable({ ...summary, deletedAt: undefined })
    }
    if (rule.objectId && !seen(rule.objectId)) return false
    if (rule.content.kind === 'tag' && this.hiddenTags(rule.spaceId).has(rule.content.tagId)) return false
    if (rule.content.kind === 'query' && !seen(rule.content.queryId)) return false
    return true
  }

  private reminderRule(id: string, write = false): InsistentRule {
    const rule = this.insistent.rule(this.options.user.id, id)
    if (!rule || !this.reminderVisible(rule)) throw new AgentError(`no reminder ${id} (list_reminders shows them)`)
    if (write) this.writable(rule.spaceId)
    return rule
  }

  private reminderView(rule: InsistentRule) {
    const { content } = rule
    const styles = Object.keys(REMINDER_STYLES) as (keyof typeof REMINDER_STYLES)[]
    const style = styles.find((p) => REMINDER_STYLES[p].repeat === rule.repeat && JSON.stringify(REMINDER_STYLES[p].steps) === JSON.stringify(rule.steps)) ?? 'custom'
    return {
      id: rule.id,
      name: this.insistent.titleOf(rule),
      ...(rule.objectId ? { about: { id: rule.objectId, title: this.titleOf(rule.objectId) ?? '', url: this.url(rule.objectId) } } : {}),
      space: this.store.getSpace(rule.spaceId)?.name ?? rule.spaceId,
      when: rule.when,
      content:
        content.kind === 'tag'
          ? { kind: 'tag', tag: this.titleOf(content.tagId) ?? content.tagId, count: content.count ?? 1 }
          : content.kind === 'query'
            ? { kind: 'query', query: this.titleOf(content.queryId) ?? content.queryId, count: content.count ?? 1 }
            : content,
      ack: rule.ack,
      style,
      repeat: rule.repeat,
      steps: rule.steps,
      snooze: rule.snooze,
      climbAfter: rule.climbAfter,
      escapeAfter: rule.escapeAfter,
      ...(rule.openAfter && this.visibleId(rule.openAfter) ? { openAfter: { id: rule.openAfter, title: this.titleOf(rule.openAfter) ?? '' } } : {}),
      ...(rule.skipIfEmpty !== undefined ? { skipIfEmpty: rule.skipIfEmpty } : {}),
      ...(rule.paused ? { paused: true } : {}),
      stats: this.insistent.stats(this.options.user, rule.id),
    }
  }

  private reminderContent(spaceId: Id, content: AgentReminderContent): RuleContent {
    const count = 'count' in content && content.count !== undefined ? { count: content.count } : {}
    switch (content.kind) {
      case 'target':
      case 'tasks':
        return { kind: content.kind }
      case 'tag': {
        const [tagId] = this.tagIds(spaceId, [content.tag])
        if (!tagId || this.hiddenTags(spaceId).has(tagId)) throw new AgentError(`no tag "${content.tag}" in this space`)
        return { kind: 'tag', tagId, ...count }
      }
      case 'query': {
        const queries = this.store.listObjects(builtinTypeId(spaceId, 'query')).filter((o) => !o.deletedAt && this.visible(o))
        const query = queries.find((o) => o.id === content.query) ?? queries.find((o) => fold(o.title) === fold(content.query))
        if (!query) throw new AgentError(`no saved query "${content.query}" in this space`)
        return { kind: 'query', queryId: query.id, ...count }
      }
      default:
        throw new AgentError('content is "target", "tasks", "tag" or "query"')
    }
  }

  /** The user's insistent reminders (about one object, with `object`), and the ones asking right now. */
  listReminders(input: { object?: Id } = {}) {
    const user = this.options.user
    const rules = (input.object ? this.insistent.rulesFor(user.id, this.object(input.object).id) : this.insistent.rules(user.id)).filter((r) => this.reminderVisible(r))
    const ids = new Set(rules.map((r) => r.id))
    const asking = this.insistent
      .openNags(user.id)
      .filter((n) => ids.has(n.ruleId))
      .map((n) => ({ id: n.id, reminder: n.ruleId, day: n.day, startedAt: new Date(n.startedAt).toISOString(), step: n.step, sent: n.sent, snoozes: n.snoozes }))
    return { reminders: rules.map((r) => this.reminderView(r)), ...(asking.length ? { askingNow: asking } : {}) }
  }

  /** Make a reminder (without `id`) or change one; what is not given keeps its value (or the default that fits the object). */
  setReminder(input: AgentReminderInput) {
    const user = this.options.user
    const current = input.id ? this.reminderRule(input.id, true) : undefined
    if (current && input.object && input.object !== current.objectId) throw new AgentError("a reminder's object cannot change: make a new reminder")
    const object = !current && input.object ? this.object(input.object, true) : undefined
    const spaceId = current?.spaceId ?? object?.spaceId ?? this.space(input.space, true).id
    const changes: RuleInput = {}
    if (input.title !== undefined) changes.title = input.title
    if (input.when) changes.when = input.when
    if (input.content) changes.content = this.reminderContent(spaceId, input.content)
    if (input.ack) changes.ack = input.ack
    if (input.style) {
      const style = REMINDER_STYLES[input.style]
      if (!style) throw new AgentError(`the styles are ${Object.keys(REMINDER_STYLES).join(', ')}`)
      changes.repeat = style.repeat
      changes.steps = style.steps
    }
    if (input.repeat !== undefined) changes.repeat = input.repeat
    if (input.steps) changes.steps = input.steps
    if (input.snooze !== undefined) changes.snooze = input.snooze
    if (input.climbAfter !== undefined) changes.climbAfter = input.climbAfter
    if (input.escapeAfter !== undefined) changes.escapeAfter = input.escapeAfter
    if (input.paused !== undefined) changes.paused = input.paused
    if (input.skipIfEmpty !== undefined) changes.skipIfEmpty = input.skipIfEmpty
    if (input.openAfter !== undefined) changes.openAfter = input.openAfter === null ? null : this.object(input.openAfter).id
    try {
      const rule = current ? this.insistent.update(user, current.id, changes) : this.insistent.create(user, { ...changes, spaceId, ...(object ? { objectId: object.id } : {}) })
      return this.reminderView(rule)
    } catch (error) {
      if (error instanceof InsistentError) throw new AgentError(error.message)
      throw error
    }
  }

  /** Remove a reminder, with its history. */
  removeReminder(id: string) {
    const rule = this.reminderRule(id, true)
    this.insistent.remove(this.options.user.id, rule.id)
    return { id: rule.id, name: this.insistent.titleOf(rule), removed: true }
  }

  /** Start a reminder now, to try it: its first step goes out at once, then it repeats and climbs until answered. */
  async startReminder(id: string) {
    const rule = this.reminderRule(id, true)
    try {
      const nag = await this.insistent.startNow(this.options.user, rule.id)
      return { started: true, nag, note: 'Its first step went out now. It repeats and climbs its ladder until it is answered, snoozed or skipped (pausing the reminder stops it).' }
    } catch (error) {
      if (error instanceof InsistentError) throw new AgentError(error.message)
      throw error
    }
  }
}

/** How much of each context object's text recall returns. */
const RECALL_TEXT = 4000

export interface AgentFilter {
  field: string
  operator: FilterOperator
  value?: string | number | boolean | string[]
}

/** Built-in fields query's `fields` returns, under get_object's names. */
const QUERY_VALUE_FIELDS = ['title', 'type', 'tags', 'date', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy', 'createdVia', 'updatedVia', 'coverUrl', 'icon', 'color', 'link']

/** A group of conditions (or of further groups) that must all hold, or any. */
export interface AgentFilterGroup {
  match?: 'all' | 'any'
  where: AgentWhere[]
}
export type AgentWhere = AgentFilter | AgentFilterGroup

/** What agents read in place of a filter value hidden from them (and send back to keep it). */
export const HIDDEN_VALUE = '(hidden)'
/** Saved conditions with values hidden from agents, while an update matches them to what was sent. */
type KeptConditions = { filter: Filter; shape: string[]; chain: string; used: boolean; placed?: Filter }[]
const KEEP_GROUPS = `this view's filter has conditions on something hidden from agents ("${HIDDEN_VALUE}" in list_views): keep each in the group it is in, at that group's place, and keep the all/any of that group and of the groups around it. Nothing was saved`

/** Each condition of a filter, with where it sits: the place and all/any of every group around it. */
function groupChains(group: FilterGroup, each: (item: Filter, chain: string) => void, chain: string = group.operator) {
  group.items.forEach((item, i) => (item.kind === 'group' ? groupChains(item, each, `${chain}/${i}:${item.operator}`) : each(item, chain)))
}

/** The layouts the app's view menus offer (`embed` is only what Capacities imports bring). */
export const AGENT_VIEW_LAYOUTS = ['list', 'grid', 'wall', 'gallery', 'table', 'kanban'] as const

export interface AgentColumnInput {
  field: string
  width?: number
  hidden?: boolean
  wrap?: boolean
}

export interface AgentCardInput {
  /** Fields on the cards, in order (properties by name, "tags"); null: automatic. */
  fields?: string[] | null
  cover?: boolean
  fit?: boolean
  preview?: boolean
  labels?: boolean
  size?: string
}

/** A view's settings as agents give them (create_view, update_view): what is left out stays. */
export interface AgentViewInput {
  layout?: string
  /** The filter's conditions (`[]` clears it), and whether all or any must hold. */
  where?: AgentWhere[]
  match?: 'all' | 'any'
  /** One rule (`[]` clears it; "manual" is a board's own order). */
  sort?: { field: string; direction?: 'asc' | 'desc' }[]
  groupBy?: string | null
  columns?: AgentColumnInput[] | null
  wrap?: boolean
  cards?: AgentCardInput | null
  swimlanes?: string | null
  openIn?: string | null
}

/** A grouped query lists at most this many groups, and this many objects in all. */
const MAX_GROUPS = 100
const MAX_GROUPED = 500

/** Property kinds a view sorts and groups by, as its menus offer. */
const SORT_KINDS: PropertyDef['kind'][] = ['date', 'number', 'text', 'select', 'formula']
const GROUP_KINDS: PropertyDef['kind'][] = ['select', 'relation', 'person', 'date']
/** Built-in fields a table shows as columns. */
const TABLE_FIELDS = ['title', 'tags', 'type', 'collections', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy', 'createdVia', 'updatedVia', 'date']
const CARD_KEYS: (keyof CardSettings)[] = ['cardFields', 'cardCover', 'cardFit', 'cardPreview', 'cardLabels', 'cardSize']
const isCardLayout = (layout: ViewLayout): layout is CardLayout | 'kanban' => layout === 'kanban' || layout === 'grid' || layout === 'wall' || layout === 'gallery'

/** A field path by name: a property's, "Relation.Field" through a relation, a built-in field as it is. */
function fieldName(path: string, all: ObjectType[]): string {
  const props = all.flatMap((t) => t.properties)
  const named = (id: string) => (id === RANK_PROPERTY_ID ? 'manual' : (props.find((p) => p.id === id)?.name ?? id))
  const split = splitPath(path)
  return split ? `${named(split.relation)}.${named(split.field)}` : named(path)
}

/** A filter variable as agents write it: "me", "today", "today-7", "parent"… */
function variableName(value: Extract<FilterValue, { kind: 'variable' }>, all: ObjectType[]): string {
  if (value.name === 'today') return value.offsetDays ? `today${value.offsetDays > 0 ? '+' : ''}${value.offsetDays}` : 'today'
  return value.field ? `${value.name}.${fieldName(value.field, all)}` : value.name
}

/** Dates of the page a view is embedded in that a "parent.…" filter value reads. */
const PARENT_DATE_FIELDS = ['createdAt', 'updatedAt', 'date']

const BUILT_IN_FIELDS = ['title', 'tags', 'collections', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy', 'createdVia', 'updatedVia', 'date', 'type', 'host']

/**
 * A query field path from names: a property of `types`, or "Relation.Field" through a relation.
 * `strict` (saved views): only what the app's filter menu offers, where a relation to any type
 * reaches the built-in fields alone (the query tool reaches every type's properties through it).
 */
function resolveField(name: string, types: ObjectType[], all: ObjectType[], strict = false): { path: string; def?: PropertyDef } {
  const find = (among: ObjectType[], wanted: string) =>
    among.flatMap((t) => t.properties).find((p) => p.id === wanted) ?? among.flatMap((t) => t.properties).find((p) => fold(p.name) === fold(wanted))
  // Only weblinks have a website: the filter menu offers "host" for them alone.
  const offered = (field: string | undefined, among: ObjectType[]) => !!field && (field !== 'host' || !strict || among.some((t) => t.system === 'weblink'))
  const builtIn = BUILT_IN_FIELDS.find((f) => fold(f) === fold(name))
  if (offered(builtIn, types)) return { path: builtIn! }
  const direct = find(types, name)
  if (direct) return { path: direct.id, def: direct }
  const dot = name.indexOf('.')
  if (dot > 0) {
    const relation = find(types, name.slice(0, dot))
    if (relation?.kind === 'relation') {
      const named = all.filter((t) => relation.targetTypeIds.includes(t.id))
      const targets = strict ? named : relation.targetTypeIds.length ? named : all
      const rest = name.slice(dot + 1)
      const inner = BUILT_IN_FIELDS.find((f) => fold(f) === fold(rest))
      if (offered(inner, targets)) return { path: `${relation.id}.${inner}` }
      const def = find(targets, rest)
      if (def) return { path: `${relation.id}.${def.id}`, def }
    }
  }
  throw new AgentError(`unknown field "${name}"`)
}

/** Option labels as the option ids a select filter compares. */
function selectValue(def: PropertyDef, value: AgentFilter['value']) {
  if (def.kind !== 'select' || value === undefined) return value
  const id = (label: string) => def.options.find((o) => o.id === label || fold(o.label) === fold(label))?.id ?? label
  return Array.isArray(value) ? value.map(id) : [id(String(value))]
}

function describeProperty(def: PropertyDef, typeNames: Map<Id, string>, type: ObjectType, types: ObjectType[]) {
  const base = { id: def.id, name: def.name, kind: def.kind, ...(def.required && def.kind !== 'formula' ? { required: true } : {}) }
  if (def.kind === 'formula') return { ...base, formula: formulaToNames(def.expression, type, types) }
  if (def.kind === 'select') return { ...base, multiple: def.multiple, options: def.options.map((o) => o.label) }
  if (def.kind === 'relation') return { ...base, multiple: def.multiple, ...(def.targetTypeIds.length ? { targets: def.targetTypeIds.map((id) => typeNames.get(id) ?? id) } : {}), ...(def.reverseName?.trim() ? { reverseName: def.reverseName.trim() } : {}) }
  if (def.kind === 'person') return { ...base, multiple: def.multiple }
  if (def.kind === 'date') return { ...base, ...(def.withTime ? { withTime: true } : {}) }
  return base
}

export function dateText(date: DateValue): string {
  const one = (iso: string) => (date.resolution === 'day' ? iso.slice(0, 10) : iso)
  return [one(date.start), date.end ? ` – ${one(date.end)}` : '', date.rrule ? ` (repeats: ${date.rrule})` : ''].join('')
}

/** A formula's value for agents: numbers, booleans and lists as JSON, dates as text, errors said. */
function formulaOutput(value: FormulaValue, timeZone: string): unknown {
  switch (value.kind) {
    case 'number':
    case 'checkbox':
      return value.value
    case 'date':
      return dateText(value.value)
    case 'list':
      return value.value.map((item) => formulaOutput(item, timeZone))
    case 'error':
      return { error: value.message }
    default:
      return formulaText(value, timeZone)
  }
}

export function valueOf(def: PropertyDef, value: PropertyValue, titles: (ids: Id[]) => { id: Id; title: string }[], personName: (id: Id) => string): unknown {
  switch (value.kind) {
    case 'date':
      return dateText(value.value)
    case 'select': {
      const labels = value.value.map((id) => (def.kind === 'select' ? def.options.find((o) => o.id === id)?.label : undefined) ?? id)
      return def.kind === 'select' && def.multiple ? labels : labels[0]
    }
    case 'relation':
      return titles(value.value)
    case 'person': {
      const names = value.value.map(personName)
      return def.kind === 'person' && def.multiple ? names : names[0]
    }
    default:
      return value.value
  }
}
