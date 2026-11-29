/** AI 연결의 도구들. 이름과 인자 모양은 tools.json 이 정본이다 — 동작을 바꾸면 그쪽 설명도 함께 고친다.
 *  AI 가 읽고 고쳐 부를 수 있도록, 틀린 것은 무엇이 틀렸고 어떻게 고치면 되는지까지 말해 준다. */
import {
  ACCENTS,
  CANVAS_EXT,
  CANVAS_VERSION,
  newId,
  type ImageNote,
  type LinkItem,
  type Note,
  type TodoItem,
} from '../types'
import { DEFAULT_ACCENT, fitImage, useBoard } from '../store/boardStore'
import { useCanvases } from '../store/canvasStore'
import { searchIn } from '../actions/search'
import { focusNote } from '../actions/layout'
import {
  canvasKey,
  copyCanvasImage,
  emptyCanvas,
  readCanvas,
  readCanvasImage,
  readCanvasNow,
  saveCanvasImage,
  withCanvasLock,
  writeCanvas,
  writeCanvasNow,
} from '../platform/canvasFile'
import { files, isAbsolutePath, joinPath } from '../platform/files'
import { isTauri } from '../platform/env'
import { summonWindow } from '../platform/mcp'
import { base64ToBlob, bytesToBase64 } from '../utils/bytes'
import { normalizeUrl } from '../utils/url'
import { t } from '../i18n'
import { describe, describeItem, localIso, summarize } from './format'
import {
  KIND_TITLE,
  MEMO_VIEWS,
  clampSize,
  convertNote,
  dueFrom,
  fitSize,
  freeSpot,
  pickView,
  topZ,
  withDue,
  withoutNotes,
  type ConvertibleKind,
} from './edit'
import {
  canvasInfo,
  eachDraft,
  isShown,
  locate,
  mutate,
  readDraft,
  replaceNote,
  resolveCanvas,
  viewCenter,
  whenReady,
  type Skipped,
  type Target,
} from './target'
import { announce } from './announce'

export type Args = Record<string, unknown>
export type ToolHandler = (args: Args) => Promise<unknown>

/* ── 인자 읽기 ─────────────────────────────────────────────────────── */

const bad = (where: string, what: string) => new Error(`\`${where}\` must be ${what}.`)
const given = (value: unknown) => value !== undefined && value !== null && value !== ''

function optString(args: Args, key: string, where = key): string | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw bad(where, 'a string')
  return v
}

function reqString(args: Args, key: string, where = key): string {
  const v = optString(args, key, where)
  if (v === undefined || !v.trim()) throw new Error(`\`${where}\` is required.`)
  return v
}

function optBool(args: Args, key: string, where = key): boolean | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'boolean') throw bad(where, 'true or false')
  return v
}

function optNumber(args: Args, key: string, where = key): number | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(where, 'a number')
  return v
}

function optEnum<T extends string>(args: Args, key: string, values: readonly T[], where = key): T | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || !values.includes(v as T)) throw bad(where, `one of ${values.join(', ')}`)
  return v as T
}

function stringList(args: Args, key: string, required: boolean, where = key): string[] {
  const v = args[key]
  if (v === undefined || v === null) {
    if (required) throw new Error(`\`${where}\` is required.`)
    return []
  }
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) throw bad(where, 'a list of strings')
  if (required && !v.length) throw new Error(`\`${where}\` must not be empty.`)
  return v as string[]
}

function objectList(args: Args, key: string, where = key): Args[] {
  const v = args[key]
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.some((o) => !o || typeof o !== 'object' || Array.isArray(o))) {
    throw bad(where, 'a list of objects')
  }
  return v as Args[]
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** 놓인 차례대로 — 위에서 아래, 같은 줄이면 왼쪽부터. 사람이 보드를 읽는 순서다. */
const byPlace = (a: Note, b: Note) => (Math.abs(a.y - b.y) > 48 ? a.y - b.y : a.x - b.x)

/** 열린 탭을 뒤지다 못 읽고 건너뛴 것이 있으면 결과에 붙인다. */
const unreadableOf = (skipped: Skipped[]) => (skipped.length ? { unreadable: skipped } : {})

/** 결과에 붙이는 짧은 캔버스 이름표 — 목록마다 경로까지 되풀이하면 길기만 하다. */
const tag = (target: Target) => ({ id: target.ref?.id ?? null, name: target.name })

/* ── 항목 만들기 ───────────────────────────────────────────────────── */

function todoItemFrom(entry: Args, where: string, now: number): TodoItem {
  const text = optString(entry, 'text', `${where}.text`)
  if (text === undefined) throw new Error(`\`${where}.text\` is required.`)
  const done = optBool(entry, 'done', `${where}.done`) ?? false
  const due = dueFrom(entry, now, where)
  return withDue({ id: newId(), text, done }, due === null ? undefined : due, now)
}

function webAddress(raw: string, where: string): string {
  const url = normalizeUrl(raw)
  try {
    const parsed = new URL(url)
    if (!parsed.hostname) throw new Error()
  } catch {
    throw new Error(`\`${where}\` is not a web address: ${raw}`)
  }
  return url
}

function linkFrom(entry: Args, where: string): LinkItem {
  const url = webAddress(reqString(entry, 'url', `${where}.url`), `${where}.url`)
  return { id: newId(), url, label: optString(entry, 'label', `${where}.label`)?.trim() ?? '' }
}

/** 적힌 id 를 앞으로, 나머지는 원래 차례대로 뒤에. 모르는 id 는 notFound 에 모은다. */
function reorder<T extends { id: string }>(items: T[], order: string[], notFound: string[]): T[] {
  const byId = new Map(items.map((it) => [it.id, it]))
  const first: T[] = []
  for (const id of order) {
    const it = byId.get(id)
    if (!it) notFound.push(id)
    else if (!first.includes(it)) first.push(it)
  }
  return [...first, ...items.filter((it) => !first.includes(it))]
}

/* ── 그림 ──────────────────────────────────────────────────────────── */

/** 모델에 보낼 때의 상한. 이보다 크면 받는 쪽이 어차피 줄이거나 거절한다. */
const MODEL_EDGE = 1568
const MODEL_BYTES = 3_500_000
const PICTURE_LIMIT = 30 * 1024 * 1024
const KEPT_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

async function shrinkForModel(base64: string, mime: string) {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(base64ToBlob(base64, mime))
  } catch {
    return { base64, mime, scaled: false as const }
  }
  const { width, height } = bitmap
  const long = Math.max(width, height)
  if (long <= MODEL_EDGE && base64.length * 0.75 <= MODEL_BYTES && KEPT_TYPES.includes(mime)) {
    bitmap.close()
    return { base64, mime, scaled: false as const }
  }
  const scale = Math.min(1, MODEL_EDGE / long)
  const w = Math.max(1, Math.round(width * scale))
  const h = Math.max(1, Math.round(height * scale))
  const canvas = new OffscreenCanvas(w, h)
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0, w, h)
  bitmap.close()
  // 화면을 찍은 그림이 많아 글자가 뭉개지지 않는 PNG 를 먼저 쓴다. 너무 크면 사진으로 보고 JPEG.
  let out = await canvas.convertToBlob({ type: 'image/png' })
  if (out.size > MODEL_BYTES) out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
  const bytes = new Uint8Array(await out.arrayBuffer())
  return { base64: bytesToBase64(bytes), mime: out.type, scaled: true as const, width: w, height: h }
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp)$/i

function mimeOfPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase()
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'gif' || ext === 'webp' || ext === 'bmp') return `image/${ext}`
  return 'image/png'
}

async function pictureFromFile(path: string): Promise<Blob> {
  if (!isAbsolutePath(path)) throw new Error('`path` must be an absolute path to the picture file.')
  if (!IMAGE_FILE.test(path)) throw new Error('`path` must be a png, jpeg, gif, webp or bmp file.')
  const base64 = await files.readBinary(path)
  if (!base64) throw new Error(`There is no file at ${path}.`)
  return base64ToBlob(base64, mimeOfPath(path))
}

async function pictureFromUrl(url: string): Promise<Blob> {
  if (!/^https?:\/\//i.test(url)) throw new Error('`url` must start with http:// or https://.')
  if (!isTauri()) throw new Error('Downloading pictures only works in the Memojjang app.')
  const { invoke } = await import('@tauri-apps/api/core')
  const result = await invoke<{ mime: string; base64: string }>('download_image', { url })
  return base64ToBlob(result.base64, result.mime)
}

/** 정말 그림인지 풀어 보고 확인한다. 확장자만 보고 받으면 아무 파일이나 캔버스 옆에 복사된다.
 *  BMP 처럼 웹뷰가 잘 다루지 않는 형식은 PNG 로 바꿔 담는다. */
async function asPicture(blob: Blob) {
  if (blob.size > PICTURE_LIMIT) throw new Error('The picture is larger than 30 MB.')
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(blob)
  } catch {
    throw new Error('That is not a picture Memojjang can read.')
  }
  const { width, height } = bitmap
  if (!width || !height) {
    bitmap.close()
    throw new Error('That is not a picture Memojjang can read.')
  }
  if (KEPT_TYPES.includes(blob.type)) {
    bitmap.close()
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type, width, height }
  }
  const canvas = new OffscreenCanvas(width, height)
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
  bitmap.close()
  const png = await canvas.convertToBlob({ type: 'image/png' })
  return { bytes: new Uint8Array(await png.arrayBuffer()), mime: 'image/png', width, height }
}

/* ── 읽기 ──────────────────────────────────────────────────────────── */

const listCanvases: ToolHandler = async () => {
  const { canvases, activeId, recent, unreadable } = useCanvases.getState()
  const open = await Promise.all(
    canvases.map(async (c) => {
      const shown = c.id === activeId
      // 화면에 떠 있어도 읽지 못해 빈 보드로 띄운 것이면 노트 0장이 아니라 "못 읽음" 이다.
      const broken = shown && unreadable !== null && canvasKey(unreadable) === canvasKey(c.path)
      let notes: number | null = null
      try {
        notes = broken
          ? null
          : shown
            ? useBoard.getState().noteIds.length
            : ((await readCanvas(c.path))?.notes.length ?? null)
      } catch {
        notes = null
      }
      return {
        id: c.id,
        name: c.name,
        path: c.path,
        shown,
        ...(notes === null ? { problem: 'The file is missing or unreadable.' } : { notes }),
      }
    }),
  )
  const openKeys = new Set(canvases.map((c) => canvasKey(c.path)))
  return {
    now: localIso(Date.now()),
    canvases: open,
    recentlyClosed: recent
      .filter((r) => !openKeys.has(canvasKey(r.path)))
      .map((r) => ({ name: r.name, path: r.path, lastOpened: localIso(r.at) })),
  }
}

const listNotes: ToolHandler = async (args) => {
  const kind = optEnum(args, 'kind', ['todo', 'memo', 'link', 'image'] as const)
  const target = await resolveCanvas(args.canvas)
  const { notes } = await readDraft(target)
  const now = Date.now()
  const list = notes
    .filter((n) => !kind || n.kind === kind)
    .sort(byPlace)
    .map((n) => summarize(n, now))
  return { canvas: canvasInfo(target), count: list.length, notes: list }
}

const readNotes: ToolHandler = async (args) => {
  const ids = stringList(args, 'ids', true)
  const now = Date.now()
  const found = new Map<string, unknown>()
  const skipped: Skipped[] = []
  for await (const { target, draft } of eachDraft(args.canvas, skipped)) {
    if (found.size === ids.length) break
    for (const note of draft.notes) {
      if (ids.includes(note.id) && !found.has(note.id)) {
        found.set(note.id, { canvas: tag(target), ...describe(note, now) })
      }
    }
  }
  const notFound = ids.filter((id) => !found.has(id))
  return {
    notes: ids.filter((id) => found.has(id)).map((id) => found.get(id)),
    ...(notFound.length ? { notFound } : {}),
    ...unreadableOf(skipped),
  }
}

const searchNotes: ToolHandler = async (args) => {
  const query = reqString(args, 'query')
  const limit = clamp(Math.round(optNumber(args, 'limit') ?? 50), 1, 200)
  const hits: unknown[] = []
  const skipped: Skipped[] = []
  for await (const { target, draft } of eachDraft(args.canvas, skipped)) {
    for (const hit of searchIn(draft.notes, query)) {
      if (hits.length >= limit) break
      hits.push({ canvas: tag(target), id: hit.id, kind: hit.kind, title: hit.title, snippet: hit.snippet })
    }
    if (hits.length >= limit) break
  }
  return {
    query,
    count: hits.length,
    hits,
    ...(hits.length >= limit ? { truncated: true } : {}),
    ...unreadableOf(skipped),
  }
}

const listTodos: ToolHandler = async (args) => {
  const includeDone = optBool(args, 'include_done') ?? false
  const onlyWithDue = optBool(args, 'only_with_due') ?? false
  const now = Date.now()
  const rows: { rank: number; due: number; row: unknown }[] = []
  const skipped: Skipped[] = []

  for await (const { target, draft } of eachDraft(args.canvas, skipped)) {
    for (const note of draft.notes) {
      if (note.kind !== 'todo') continue
      for (const item of note.items) {
        if (item.done && !includeDone) continue
        if (onlyWithDue && !item.due) continue
        if (!item.text.trim() && !item.due) continue
        const { id, ...rest } = describeItem(item, now)
        // 지난 것 → 마감 있는 것 → 마감 없는 것 → 끝낸 것.
        const rank = item.done ? 3 : !item.due ? 2 : item.due < now ? 0 : 1
        rows.push({
          rank,
          due: item.due ?? Infinity,
          row: { canvas: tag(target), noteId: note.id, noteTitle: note.title, itemId: id, ...rest },
        })
      }
    }
  }

  rows.sort((a, b) => a.rank - b.rank || a.due - b.due)
  return { now: localIso(now), count: rows.length, items: rows.map((r) => r.row), ...unreadableOf(skipped) }
}

const getImage: ToolHandler = async (args) => {
  const id = reqString(args, 'id')
  const { target, note } = await locate(id, args.canvas)
  if (note.kind !== 'image') throw new Error(`Note ${id} is a ${note.kind} note, not an image note.`)
  const image = await readCanvasImage(target.path, note.file)
  if (!image) throw new Error(`The picture file of note ${id} is missing.`)
  const sent = await shrinkForModel(image.base64, image.mime)
  const meta = {
    canvas: tag(target),
    id,
    title: note.title,
    width: note.naturalW,
    height: note.naturalH,
    penStrokes: note.strokes?.length ?? 0,
    ...(sent.scaled ? { sentAs: `${sent.width}x${sent.height}` } : {}),
  }
  return {
    content: [
      { type: 'text', text: JSON.stringify(meta) },
      { type: 'image', data: sent.base64, mimeType: sent.mime },
    ],
  }
}

const showInApp: ToolHandler = async (args) => {
  const noteId = optString(args, 'note_id')?.trim() || undefined
  const target = given(args.canvas)
    ? await resolveCanvas(args.canvas)
    : noteId
      ? (await locate(noteId)).target
      : await resolveCanvas(undefined)

  if (!isShown(target)) {
    // 사용자가 탭을 갈아 끼우는 중이면 switchTo 는 아무 말 없이 돌아선다. 끝나기를 기다렸다가 곧바로 부른다.
    await whenReady()
    if (target.ref) await useCanvases.getState().switchTo(target.ref.id)
    else await useCanvases.getState().attachCanvas(target.path, true)
    await whenReady()
    if (!isShown(target)) throw new Error(`Could not switch Memojjang to canvas "${target.name}".`)
  }

  if (noteId) {
    if (!useBoard.getState().notes[noteId]) {
      throw new Error(`No note with id ${noteId} on canvas "${target.name}".`)
    }
    focusNote(noteId)
  }
  await summonWindow()

  const active = useCanvases.getState().activeCanvas()
  const shown = active ? { ref: active, path: active.path, name: active.name } : target
  return { shown: canvasInfo(shown), ...(noteId ? { note: noteId } : {}) }
}

/* ── 만들기 ────────────────────────────────────────────────────────── */

type NoteFrame = Pick<Note, 'id' | 'x' | 'y' | 'w' | 'h' | 'z' | 'accent' | 'collapsed' | 'createdAt' | 'updatedAt'>

/** 크기는 x·y·w·h 를 준 만큼 따르고, 안 준 것은 내용과 빈자리를 보고 정한다. */
function settle(note: Note, draftNotes: Note[], center: { x: number; y: number }, args: Args): Note {
  const auto = note.kind === 'image' ? { w: note.w, h: note.h } : fitSize(note)
  const size = clampSize(optNumber(args, 'w') ?? auto.w, optNumber(args, 'h') ?? auto.h)
  const x = optNumber(args, 'x')
  const y = optNumber(args, 'y')
  const spot = x !== undefined && y !== undefined ? { x, y } : freeSpot(draftNotes, size.w, size.h, center)
  return { ...note, ...size, x: Math.round(x ?? spot.x), y: Math.round(y ?? spot.y) }
}

const createNote: ToolHandler = async (args) => {
  const kind = optEnum(args, 'kind', ['todo', 'memo', 'link'] as const)
  if (!kind) throw new Error('`kind` is required: todo, memo or link.')
  const now = Date.now()
  const title = optString(args, 'title')?.trim() || t(KIND_TITLE[kind])
  const accent = optEnum(args, 'accent', ACCENTS) ?? DEFAULT_ACCENT[kind]

  if (kind !== 'memo' && (given(args.body) || given(args.view))) {
    throw new Error('`body` and `view` only apply to memo notes.')
  }
  if (kind !== 'todo' && given(args.items)) throw new Error('`items` only applies to todo notes. Use `links` for link notes.')
  if (kind !== 'link' && given(args.links)) throw new Error('`links` only applies to link notes.')

  // 인자는 캔버스를 건드리기 전에 다 확인한다. 고치는 도중에 던지면 반쯤 만든 노트가 남을 수 있다.
  let make: (frame: NoteFrame) => Note
  if (kind === 'memo') {
    const body = optString(args, 'body') ?? ''
    const view = pickView(body, optEnum(args, 'view', ['auto', ...MEMO_VIEWS] as const))
    make = (frame) => ({ ...frame, kind: 'memo', title, body, view })
  } else if (kind === 'todo') {
    const items = objectList(args, 'items').map((e, i) => todoItemFrom(e, `items[${i}]`, now))
    // 빈 할 일 노트도 칸 하나는 있어야 바로 적을 수 있다. 사람이 만들 때와 같게.
    const list = items.length ? items : [{ id: newId(), text: '', done: false }]
    make = (frame) => ({ ...frame, kind: 'todo', title, items: list })
  } else {
    const links = objectList(args, 'links').map((e, i) => linkFrom(e, `links[${i}]`))
    make = (frame) => ({ ...frame, kind: 'link', title, items: links })
  }

  const target = await resolveCanvas(args.canvas)
  const created = await mutate(target, (draft) => {
    const frame: NoteFrame = {
      id: newId(),
      x: 0,
      y: 0,
      w: 0,
      h: 0,
      z: topZ(draft.notes) + 1,
      accent,
      collapsed: false,
      createdAt: now,
      updatedAt: now,
    }
    const note = settle(make(frame), draft.notes, viewCenter(draft.viewport), args)
    draft.notes.push(note)
    return note
  })
  announce(target, 'created', [created.title])
  return { canvas: canvasInfo(target), note: describe(created, now) }
}

const createImageNote: ToolHandler = async (args) => {
  const path = optString(args, 'path')?.trim()
  const url = optString(args, 'url')?.trim()
  if (Boolean(path) === Boolean(url)) throw new Error('Give exactly one of `path` or `url`.')
  const title = optString(args, 'title')?.trim() || t('note.image')

  const target = await resolveCanvas(args.canvas)
  const picture = await asPicture(path ? await pictureFromFile(path) : await pictureFromUrl(url as string))
  // 파일은 고치기 전에 써 둔다(target.ts 의 "edit 은 동기로"). 노트가 안 생기면 다음에 열 때 청소기가 치운다.
  const file = await saveCanvasImage(target.path, picture.bytes, picture.mime)

  const now = Date.now()
  const created = await mutate(target, (draft) => {
    const size = fitImage(picture.width, picture.height)
    const note: ImageNote = {
      id: newId(),
      kind: 'image',
      title,
      file,
      naturalW: picture.width,
      naturalH: picture.height,
      ...size,
      x: 0,
      y: 0,
      z: topZ(draft.notes) + 1,
      accent: DEFAULT_ACCENT.image,
      collapsed: false,
      createdAt: now,
      updatedAt: now,
    }
    // 그림 노트는 크기를 그림 비율로 정한다. w·h 는 받지 않는다.
    const placed = settle(note, draft.notes, viewCenter(draft.viewport), { x: args.x, y: args.y })
    draft.notes.push(placed)
    return placed
  })
  announce(target, 'created', [created.title])
  return { canvas: canvasInfo(target), note: describe(created, now) }
}

/* ── 고치기 ────────────────────────────────────────────────────────── */

interface Edit {
  find: string
  replace: string
  all: boolean
}

function applyEdits(text: string, edits: Edit[]): string {
  let out = text
  edits.forEach((e, i) => {
    const count = out.split(e.find).length - 1
    if (!count) throw new Error(`edits[${i}]: the text to find is not in the memo. Read it again with read_notes.`)
    if (count > 1 && !e.all) {
      throw new Error(`edits[${i}]: the text to find appears ${count} times. Include more of the surrounding text, or set all: true.`)
    }
    // 함수로 넘겨야 바꿀 글 속의 $& 같은 것이 특수 문자로 읽히지 않는다.
    out = e.all ? out.split(e.find).join(e.replace) : out.replace(e.find, () => e.replace)
  })
  return out
}

const updateNote: ToolHandler = async (args) => {
  const id = reqString(args, 'id')
  const title = optString(args, 'title')
  const accent = optEnum(args, 'accent', ACCENTS)
  const collapsed = optBool(args, 'collapsed')
  const x = optNumber(args, 'x')
  const y = optNumber(args, 'y')
  const w = optNumber(args, 'w')
  const h = optNumber(args, 'h')
  const view = optEnum(args, 'view', MEMO_VIEWS)
  const body = optString(args, 'body')
  const append = optString(args, 'append')
  const edits =
    args.edits === undefined || args.edits === null
      ? undefined
      : objectList(args, 'edits').map((e, i): Edit => {
          const find = optString(e, 'find', `edits[${i}].find`)
          const replace = optString(e, 'replace', `edits[${i}].replace`)
          if (!find) throw new Error(`\`edits[${i}].find\` is required.`)
          if (replace === undefined) throw new Error(`\`edits[${i}].replace\` is required (it may be empty).`)
          return { find, replace, all: optBool(e, 'all', `edits[${i}].all`) ?? false }
        })

  const textChanges = [body, append, edits].filter((v) => v !== undefined).length
  if (textChanges > 1) throw new Error('Give only one of `body`, `append` or `edits`.')
  const anything = textChanges || [title, accent, collapsed, x, y, w, h, view].some((v) => v !== undefined)
  if (!anything) throw new Error('Nothing to change. Pass at least one field to change.')

  const { target, note } = await locate(id, args.canvas)
  if (note.kind !== 'memo' && (textChanges || view)) {
    const hint =
      note.kind === 'todo'
        ? ' Use edit_todo_items for its items, or convert_note to make it a memo.'
        : note.kind === 'link'
          ? ' Use edit_links for its bookmarks, or convert_note to make it a memo.'
          : ''
    throw new Error(`Note ${id} is a ${note.kind} note; body, append, edits and view only apply to memos.${hint}`)
  }

  const now = Date.now()
  const updated = await mutate(target, (draft) =>
    replaceNote(draft, id, (current) => {
      const next = { ...current, updatedAt: now } as Note
      if (title !== undefined) next.title = title.trim() || t(KIND_TITLE[current.kind])
      if (accent) next.accent = accent
      if (collapsed !== undefined) next.collapsed = collapsed
      if (x !== undefined) next.x = Math.round(x)
      if (y !== undefined) next.y = Math.round(y)
      if (w !== undefined || h !== undefined) Object.assign(next, clampSize(w ?? current.w, h ?? current.h))
      if (next.kind === 'memo') {
        if (body !== undefined) next.body = body
        if (append !== undefined) {
          next.body = next.body ? `${next.body}${next.body.endsWith('\n') ? '' : '\n'}${append}` : append
        }
        if (edits) next.body = applyEdits(next.body, edits)
        if (view) next.view = view
      }
      return next
    }),
  )
  announce(target, 'updated', [updated.title])
  return { canvas: canvasInfo(target), note: describe(updated, now) }
}

const convert: ToolHandler = async (args) => {
  const id = reqString(args, 'id')
  const to = optEnum(args, 'to', ['todo', 'memo', 'link'] as const)
  if (!to) throw new Error('`to` is required: todo, memo or link.')
  const view = optEnum(args, 'view', MEMO_VIEWS)
  if (view && to !== 'memo') throw new Error('`view` only applies when converting to a memo.')

  const { target } = await locate(id, args.canvas)
  const now = Date.now()
  const outcome = await mutate(target, (draft) => {
    let dropped: string[] = []
    const note = replaceNote(draft, id, (current) => {
      const converted = convertNote(current, to as ConvertibleKind, view, now)
      dropped = converted.dropped
      return converted.note
    })
    return { note, dropped }
  })
  announce(target, 'updated', [outcome.note.title])
  return {
    canvas: canvasInfo(target),
    note: describe(outcome.note, now),
    ...(outcome.dropped.length ? { dropped: outcome.dropped } : {}),
  }
}

const editTodoItems: ToolHandler = async (args) => {
  const noteId = reqString(args, 'note_id')
  const now = Date.now()
  const updates = objectList(args, 'update').map((e, i) => ({
    id: reqString(e, 'id', `update[${i}].id`),
    text: optString(e, 'text', `update[${i}].text`),
    done: optBool(e, 'done', `update[${i}].done`),
    due: dueFrom(e, now, `update[${i}]`),
  }))
  const removes = stringList(args, 'remove', false)
  const adds = objectList(args, 'add').map((e, i) => ({
    item: todoItemFrom(e, `add[${i}]`, now),
    position: optNumber(e, 'position', `add[${i}].position`),
  }))
  const order = stringList(args, 'order', false)
  if (!updates.length && !removes.length && !adds.length && !order.length) {
    throw new Error('Nothing to change. Pass update, remove, add or order.')
  }

  const { target, note } = await locate(noteId, args.canvas)
  if (note.kind !== 'todo') throw new Error(`Note ${noteId} is a ${note.kind} note, not a todo note.`)

  const outcome = await mutate(target, (draft) => {
    const notFound: string[] = []
    const next = replaceNote(draft, noteId, (current) => {
      if (current.kind !== 'todo') throw new Error(`Note ${noteId} is no longer a todo note.`)
      let items = [...current.items]
      for (const u of updates) {
        const at = items.findIndex((it) => it.id === u.id)
        if (at < 0) throw new Error(`No item ${u.id} in "${current.title}". Read the note again with read_notes.`)
        let item: TodoItem = { ...items[at] }
        if (u.text !== undefined) item.text = u.text
        if (u.done !== undefined) item.done = u.done
        item = withDue(item, u.due, now)
        items[at] = item
      }
      if (removes.length) {
        for (const id of removes) if (!items.some((it) => it.id === id)) notFound.push(id)
        items = items.filter((it) => !removes.includes(it.id))
      }
      for (const a of adds) {
        const at = a.position === undefined ? items.length : clamp(Math.round(a.position), 0, items.length)
        items.splice(at, 0, a.item)
      }
      if (order.length) items = reorder(items, order, notFound)
      return { ...current, items, updatedAt: now }
    })
    return { next, notFound }
  })

  announce(target, 'updated', [outcome.next.title])
  return {
    canvas: canvasInfo(target),
    note: describe(outcome.next, now),
    ...(adds.length ? { added: adds.map((a) => a.item.id) } : {}),
    ...(outcome.notFound.length ? { notFound: outcome.notFound } : {}),
  }
}

const editLinks: ToolHandler = async (args) => {
  const noteId = reqString(args, 'note_id')
  const updates = objectList(args, 'update').map((e, i) => {
    const url = optString(e, 'url', `update[${i}].url`)
    return {
      id: reqString(e, 'id', `update[${i}].id`),
      url: url === undefined ? undefined : webAddress(url, `update[${i}].url`),
      label: optString(e, 'label', `update[${i}].label`),
    }
  })
  const removes = stringList(args, 'remove', false)
  const adds = objectList(args, 'add').map((e, i) => ({
    item: linkFrom(e, `add[${i}]`),
    position: optNumber(e, 'position', `add[${i}].position`),
  }))
  const order = stringList(args, 'order', false)
  if (!updates.length && !removes.length && !adds.length && !order.length) {
    throw new Error('Nothing to change. Pass update, remove, add or order.')
  }

  const { target, note } = await locate(noteId, args.canvas)
  if (note.kind !== 'link') throw new Error(`Note ${noteId} is a ${note.kind} note, not a link note.`)

  const outcome = await mutate(target, (draft) => {
    const notFound: string[] = []
    const next = replaceNote(draft, noteId, (current) => {
      if (current.kind !== 'link') throw new Error(`Note ${noteId} is no longer a link note.`)
      let items = [...current.items]
      for (const u of updates) {
        const at = items.findIndex((it) => it.id === u.id)
        if (at < 0) throw new Error(`No link ${u.id} in "${current.title}". Read the note again with read_notes.`)
        items[at] = {
          ...items[at],
          ...(u.url !== undefined ? { url: u.url } : {}),
          ...(u.label !== undefined ? { label: u.label.trim() } : {}),
        }
      }
      if (removes.length) {
        for (const id of removes) if (!items.some((it) => it.id === id)) notFound.push(id)
        items = items.filter((it) => !removes.includes(it.id))
      }
      for (const a of adds) {
        const at = a.position === undefined ? items.length : clamp(Math.round(a.position), 0, items.length)
        items.splice(at, 0, a.item)
      }
      if (order.length) items = reorder(items, order, notFound)
      return { ...current, items, updatedAt: Date.now() }
    })
    return { next, notFound }
  })

  announce(target, 'updated', [outcome.next.title])
  return {
    canvas: canvasInfo(target),
    note: describe(outcome.next, Date.now()),
    ...(adds.length ? { added: adds.map((a) => a.item.id) } : {}),
    ...(outcome.notFound.length ? { notFound: outcome.notFound } : {}),
  }
}

const deleteNotes: ToolHandler = async (args) => {
  const ids = stringList(args, 'ids', true)
  const left = new Set(ids)
  const deleted: unknown[] = []
  const skipped: Skipped[] = []

  for await (const { target, draft } of eachDraft(args.canvas, skipped)) {
    if (!left.size) break
    const here = draft.notes.filter((n) => left.has(n.id)).map((n) => n.id)
    if (!here.length) continue

    const gone = await mutate(target, (draft) => {
      const set = new Set(here)
      const removed = draft.notes.filter((n) => set.has(n.id))
      const out = withoutNotes(draft.notes, draft.stickers, set)
      draft.notes = out.notes
      draft.stickers = out.stickers
      return removed
    })
    if (!gone.length) continue

    // 화면에 올라온 캔버스만 되돌리기 기록이 있다. AI 가 사용자에게 바르게 말할 수 있게 알려 준다.
    const undoable = isShown(target)
    for (const n of gone) {
      left.delete(n.id)
      deleted.push({ canvas: tag(target), id: n.id, kind: n.kind, title: n.title, undoable })
    }
    announce(target, 'deleted', gone.map((n) => n.title))
  }

  return {
    deleted,
    note: 'Notes marked undoable can be restored by the user with Ctrl+Z in Memojjang.',
    ...(left.size ? { notFound: [...left] } : {}),
    ...unreadableOf(skipped),
  }
}

const transferNotes: ToolHandler = async (args) => {
  const ids = stringList(args, 'ids', true)
  const copy = optBool(args, 'copy') ?? false
  if (!given(args.to_canvas)) throw new Error('`to_canvas` is required.')
  const to = await resolveCanvas(args.to_canvas)
  const { target: from } = await locate(ids[0], args.canvas)
  if (canvasKey(from.path) === canvasKey(to.path)) throw new Error('Those notes are already on that canvas.')

  const pick = async (): Promise<Note[]> => {
    const fromNotes = (await readDraft(from)).notes
    const moving = ids.map((id) => fromNotes.find((n) => n.id === id))
    const missing = ids.filter((_, i) => !moving[i])
    if (missing.length) {
      throw new Error(`These notes are not on canvas "${from.name}": ${missing.join(', ')}. Move notes from one canvas per call.`)
    }
    return moving as Note[]
  }

  // 그림을 먼저 옮겨 담는다. 노트가 먼저 가면 받는 쪽에서 잠깐이나마 "그림을 찾을 수 없음" 이 보인다.
  const pictures = new Map<string, string>()
  const copyPictures = async (list: Note[]) => {
    for (const n of list) {
      if (n.kind === 'image' && !pictures.has(n.file)) pictures.set(n.file, await copyCanvasImage(from.path, to.path, n.file))
    }
  }
  await copyPictures(await pick())
  // 큰 그림을 옮기는 사이 사용자가 그 노트를 고쳤을 수 있다. 처음 읽은 것을 보내고 원본을 지우면
  // 그 사이 고친 내용이 사라지므로, 보내기 직전에 다시 읽는다.
  const notes = await pick()
  await copyPictures(notes)

  const now = Date.now()
  const arrivals = await mutate(to, (draft) => {
    // 무리째 옮긴다. 서로의 자리는 그대로 두고, 무리 전체가 들어갈 빈자리를 찾는다.
    const left = Math.min(...notes.map((n) => n.x))
    const top = Math.min(...notes.map((n) => n.y))
    const right = Math.max(...notes.map((n) => n.x + n.w))
    const bottom = Math.max(...notes.map((n) => n.y + n.h))
    const spot = freeSpot(draft.notes, right - left, bottom - top, viewCenter(draft.viewport))
    const taken = new Set(draft.notes.map((n) => n.id))
    let z = topZ(draft.notes)

    const placed = [...notes]
      .sort((a, b) => a.z - b.z)
      .map((n) => {
        const moved = {
          ...n,
          id: copy || taken.has(n.id) ? newId() : n.id,
          x: spot.x + (n.x - left),
          y: spot.y + (n.y - top),
          z: (z += 1),
          updatedAt: now,
          ...(copy ? { createdAt: now } : {}),
        } as Note
        if (moved.kind === 'image') moved.file = pictures.get(moved.file) ?? moved.file
        return { from: n.id, note: moved }
      })
    draft.notes.push(...placed.map((p) => p.note))
    return placed
  })

  if (!copy) {
    await mutate(from, (draft) => {
      const out = withoutNotes(draft.notes, draft.stickers, new Set(ids))
      draft.notes = out.notes
      draft.stickers = out.stickers
    })
    announce(from, 'deleted', notes.map((n) => n.title))
  }
  announce(to, 'created', arrivals.map((a) => a.note.title))

  return {
    from: canvasInfo(from),
    to: canvasInfo(to),
    copied: copy,
    notes: arrivals.map((a) => ({ from: a.from, id: a.note.id, title: a.note.title })),
  }
}

/* ── 캔버스 ────────────────────────────────────────────────────────── */

async function defaultFolder(): Promise<string> {
  if (!isTauri()) return ''
  const { documentDir } = await import('@tauri-apps/api/path')
  return joinPath(await documentDir(), t('canvas.folderName'))
}

const createCanvas: ToolHandler = async (args) => {
  const name = reqString(args, 'name').trim()
  const show = optBool(args, 'show') ?? false
  let folderArg = optString(args, 'folder')?.trim()
  if (folderArg && !isAbsolutePath(folderArg)) throw new Error('`folder` must be an absolute path.')
  // AI 는 Windows 경로도 / 로 적곤 한다. 탭 목록의 다른 경로(대화상자가 준 것)와 모양을 맞춘다.
  if (folderArg && /^[a-z]:/i.test(folderArg)) folderArg = folderArg.replace(/\//g, '\\')

  // 파일 이름에 쓸 수 없는 글자는 뺀다. 탭에 보이는 이름은 받은 그대로 둔다.
  const stem = name.replace(/[\\/:*?"<>|]/g, '').replace(/[. ]+$/, '').trim()
  if (!stem) throw new Error('That name has no characters that can be used in a file name.')
  const folder = folderArg || (await defaultFolder())
  const path = joinPath(folder, `${stem}.${CANVAS_EXT}`)
  if (await files.exists(path)) {
    throw new Error(`A file already exists at ${path}. Pick another name, or show that canvas with show_in_app.`)
  }

  await writeCanvas(path, emptyCanvas(name))
  const ref = await useCanvases.getState().attachCanvas(path, show, name)
  return { canvas: canvasInfo({ ref, path: ref.path, name: ref.name }) }
}

const renameCanvas: ToolHandler = async (args) => {
  const target = await resolveCanvas(reqString(args, 'canvas'))
  const name = reqString(args, 'name').trim()

  // 탭 이름. 화면에 올라온 캔버스라면 이것이 파일 속 이름까지 저장한다.
  if (target.ref) useCanvases.getState().renameCanvas(target.ref.id, name)

  // 화면에 없는 캔버스는 파일 속 이름을 직접 고친다. 안 그러면 열 때 파일 속 옛 이름으로 돌아간다.
  if (!isShown(target)) {
    await withCanvasLock(target.path, async () => {
      const doc = await readCanvasNow(target.path)
      if (!doc) throw new Error(`The canvas file ${target.path} is missing.`)
      await writeCanvasNow(target.path, { ...doc, version: CANVAS_VERSION, name })
    })
  }
  return { canvas: canvasInfo({ ...target, name }) }
}

export const handlers: Record<string, ToolHandler> = {
  list_canvases: listCanvases,
  list_notes: listNotes,
  read_notes: readNotes,
  search_notes: searchNotes,
  list_todos: listTodos,
  get_image: getImage,
  show_in_app: showInApp,
  create_note: createNote,
  create_image_note: createImageNote,
  update_note: updateNote,
  convert_note: convert,
  edit_todo_items: editTodoItems,
  edit_links: editLinks,
  delete_notes: deleteNotes,
  transfer_notes: transferNotes,
  create_canvas: createCanvas,
  rename_canvas: renameCanvas,
}
