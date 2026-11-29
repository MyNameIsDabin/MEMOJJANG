/** AI 연결이 노트를 고치는 데 쓰는 순수한 도구들 — 자리 찾기, 크기 어림, 마감 읽기, 종류 바꾸기.
 *
 *  여기 함수들은 받은 노트를 **고치지 않고** 새것을 돌려준다. 화면에 올라온 캔버스라면 받은 노트가
 *  곧 스토어의 노트라, 제자리에서 고치면 되돌리기 기록과 화면이 함께 어긋난다. */
import {
  DEFAULT_SIZE,
  MIN_NOTE_H,
  MIN_NOTE_W,
  newId,
  type LinkItem,
  type LinkNote,
  type MemoNote,
  type MemoView,
  type Note,
  type NoteKind,
  type Sticker,
  type TodoItem,
  type TodoNote,
} from '../types'
import { DEFAULT_ACCENT, worldOf } from '../store/boardStore'
import { GRID_SIZE, useSettings } from '../store/settingsStore'
import { detectView } from '../notes/detect'
import { looksLikeUrl, normalizeUrl } from '../utils/url'
import { t, type MessageKey } from '../i18n'

export const KIND_TITLE: Record<NoteKind, MessageKey> = {
  todo: 'note.todo',
  memo: 'note.memo',
  link: 'note.link',
  image: 'note.image',
}

export const MEMO_VIEWS: MemoView[] = ['plain', 'markdown', 'code', 'json', 'html']

export function topZ(notes: Note[]): number {
  return notes.reduce((max, n) => Math.max(max, n.z ?? 0), 0)
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

function snap(v: number): number {
  return useSettings.getState().snapToGrid ? Math.round(v / GRID_SIZE) * GRID_SIZE : Math.round(v)
}

/* ── 자리 ──────────────────────────────────────────────────────────── */

/** 다른 노트와 겹치지 않는 자리 중 center 에 가장 가까운 곳(좌상단 좌표).
 *
 *  AI 가 만든 노트가 사용자가 보던 노트 위에 덮이면, 무엇이 생겼는지보다 무엇이 가려졌는지가
 *  먼저 눈에 띈다. 그래서 보던 화면 한가운데에서 시작해 바깥으로 한 바퀴씩 넓혀 가며 빈 곳을 찾는다. */
export function freeSpot(notes: Note[], w: number, h: number, center: { x: number; y: number }) {
  const gap = GRID_SIZE
  const blocked = notes.map((n) => ({
    left: n.x - gap,
    top: n.y - gap,
    right: n.x + n.w + gap,
    bottom: n.y + n.h + gap,
  }))
  const fits = (x: number, y: number) =>
    !blocked.some((b) => x < b.right && x + w > b.left && y < b.bottom && y + h > b.top)

  const start = { x: snap(center.x - w / 2), y: snap(center.y - h / 2) }
  if (fits(start.x, start.y)) return start

  const step = GRID_SIZE * 2
  for (let ring = 1; ring <= 80; ring += 1) {
    const d = ring * step
    const around: { x: number; y: number }[] = []
    for (let k = -d; k <= d; k += step) {
      around.push({ x: start.x + k, y: start.y - d }, { x: start.x + k, y: start.y + d })
      around.push({ x: start.x - d, y: start.y + k }, { x: start.x + d, y: start.y + k })
    }
    // 같은 바퀴 안에서도 가운데에 가까운 쪽부터. 오른쪽 아래로만 밀려나지 않게.
    around.sort((a, b) => Math.hypot(a.x - start.x, a.y - start.y) - Math.hypot(b.x - start.x, b.y - start.y))
    const found = around.find((p) => fits(p.x, p.y))
    if (found) return found
  }

  // 그래도 없으면 모든 노트의 오른쪽 바깥에.
  const right = notes.reduce((max, n) => Math.max(max, n.x + n.w), start.x)
  return { x: snap(right + gap * 2), y: start.y }
}

/* ── 크기 ──────────────────────────────────────────────────────────── */

/** 글자 하나가 차지하는 어림 폭. 한글·가나·한자는 라틴 글자의 두 배쯤 된다. */
function textWidth(text: string): number {
  let width = 0
  for (const ch of text) width += /[\u1100-\u11ff\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(ch) ? 11 : 6.5
  return width * useSettings.getState().fontScale
}

/** 가장 긴 줄의 폭. 펼쳐서 Math.max 에 넘기면 줄이 수만 개인 글에서 스택이 넘친다. */
function widest(texts: string[]): number {
  return texts.reduce((max, text) => Math.max(max, textWidth(text)), 0)
}

/** 처음 만들 때 내용이 보이도록 잡는 크기.
 *  기본 크기 그대로 두면 AI 가 쓴 긴 글은 첫눈에 반도 안 보이고, 사용자가 일일이 늘려야 한다.
 *  화면을 다 덮지 않도록 위아래 끝은 막아 둔다. */
export function fitSize(note: Note): { w: number; h: number } {
  const scale = useSettings.getState().fontScale
  const line = 17 * scale
  switch (note.kind) {
    case 'memo': {
      const lines = note.body.split('\n')
      const longest = widest(lines)
      const w = clamp(Math.round(longest + 48), DEFAULT_SIZE.memo.w, 520)
      const inner = w - 40
      const rows = lines.reduce((sum, l) => sum + Math.max(1, Math.ceil(textWidth(l) / inner)), 0)
      return { w, h: clamp(Math.round(76 + rows * line), DEFAULT_SIZE.memo.h, 640) }
    }
    case 'todo': {
      const longest = widest(note.items.map((it) => it.text))
      const w = clamp(Math.round(longest + 120), DEFAULT_SIZE.todo.w, 480)
      return { w, h: clamp(Math.round(100 + note.items.length * 26 * scale), DEFAULT_SIZE.todo.h, 640) }
    }
    case 'link': {
      const longest = widest(note.items.map((it) => it.label || it.url))
      const w = clamp(Math.round(longest + 90), DEFAULT_SIZE.link.w, 440)
      return { w, h: clamp(Math.round(90 + note.items.length * 26 * scale), DEFAULT_SIZE.link.h, 560) }
    }
    case 'image':
      return { w: note.w, h: note.h }
  }
}

export function clampSize(w: number, h: number): { w: number; h: number } {
  return { w: Math.max(MIN_NOTE_W, Math.round(w)), h: Math.max(MIN_NOTE_H, Math.round(h)) }
}

/* ── 마감 ──────────────────────────────────────────────────────────── */

/** undefined 는 손대지 않음, null 은 지움, 숫자는 그 시각(epoch ms). */
export type DueChange = number | null | undefined

/** `2026-12-01` 처럼 날짜만 오면 그날 끝으로 본다 — "1일까지" 는 1일이 다 갈 때까지라는 뜻이다.
 *  시각이 있고 시간대가 없으면 이 컴퓨터의 시간으로 읽는다(Date 가 그렇게 읽는다).
 *  날짜만 있는 ISO 문자열을 Date 에 그대로 주면 UTC 자정으로 읽어 하루가 밀리므로 따로 푼다. */
export function parseDue(value: unknown, where: string): DueChange {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw new Error(`${where}: \`due\` must be an ISO 8601 string or null.`)
  const text = value.trim()
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (dateOnly) {
    const [, y, m, d] = dateOnly
    return new Date(Number(y), Number(m) - 1, Number(d), 23, 59, 0, 0).getTime()
  }
  const at = Date.parse(text.replace(' ', 'T'))
  if (Number.isNaN(at)) {
    throw new Error(
      `${where}: could not read the deadline "${value}". Use ISO 8601 such as 2026-12-01T18:00 (local time) or 2026-12-01T18:00+09:00.`,
    )
  }
  return at
}

export function dueFrom(entry: Record<string, unknown>, now: number, where: string): DueChange {
  const minutes = entry.due_in_minutes
  if (minutes !== undefined && minutes !== null) {
    if (typeof minutes !== 'number' || !Number.isFinite(minutes)) {
      throw new Error(`${where}: \`due_in_minutes\` must be a number.`)
    }
    return now + Math.round(minutes * 60_000)
  }
  return parseDue(entry.due, where)
}

/** 마감을 바꾸면 "언제 정했나" 도 지금으로 옮긴다. 진행도 막대가 거기서부터 잰다. */
export function withDue(item: TodoItem, due: DueChange, now: number): TodoItem {
  if (due === undefined) return item
  if (due === null) {
    const next = { ...item }
    delete next.due
    delete next.dueSetAt
    return next
  }
  return { ...item, due, dueSetAt: now }
}

/* ── 메모 보기 ─────────────────────────────────────────────────────── */

/** 'auto' 면 붙여넣을 때와 같은 규칙으로 고른다. 사용자가 자동 고르기를 꺼 두었으면 '그대로'. */
export function pickView(body: string, view: MemoView | 'auto' | undefined): MemoView {
  if (view && view !== 'auto') return view
  const { memoAutoDetect, memoUserRules, memoDisabledBuiltins } = useSettings.getState()
  if (!memoAutoDetect || !body.trim()) return 'plain'
  return detectView(body, { userRules: memoUserRules, disabledBuiltins: memoDisabledBuiltins })
}

/* ── 지우기 ────────────────────────────────────────────────────────── */

/** 노트를 빼고, 거기 붙어 있던 스티커는 그 자리 그대로 배경에 남긴다(boardStore.removeNotes 와 같은 규칙). */
export function withoutNotes(notes: Note[], stickers: Sticker[], ids: Set<string>) {
  const byId = new Map(notes.map((n) => [n.id, n]))
  return {
    notes: notes.filter((n) => !ids.has(n.id)),
    stickers: stickers.map((s) => {
      if (!s.noteId || !ids.has(s.noteId)) return s
      const at = worldOf(s, byId.get(s.noteId))
      return { ...s, noteId: null, x: at.x, y: at.y, layer: 'behind' as const }
    }),
  }
}

/* ── 종류 바꾸기 ───────────────────────────────────────────────────── */

export type ConvertibleKind = 'todo' | 'memo' | 'link'

/** 목록 표시(`-`, `*`, `1.`)와 할 일 칸(`[ ]`, `[x]`)을 떼어 낸다. */
const LIST_LINE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:\[( |x|X)\]\s*)?(.*)$/
const HEADING = /^\s*#{1,6}\s+(.*)$/
const FENCE = /^\s*(```|~~~)/

/** 한 줄에서 주소와 그 이름을 뽑는다. `[이름](주소)` 를 먼저 보고, 없으면 주소처럼 생긴 낱말을 찾는다.
 *  주소가 하나뿐이면 나머지 글이 그 이름이 된다. 여럿이면 누구 이름인지 알 수 없어 비워 둔다. */
function linksInLine(line: string): LinkItem[] {
  const md = [...line.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)]
  if (md.length) return md.map((m) => ({ id: newId(), url: normalizeUrl(m[2]), label: m[1].trim() }))

  const words = line.trim().split(/\s+/)
  const isUrl = (w: string) => /^https?:\/\/\S+$/i.test(w) || looksLikeUrl(w)
  const clean = (w: string) => w.replace(/^[<(]+|[>),.;]+$/g, '')
  const urls = words.map(clean).filter(isUrl)
  if (!urls.length) return []

  const rest = words
    .filter((w) => !isUrl(clean(w)))
    .join(' ')
    .replace(LIST_LINE, '$2')
    .replace(/^[\s\-–—:|·]+|[\s\-–—:|·]+$/g, '')
    .trim()
  const label = urls.length === 1 ? rest : ''
  return urls.map((url) => ({ id: newId(), url: normalizeUrl(url), label }))
}

function itemsFromText(body: string): { items: TodoItem[]; heading: string | null } {
  const items: TodoItem[] = []
  let heading: string | null = null
  for (const raw of body.split(/\r?\n/)) {
    if (!raw.trim() || FENCE.test(raw)) continue
    const head = HEADING.exec(raw)
    if (head) {
      // 맨 앞의 제목은 노트 제목감이다. 그 뒤의 제목은 항목으로 남긴다 — 버리면 글이 사라진다.
      if (heading === null && !items.length) {
        heading = head[1].trim()
        continue
      }
      items.push({ id: newId(), text: head[1].trim(), done: false })
      continue
    }
    const m = LIST_LINE.exec(raw)
    const text = (m?.[2] ?? raw).trim()
    if (!text) continue
    items.push({ id: newId(), text, done: m?.[1] === 'x' || m?.[1] === 'X' })
  }
  return { items, heading }
}

/** 노트를 다른 종류로. 자리·크기·색·스티커(같은 id)는 그대로 간다.
 *  잃는 것이 있으면 dropped 에 적어 돌려준다 — AI 가 사용자에게 말할 수 있게. */
export function convertNote(
  note: Note,
  to: ConvertibleKind,
  view: MemoView | undefined,
  now: number,
): { note: Note; dropped: string[] } {
  if (note.kind === 'image') throw new Error('Image notes cannot be converted to another kind.')
  if (note.kind === to) throw new Error(`The note is already a ${to} note.`)

  const dropped: string[] = []
  const keepTitle = note.title.trim() && note.title !== t(KIND_TITLE[note.kind])
  const title = (fallback?: string | null) => (keepTitle ? note.title : fallback || t(KIND_TITLE[to]))
  // 그 종류의 기본 색이었다면 새 종류의 기본 색으로. 사용자가 고른 색이면 그대로 둔다.
  const accent = note.accent === DEFAULT_ACCENT[note.kind] ? DEFAULT_ACCENT[to] : note.accent
  const base = {
    id: note.id,
    x: note.x,
    y: note.y,
    w: note.w,
    h: note.h,
    z: note.z,
    accent,
    collapsed: note.collapsed,
    createdAt: note.createdAt,
    updatedAt: now,
  }

  // 원래 노트를 줄 단위 글로. 바로가기는 이름과 주소를 함께 적는다.
  const lines = (): string[] => {
    switch (note.kind) {
      case 'memo':
        return note.body.split(/\r?\n/)
      case 'todo':
        return note.items.map((it) => it.text)
      case 'link':
        return note.items.map((it) => (it.label ? `${it.label} ${it.url}` : it.url))
    }
  }

  if (to === 'todo') {
    if (note.kind === 'memo') {
      const { items, heading } = itemsFromText(note.body)
      const next: TodoNote = { ...base, kind: 'todo', title: title(heading), items }
      return { note: next, dropped }
    }
    const items = lines()
      .filter((l) => l.trim())
      .map((text) => ({ id: newId(), text: text.trim(), done: false }))
    return { note: { ...base, kind: 'todo', title: title(), items }, dropped }
  }

  if (to === 'memo') {
    const target = view ?? 'markdown'
    const md = target === 'markdown'
    let body: string
    if (note.kind === 'todo') {
      const withDue = note.items.filter((it) => it.due).length
      if (withDue) dropped.push(`${withDue} deadline${withDue === 1 ? '' : 's'}`)
      body = note.items
        .filter((it) => it.text.trim())
        .map((it) => (md ? `- [${it.done ? 'x' : ' '}] ${it.text}` : it.text))
        .join('\n')
    } else if (note.kind === 'link') {
      const plain = lines()
      body = note.items
        .map((it, i) => (md ? (it.label ? `- [${it.label}](${it.url})` : `- ${it.url}`) : plain[i]))
        .join('\n')
    } else {
      // 위에서 같은 종류는 이미 돌려보냈다. 타입이 그걸 모를 뿐이다.
      body = note.body
    }
    const next: MemoNote = { ...base, kind: 'memo', title: title(), body, view: target }
    return { note: next, dropped }
  }

  // to === 'link'
  const items: LinkItem[] = []
  let skipped = 0
  for (const line of lines()) {
    if (!line.trim()) continue
    const found = linksInLine(line)
    if (found.length) items.push(...found)
    else skipped += 1
  }
  if (!items.length) throw new Error('No web addresses found in the note, so there is nothing to turn into bookmarks.')
  if (skipped) dropped.push(`${skipped} line${skipped === 1 ? '' : 's'} without a web address`)
  const next: LinkNote = { ...base, kind: 'link', title: title(), items }
  return { note: next, dropped }
}
