/** AI 가 가리킨 캔버스를 찾고, 읽고, 고친다.
 *
 *  고치는 길이 둘이다.
 *  - **화면에 올라온 캔버스** — 스토어를 고친다. 사람이 고칠 때와 같은 길이라 곧바로 화면에 나오고,
 *    되돌리기 한 칸이 쌓여 Ctrl+Z 로 돌릴 수 있다. 파일에 바로 쓰면 다음 자동 저장이 덮어쓴다.
 *  - **그 밖의 캔버스** — 메모리에 없으니 파일을 잠그고 읽어 고친 뒤 다시 쓴다(canvasFile 의 잠금).
 *
 *  어느 쪽이든 edit 은 **동기로** 돈다. 화면의 캔버스를 읽은 뒤 기다리는 틈이 있으면 그 사이 사용자가
 *  친 글자가 우리가 쓴 것에 덮인다. 기다릴 일(그림 받기 등)은 부르기 전에 끝내 둔다. */
import { CANVAS_VERSION, type CanvasRef, type Note, type Sticker, type Viewport } from '../types'
import { toWorld, useBoard } from '../store/boardStore'
import { saveActiveCanvas, useCanvases } from '../store/canvasStore'
import { canvasKey, readCanvas, readCanvasNow, withCanvasLock, writeCanvasNow } from '../platform/canvasFile'
import { files, isAbsolutePath, stemOf } from '../platform/files'
import { describeError } from '../ui/toast'

export interface Target {
  /** 열려 있는 탭이면 그 칸. 닫힌 파일을 경로로 부른 것이면 null. */
  ref: CanvasRef | null
  path: string
  name: string
}

/** 고치는 동안 들고 있는 캔버스 알맹이. 배열은 새것이고 안의 노트는 원래 것 그대로다 —
 *  바꿀 노트만 새 객체로 갈아 끼워야 한다. */
export interface Draft {
  notes: Note[]
  stickers: Sticker[]
  viewport: Viewport
}

const fromRef = (ref: CanvasRef): Target => ({ ref, path: ref.path, name: ref.name })

export function isShown(target: Target): boolean {
  const path = useCanvases.getState().activePath()
  return path !== null && canvasKey(path) === canvasKey(target.path)
}

/** 결과에 붙이는 캔버스 이름표. */
export function canvasInfo(target: Target) {
  return { id: target.ref?.id ?? null, name: target.name, path: target.path, shown: isShown(target) }
}

/* ── 다 읽을 때까지 ────────────────────────────────────────────────── */

const READY_TIMEOUT = 20_000

function ready(): boolean {
  const canvases = useCanvases.getState()
  return canvases.hydrated && !canvases.busy && useBoard.getState().hydrated
}

/** 캔버스를 다 읽었고 갈아 끼우는 중이 아닐 때까지. 트레이로 막 켜진 참이면 잠깐 걸린다.
 *  타이머로 들여다보지 않고 스토어가 바뀔 때 확인한다 — 숨은 창에서는 타이머가 느려질 수 있다. */
export function whenReady(): Promise<void> {
  if (ready()) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!ready()) return
      done()
      resolve()
    }
    const offCanvases = useCanvases.subscribe(check)
    const offBoard = useBoard.subscribe(check)
    const timer = setTimeout(() => {
      done()
      reject(new Error('Memojjang is still loading its canvases. Try again in a moment.'))
    }, READY_TIMEOUT)
    function done() {
      offCanvases()
      offBoard()
      clearTimeout(timer)
    }
  })
}

/* ── 찾기 ──────────────────────────────────────────────────────────── */

/** 열린 탭 전부. 화면에 올라온 것이 맨 앞이다 — 같은 id 를 찾을 때 거기부터 본다. */
export function openTargets(): Target[] {
  const { canvases, activeId } = useCanvases.getState()
  return [...canvases].sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId)).map(fromRef)
}

/** id · 이름 · 경로 어느 것으로든. 비워 두면 화면에 올라온 캔버스.
 *  닫힌 캔버스는 경로로, 또는 최근 목록에 있는 이름으로 부를 수 있다 — 열지 않고 파일만 고친다. */
export async function resolveCanvas(spec: unknown): Promise<Target> {
  const { canvases, recent } = useCanvases.getState()

  if (spec === undefined || spec === null || spec === '') {
    const active = useCanvases.getState().activeCanvas()
    if (!active) {
      throw new Error('No canvas is open in Memojjang. Create one with create_canvas, or ask the user to open one.')
    }
    return fromRef(active)
  }
  if (typeof spec !== 'string') throw new Error('`canvas` must be a string: a canvas id, name or file path.')

  const wanted = spec.trim()
  const lower = wanted.toLowerCase()

  const byId = canvases.find((c) => c.id === wanted)
  if (byId) return fromRef(byId)
  const byPath = canvases.find((c) => canvasKey(c.path) === canvasKey(wanted))
  if (byPath) return fromRef(byPath)

  const byName = canvases.filter((c) => c.name.trim().toLowerCase() === lower)
  if (byName.length === 1) return fromRef(byName[0])
  if (byName.length > 1) {
    const choices = byName.map((c) => `${c.id} (${c.path})`).join(', ')
    throw new Error(`More than one open canvas is called "${wanted}". Pass its id or path instead: ${choices}`)
  }

  if (/\.json$/i.test(wanted)) {
    if (!isAbsolutePath(wanted)) throw new Error('A canvas file path must be absolute, like C:\\Users\\me\\Documents\\Board.mjb.json.')
    if (await files.exists(wanted)) return { ref: null, path: wanted, name: stemOf(wanted) }
    throw new Error(`There is no canvas file at ${wanted}.`)
  }

  const closed = recent.filter((r) => r.name.trim().toLowerCase() === lower)
  if (closed.length === 1 && (await files.exists(closed[0].path))) {
    return { ref: null, path: closed[0].path, name: closed[0].name }
  }

  const names = canvases.map((c) => `"${c.name}"`).join(', ') || 'none'
  throw new Error(`No canvas called "${wanted}". Open canvases: ${names}. Use list_canvases to see ids, paths and recently used canvases.`)
}

/* ── 읽기 ──────────────────────────────────────────────────────────── */

/** 화면의 캔버스를 읽지 못해 빈 보드가 떠 있으면 던진다. 그 빈 보드를 "노트 없음" 으로 믿고 고치면
 *  저장하는 순간 원래 파일(동기화 중이었거나 조금 깨졌을 뿐인)을 덮어 되살릴 길이 사라진다. */
function assertReadable(): void {
  const { unreadable, activePath } = useCanvases.getState()
  const path = activePath()
  if (unreadable && path && canvasKey(unreadable) === canvasKey(path)) {
    throw new Error(
      `Memojjang could not read ${path} when it opened this canvas (the file is missing or damaged), so it is ` +
        'showing an empty board. Ask the user to check the file and reopen the canvas; until then it cannot be read or changed.',
    )
  }
}

export async function readDraft(target: Target): Promise<Draft> {
  // 탭을 갈아 끼우는 중이면 보드에는 아직 앞 캔버스가 올라와 있다.
  await whenReady()
  if (isShown(target)) {
    assertReadable()
    const { notes, stickers, viewport } = useBoard.getState().contents()
    return { notes, stickers: stickers ?? [], viewport }
  }
  const doc = await readCanvas(target.path)
  if (!doc) throw new Error(`The canvas file ${target.path} is missing.`)
  return { notes: doc.notes, stickers: doc.stickers ?? [], viewport: doc.viewport }
}

/** 읽지 못하고 건너뛴 탭. 결과에 함께 실어 AI 가 "없다" 와 "못 봤다" 를 가릴 수 있게 한다. */
export interface Skipped {
  canvas: string
  path: string
  problem: string
}

/** 캔버스를 차례로 읽는다. 캔버스를 콕 집었으면 못 읽을 때 실패한다. 열린 탭을 전부 뒤질 때는 못 읽는
 *  탭을 건너뛰고 skipped 에 적는다 — 파일 하나를 탐색기에서 옮겼다고 나머지 탭까지 못 찾으면 안 된다. */
export async function* eachDraft(
  spec: unknown,
  skipped: Skipped[],
): AsyncGenerator<{ target: Target; draft: Draft }> {
  const pinned = spec !== undefined && spec !== null && spec !== ''
  const targets = pinned ? [await resolveCanvas(spec)] : openTargets()
  // 다 읽기 전이라는 것은 탭 하나의 문제가 아니다. 건너뛰지 말고 그대로 실패한다.
  await whenReady()
  for (const target of targets) {
    let draft: Draft
    try {
      draft = await readDraft(target)
    } catch (err) {
      if (pinned) throw err
      skipped.push({ canvas: target.name, path: target.path, problem: describeError(err) })
      continue
    }
    yield { target, draft }
  }
}

/** 노트 하나를 찾는다. 캔버스를 안 주면 열린 캔버스를 모두 뒤진다 — id 는 캔버스를 넘어서도 겹치지 않는다. */
export async function locate(id: string, spec?: unknown): Promise<{ target: Target; note: Note }> {
  const skipped: Skipped[] = []
  let pinnedName: string | null = null
  for await (const { target, draft } of eachDraft(spec, skipped)) {
    pinnedName = target.name
    const note = draft.notes.find((n) => n.id === id)
    if (note) return { target, note }
  }
  const given = spec !== undefined && spec !== null && spec !== ''
  const unread = skipped.length
    ? ` Could not read: ${skipped.map((s) => `"${s.canvas}" (${s.problem})`).join('; ')}`
    : ''
  throw new Error(
    given
      ? `No note with id ${id} on canvas "${pinnedName}". Use list_notes or search_notes to find ids.`
      : `No note with id ${id} on any open canvas. Use list_notes or search_notes to find ids.${unread}`,
  )
}

/** 보고 있는 화면의 한가운데(월드 좌표). 닫힌 캔버스는 마지막으로 보던 자리를 쓴다. */
export function viewCenter(viewport: Viewport): { x: number; y: number } {
  return toWorld(viewport, window.innerWidth / 2, window.innerHeight / 2)
}

/* ── 고치기 ────────────────────────────────────────────────────────── */

export async function mutate<T>(target: Target, edit: (draft: Draft) => T): Promise<T> {
  await whenReady()
  if (isShown(target)) return mutateShown(edit)

  const outcome = await withCanvasLock(target.path, async () => {
    // 잠금을 기다리는 사이 사용자가 이 캔버스로 옮겨 왔을 수 있다. 그러면 파일이 아니라 화면을 고친다.
    if (isShown(target)) return { moved: true as const }
    const doc = await readCanvasNow(target.path)
    if (!doc) throw new Error(`The canvas file ${target.path} is missing.`)
    const draft: Draft = { notes: [...doc.notes], stickers: [...(doc.stickers ?? [])], viewport: doc.viewport }
    const result = edit(draft)
    await writeCanvasNow(target.path, {
      version: CANVAS_VERSION,
      name: doc.name || target.name,
      notes: draft.notes,
      viewport: doc.viewport,
      stickers: draft.stickers,
    })
    return { moved: false as const, result }
  })

  return outcome.moved ? mutate(target, edit) : outcome.result
}

async function mutateShown<T>(edit: (draft: Draft) => T): Promise<T> {
  assertReadable()
  const board = useBoard.getState()
  const { notes, stickers, viewport } = board.contents()
  const draft: Draft = { notes: [...notes], stickers: [...(stickers ?? [])], viewport }
  // 여기서 던지면 아무것도 바뀌지 않는다 — 고치기 전에 확인할 것은 edit 안에서 먼저 확인한다.
  const result = edit(draft)
  board.applyExternal(draft.notes, draft.stickers)
  // 답을 돌려주는 순간에는 파일에도 있어야 한다. 그 뒤에 앱이 꺼져도 남도록.
  try {
    await saveActiveCanvas()
  } catch (err) {
    throw new Error(`The change is in Memojjang, but saving the canvas file failed: ${describeError(err)}`)
  }
  return result
}

/** 그 캔버스 안에서 노트를 바꿔 끼운다. edit 안에서 쓴다. */
export function replaceNote(draft: Draft, id: string, change: (note: Note) => Note): Note {
  const at = draft.notes.findIndex((n) => n.id === id)
  // 찾아 둔 뒤 고치기 전에 사용자가 지웠을 수 있다.
  if (at < 0) throw new Error(`The note ${id} is gone — it may have just been deleted.`)
  const next = change(draft.notes[at])
  draft.notes[at] = next
  return next
}
