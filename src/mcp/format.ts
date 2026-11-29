/** 노트를 AI 가 읽을 모양으로 옮긴다.
 *
 *  저장 형식을 그대로 내주지 않는 이유: 시각이 epoch ms 라 모델이 날짜로 읽지 못하고,
 *  그림 노트의 획 좌표처럼 몇 천 개씩 되는 숫자는 읽어 봐야 쓸 데가 없다.
 *  시각은 **이 컴퓨터의 시간대가 붙은** ISO 8601 로 낸다. 사용자가 "오늘 6시" 라고 할 때의
 *  6시와 같은 시계로 읽혀야 한다. */
import type { Note, TodoItem } from '../types'

const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0')

/** 예: 2026-11-29T14:30:00+09:00 */
export function localIso(ms: number): string {
  const d = new Date(ms)
  const offset = -d.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`
  )
}

/** 줄바꿈을 접고 앞부분만. 목록에서 한 줄로 훑어보는 데 쓴다. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

export function describeItem(item: TodoItem, now: number) {
  return {
    id: item.id,
    text: item.text,
    done: item.done,
    ...(item.due ? { due: localIso(item.due), overdue: !item.done && item.due < now } : {}),
  }
}

const place = (note: Note) => ({ x: Math.round(note.x), y: Math.round(note.y), w: note.w, h: note.h })

/** 목록용 — 무엇이 어디 있는지 알아볼 만큼만. */
export function summarize(note: Note, now: number) {
  const base = {
    id: note.id,
    kind: note.kind,
    title: note.title,
    accent: note.accent,
    ...(note.collapsed ? { collapsed: true } : {}),
    ...place(note),
    updated: localIso(note.updatedAt),
  }
  switch (note.kind) {
    case 'memo':
      return { ...base, view: note.view ?? 'plain', length: note.body.length, preview: clip(note.body, 160) }
    case 'todo': {
      const done = note.items.filter((it) => it.done).length
      const overdue = note.items.filter((it) => !it.done && it.due && it.due < now).length
      return {
        ...base,
        done,
        total: note.items.length,
        ...(overdue ? { overdue } : {}),
        preview: clip(
          note.items
            .filter((it) => !it.done)
            .slice(0, 4)
            .map((it) => it.text)
            .join(' / '),
          160,
        ),
      }
    }
    case 'link':
      return {
        ...base,
        count: note.items.length,
        preview: clip(note.items.slice(0, 4).map((it) => it.label || it.url).join(' / '), 160),
      }
    case 'image':
      return { ...base, width: note.naturalW, height: note.naturalH }
  }
}

/** 읽기용 — 고치는 데 필요한 것(항목 id 등)까지 모두. */
export function describe(note: Note, now: number) {
  const base = {
    id: note.id,
    kind: note.kind,
    title: note.title,
    accent: note.accent,
    collapsed: note.collapsed,
    ...place(note),
    created: localIso(note.createdAt),
    updated: localIso(note.updatedAt),
  }
  switch (note.kind) {
    case 'memo':
      return { ...base, view: note.view ?? 'plain', body: note.body }
    case 'todo':
      return { ...base, items: note.items.map((it) => describeItem(it, now)) }
    case 'link':
      return { ...base, links: note.items.map((it) => ({ id: it.id, url: it.url, label: it.label })) }
    case 'image':
      return {
        ...base,
        width: note.naturalW,
        height: note.naturalH,
        penStrokes: note.strokes?.length ?? 0,
        hint: 'Call get_image to see the picture.',
      }
  }
}
