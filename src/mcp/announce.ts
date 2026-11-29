/** AI 가 무엇을 바꿨는지 화면 아래에 짧게 알린다.
 *
 *  말없이 노트가 생기고 바뀌면 사용자는 자기가 잘못 누른 줄 안다. 그렇다고 AI 가 열 번 고칠 때
 *  알림이 열 번 뜨면 화면이 덮인다. 그래서 잠깐 모아 두었다가 한 번에 말한다. */
import { notify } from '../ui/toast'
import { t } from '../i18n'
import { isShown, type Target } from './target'

export type Change = 'created' | 'updated' | 'deleted'

const GATHER_MS = 600

let shown: { change: Change; title: string }[] = []
const elsewhere = new Set<string>()
let timer: ReturnType<typeof setTimeout> | undefined

export function announce(target: Target, change: Change, titles: string[]): void {
  if (isShown(target)) {
    for (const title of titles) shown.push({ change, title })
  } else {
    elsewhere.add(target.name)
  }
  clearTimeout(timer)
  timer = setTimeout(flush, GATHER_MS)
}

function flush(): void {
  if (shown.length === 1) {
    const [{ change, title }] = shown
    notify(t(`mcp.toast.${change}`, { title }))
  } else if (shown.length > 1) {
    notify(t('mcp.toast.many', { n: shown.length }))
  }
  if (elsewhere.size) notify(t('mcp.toast.otherCanvas', { canvas: [...elsewhere].join(', ') }))
  shown = []
  elsewhere.clear()
}
