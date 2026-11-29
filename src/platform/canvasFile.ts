/** 캔버스 파일 한 벌 읽기·쓰기.
 *
 *  구성:
 *    내 보드.mjb.json      노트와 화면 위치
 *    내 보드.mjb.assets/   붙여넣은 그림들 (그림이 생길 때만 만들어진다)
 *
 *  그림을 본문에 base64 로 박지 않는 이유: 자동 저장이 파일을 통째로 다시 쓰기 때문에,
 *  그림이 몇 장만 들어가도 매번 수 MB 를 쓰게 된다. 옆에 떼어 두면 본문은 계속 가볍다.
 *  대신 파일을 옮길 때는 `.assets` 폴더도 함께 옮겨야 한다.
 */
import { CANVAS_VERSION, newId, type CanvasDoc, type Note, type Sticker } from '../types'
import { files, joinPath } from './files'
import { base64ToBlob, bytesToBase64 } from '../utils/bytes'
import { t } from '../i18n'

/** `내 보드.mjb.json` -> `내 보드.mjb.assets` */
export function assetsDirOf(canvasPath: string): string {
  return `${canvasPath.replace(/\.json$/i, '')}.assets`
}

/** 그림 이름이 `.assets` 폴더 안을 벗어나지 못하게 막는다.
 *
 *  캔버스 파일은 남에게 받을 수 있는 물건이다. 이름에 `..\..\` 같은 것이 들어 있으면
 *  그 경로가 그대로 파일 명령으로 넘어가고, **엉뚱한 자리의 파일을 읽거나 덮어쓸 수 있다.**
 *  우리가 짓는 이름은 언제나 평범한 파일명 하나뿐이라 여기서 잘라 내도 잃는 것이 없다. */
function safeKey(key: string): string {
  if (!key || key.includes('/') || key.includes('\\') || key.split(/[/\\]/).includes('..')) {
    throw new Error(t('err.badImageName', { key }))
  }
  return key
}

export function imagePathOf(canvasPath: string, key: string): string {
  return joinPath(assetsDirOf(canvasPath), safeKey(key))
}

export function emptyCanvas(name: string): CanvasDoc {
  return { version: CANVAS_VERSION, name, notes: [], viewport: { x: 0, y: 0, zoom: 1 } }
}

/* ── 파일 하나에 한 사람씩 ────────────────────────────────────────────
   AI 연결은 화면에 올라와 있지 않은 캔버스를 파일째 읽고 고쳐 쓴다(src/mcp/target.ts).
   그 사이에 사용자가 그 탭으로 옮겨 가면 반쯤 고친 파일을 읽거나, 읽어 간 뒤에 우리가 덮어써서
   한쪽이 사라진다. 그래서 같은 파일에 대한 읽기·쓰기를 한 줄로 세운다. 겨룰 일이 없으면
   마이크로태스크 하나만큼만 늦어진다. */

const fileLocks = new Map<string, Promise<unknown>>()

/** Windows 경로는 대소문자도 구분자도 가리지 않는다. 같은 파일은 같은 열쇠가 되게 한다. */
export function canvasKey(path: string): string {
  return path.replace(/\//g, '\\').toLowerCase()
}

/** 이 파일을 다른 누구도 읽고 쓰지 않는 동안 work 를 돌린다.
 *  안에서는 readCanvasNow / writeCanvasNow 를 쓴다 — 잠긴 것을 다시 잠그면 영영 기다린다. */
export function withCanvasLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  const key = canvasKey(path)
  const run = (fileLocks.get(key) ?? Promise.resolve()).catch(() => {}).then(work)
  const tail = run.catch(() => {})
  fileLocks.set(key, tail)
  void tail.then(() => {
    if (fileLocks.get(key) === tail) fileLocks.delete(key)
  })
  return run
}

/** 파일이 없으면 null, 내용이 깨졌으면 예외. 둘은 다르게 다뤄야 한다 —
 *  없는 건 새로 만들면 되지만, 깨진 건 덮어쓰기 전에 사용자에게 알려야 한다. */
export function readCanvas(path: string): Promise<CanvasDoc | null> {
  return withCanvasLock(path, () => readCanvasNow(path))
}

/** readCanvas 와 같되 잠그지 않는다. withCanvasLock 안에서만 쓴다. */
export async function readCanvasNow(path: string): Promise<CanvasDoc | null> {
  const raw = await files.readText(path)
  if (raw === null) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(t('err.canvasBroken', { reason: String(err) }))
  }

  const doc = parsed as Partial<CanvasDoc>
  if (!Array.isArray(doc.notes)) {
    throw new Error(t('err.notCanvas'))
  }

  return {
    version: doc.version ?? CANVAS_VERSION,
    name: doc.name ?? '',
    notes: doc.notes.map(upgradeNote).filter((n): n is Note => n !== null),
    viewport: doc.viewport ?? { x: 0, y: 0, zoom: 1 },
    stickers: Array.isArray(doc.stickers) ? doc.stickers.map(upgradeSticker) : [],
  }
}

/** 처음 스티커에는 앞/뒤 두 갈래(front)뿐이었다. 그 사이에 '본문 밑' 이 생겨 켜 이름으로 바뀌었다.
 *  투명도·흑백·오려내기·기준점도 나중에 붙은 것이라 없으면 기본값으로 채운다.
 *  기준점이 없던 시절의 좌표는 노트 좌상단에서 잰 것이므로 'nw' 로 읽으면 자리가 그대로다. */
function upgradeSticker(raw: unknown): Sticker {
  const s = raw as Record<string, unknown>
  return {
    ...(s as unknown as Sticker),
    layer: (s.layer as Sticker['layer']) ?? (s.front ? 'front' : 'behind'),
    anchor: (s.anchor as Sticker['anchor']) ?? 'nw',
    opacity: typeof s.opacity === 'number' ? s.opacity : 1,
    mono: Boolean(s.mono),
    mask: (s.mask as Sticker['mask']) ?? 'none',
  }
}

/** 옛 'clip' 노트를 지금 형태로 옮긴다.
 *  글자만 있던 것은 메모로, 그림이 있던 것은 이미지 노트로 간다. */
function upgradeNote(raw: unknown): Note | null {
  const note = raw as Record<string, unknown>
  if (!note || typeof note !== 'object') return null
  if (note.kind !== 'clip') return note as unknown as Note

  const payload = note.payload as { type?: string; text?: string; file?: string; naturalW?: number; naturalH?: number }
  const base = { ...note }
  delete base.payload

  if (payload?.type === 'image' && payload.file) {
    return {
      ...base,
      kind: 'image',
      title: (note.title as string) || t('note.image'),
      file: payload.file,
      naturalW: payload.naturalW ?? 0,
      naturalH: payload.naturalH ?? 0,
    } as Note
  }

  return {
    ...base,
    id: (note.id as string) || newId(),
    kind: 'memo',
    title: (note.title as string) || t('note.memo'),
    body: payload?.text ?? '',
  } as Note
}

export function writeCanvas(path: string, doc: CanvasDoc): Promise<void> {
  return withCanvasLock(path, () => writeCanvasNow(path, doc))
}

/** writeCanvas 와 같되 잠그지 않는다. withCanvasLock 안에서만 쓴다. */
export async function writeCanvasNow(path: string, doc: CanvasDoc): Promise<void> {
  await files.writeText(path, JSON.stringify(doc, null, 2))
}

/* ── 그림 ─────────────────────────────────────────────────────────────
   화면에 물릴 수 있는 URL 을 캐시한다. 키는 캔버스마다 다를 수 있으므로
   파일 경로까지 포함해 만든다. */

const urlCache = new Map<string, string>()

function extensionFor(mime: string): string {
  if (mime === 'image/jpeg') return 'jpg'
  if (mime === 'image/gif') return 'gif'
  if (mime === 'image/webp') return 'webp'
  return 'png'
}

function mimeFor(key: string): string {
  if (/\.jpe?g$/i.test(key)) return 'image/jpeg'
  if (/\.gif$/i.test(key)) return 'image/gif'
  if (/\.webp$/i.test(key)) return 'image/webp'
  return 'image/png'
}

/** 우리가 짓는 그림 이름 — 아래 OUR_IMAGE 와 꼴이 맞아야 청소기가 알아본다. */
function newImageKey(extension: string): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${extension}`
}

/** 그림을 캔버스 옆에 저장하고 본문에 남길 파일 이름을 돌려준다. */
export async function saveCanvasImage(
  canvasPath: string,
  bytes: Uint8Array,
  mime: string,
): Promise<string> {
  const key = newImageKey(extensionFor(mime))
  const target = imagePathOf(canvasPath, key)
  const base64 = bytesToBase64(bytes)

  await files.writeBinary(target, base64)
  // 방금 만든 그림은 바로 화면에 뜨므로 다시 읽지 않도록 미리 담아 둔다.
  urlCache.set(target, URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime })))
  return key
}

/** 그림의 원본 바이트(base64)와 종류. 없으면 null. */
export async function readCanvasImage(
  canvasPath: string,
  key: string,
): Promise<{ base64: string; mime: string } | null> {
  const base64 = await files.readBinary(imagePathOf(canvasPath, key)).catch(() => null)
  return base64 ? { base64, mime: mimeFor(key) } : null
}

/** 그림 한 장을 다른 캔버스 옆으로 옮겨 담고 새 이름을 돌려준다.
 *  이름을 새로 짓는 이유: 받는 쪽 `.assets` 에 같은 이름이 이미 있을 수 있다. */
export async function copyCanvasImage(fromCanvas: string, toCanvas: string, key: string): Promise<string> {
  const base64 = await files.readBinary(imagePathOf(fromCanvas, key))
  if (!base64) throw new Error(t('err.imageMissing', { key }))
  const extension = key.split('.').pop() || 'png'
  const next = newImageKey(extension)
  await files.writeBinary(imagePathOf(toCanvas, next), base64)
  return next
}

export async function canvasImageUrl(canvasPath: string, key: string): Promise<string | null> {
  // 이름이 이상하면 없는 그림으로 다룬다 — 노트는 "찾을 수 없습니다" 를 보여 주면 된다.
  let target: string
  try {
    target = imagePathOf(canvasPath, key)
  } catch {
    return null
  }
  const cached = urlCache.get(target)
  if (cached) return cached

  const base64 = await files.readBinary(target).catch(() => null)
  if (!base64) return null

  const url = URL.createObjectURL(base64ToBlob(base64, mimeFor(key)))
  urlCache.set(target, url)
  return url
}

/** 우리가 지은 그림 이름인가 — `mf3k2x-a91b7c.png` 꼴.
 *
 *  청소기가 지울 수 있는 것을 여기로 좁힌다. `.assets` 폴더에 사용자가 손수 넣어 둔 파일이
 *  있을 수도 있는데, 그것까지 지우면 남의 물건을 버리는 셈이다. */
const OUR_IMAGE = /^[0-9a-z]+-[0-9a-z]{6}\.(png|jpe?g|gif|webp)$/i

/** 이보다 어린 그림은 치우지 않는다. 그림 파일은 노트보다 먼저 쓰인다 — AI 가 다른 탭에 그림 노트를
 *  만들거나 옮기는 도중에 사용자가 그 탭을 열면, 방금 읽은 문서에는 아직 그 노트가 없다.
 *  정말 버려진 것이면 다음에 열 때 치워진다. */
const SWEEP_GRACE = 10 * 60 * 1000

/** 그림 이름 앞머리가 지은 시각이다(newImageKey). 파일을 열어 보지 않고도 나이를 안다. */
const bornAt = (name: string) => parseInt(name.split('-')[0], 36)

/** 아무 노트도 가리키지 않는 그림 파일을 치운다.
 *
 *  노트를 지울 때 그림까지 바로 지우면 Ctrl+Z 로 노트는 돌아와도 그림이 없다.
 *  그래서 지우는 일을 **캔버스를 화면에 올리는 순간**으로 미룬다 — 그때는 되돌리기 기록이
 *  막 비워진 참이라, 남아 있는 고아 파일은 정말로 아무도 찾지 않는 것이다.
 *  앱이 갑자기 꺼져 남은 것까지 다음에 열 때 함께 치워진다. */
export async function sweepCanvasImages(canvasPath: string, doc: CanvasDoc): Promise<void> {
  const keep = new Set(doc.notes.filter((n) => n.kind === 'image').map((n) => n.file))
  const dir = assetsDirOf(canvasPath)
  const now = Date.now()

  const names = await files.list(dir).catch(() => [] as string[])
  for (const name of names) {
    if (keep.has(name) || !OUR_IMAGE.test(name)) continue
    if (now - bornAt(name) < SWEEP_GRACE) continue
    const target = joinPath(dir, name)
    const cached = urlCache.get(target)
    if (cached?.startsWith('blob:')) URL.revokeObjectURL(cached)
    urlCache.delete(target)
    await files.remove(target).catch(() => {})
  }
}

/** 캔버스를 닫을 때 그 캔버스의 URL 들을 놓아준다. 오래 켜 두면 쌓이기 때문이다. */
export function releaseCanvasImages(canvasPath: string): void {
  const prefix = assetsDirOf(canvasPath)
  for (const [target, url] of urlCache) {
    if (!target.startsWith(prefix)) continue
    if (url.startsWith('blob:')) URL.revokeObjectURL(url)
    urlCache.delete(target)
  }
}
