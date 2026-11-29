/** AI 연결(MCP) — Rust 가 넘겨준 도구 호출을 처리하고 답을 돌려준다.
 *
 *  흐름: AI 앱 ⇄ 중계(memojjang.exe mcp) ⇄ 앱 안의 문(mcp_host.rs) ⇄ 여기.
 *  규약(인사, 도구 목록)은 중계가 맡고, 여기는 도구 하나를 받아 결과 하나를 돌려주는 일만 한다.
 *
 *  호출은 **한 줄로 세워** 하나씩 처리한다. AI 앱 여러 개가 동시에 부를 수 있는데, 둘이 같은 캔버스
 *  파일을 읽고 고쳐 쓰는 사이에 끼어들면 한쪽 변경이 사라진다. */
import tools from './tools.json'
import { handlers } from './handlers'
import { whenReady } from './target'
import { useSettings, type McpAccess } from '../store/settingsStore'
import { MCP_CALL_EVENT, mcpReply, setMcpEnabled, type McpCall } from '../platform/mcp'
import { isTauri } from '../platform/env'
import { describeError } from '../ui/toast'

interface ToolDef {
  name: string
  annotations?: { readOnlyHint?: boolean }
}

const DEFS = tools as ToolDef[]

/** 읽기만 허락했을 때 부를 수 있는 것. 도구 정의의 readOnlyHint 가 정본이다 —
 *  AI 앱도 같은 표시를 보고 사용자에게 확인을 받을지 정하므로, 둘이 어긋나면 안 된다. */
const READ_ONLY = new Set(DEFS.filter((d) => d.annotations?.readOnlyHint).map((d) => d.name))

if (import.meta.env.DEV) {
  const defined = new Set(DEFS.map((d) => d.name))
  const handled = new Set(Object.keys(handlers))
  for (const name of defined) if (!handled.has(name)) console.error(`[mcp] tools.json 의 ${name} 을 처리하는 곳이 없습니다`)
  for (const name of handled) if (!defined.has(name)) console.error(`[mcp] ${name} 이 tools.json 에 없습니다`)
}

const READ_ONLY_MESSAGE =
  "Memojjang lets AI apps read but not change notes. If the user wants this change, ask them to choose 'Read & write' " +
  'in Memojjang → Settings → AI connection (MCP).'

/** 이만큼 줄을 서 있던 호출은 하지 않고 돌려보낸다. 앱 쪽 문(mcp_host.rs)은 60초가 지나면 AI 에게
 *  "늦었다" 고 답해 버린다. 그 뒤에 돌면 AI 는 실패로 알고 다시 부르는데 변경은 그대로 들어가,
 *  노트가 두 번 생긴다. 돌기 시작한 것은 거둘 수 없지만, 아직 줄에 있는 것은 거둘 수 있다. */
const QUEUE_LIMIT = 30_000

const STALE_MESSAGE =
  'Memojjang was busy with an earlier request and did not run this one. Nothing was changed; try again.'

/** 문을 여는 값. 손으로 고친 설정 파일에서 모르는 값이 오면 닫힌 것으로 본다 — 중계(mcp_bridge.rs)도 그렇게 읽는다. */
const isOpen = (access: unknown): access is 'read' | 'full' => access === 'read' || access === 'full'

let listening: Promise<unknown> = Promise.resolve()
let queue: Promise<void> = Promise.resolve()

/** 호출을 듣기 시작한다. 되돌려 주는 함수를 부르면 끊는다. */
export function startMcpHost(): () => void {
  if (!isTauri()) return () => {}
  let stop: (() => void) | null = null
  let dead = false

  listening = import('@tauri-apps/api/event')
    .then(({ listen }) =>
      listen<McpCall>(MCP_CALL_EVENT, (event) => {
        const arrived = Date.now()
        queue = queue.then(() => answer(event.payload, arrived))
      }),
    )
    .then((unlisten) => {
      if (dead) unlisten()
      else stop = unlisten
    })
    .catch((err) => console.error('[mcp] 호출을 듣지 못했습니다', err))

  return () => {
    dead = true
    stop?.()
  }
}

/** 설정에 따라 문을 여닫는다. */
export async function applyMcpAccess(access: McpAccess): Promise<void> {
  // 듣기 전에 문부터 열면 그 사이에 온 첫 호출이 허공으로 간다.
  await listening
  await setMcpEnabled(isOpen(access))
}

async function answer({ callId, tool, args }: McpCall, arrived: number): Promise<void> {
  let result: unknown
  try {
    if (Date.now() - arrived > QUEUE_LIMIT) throw new Error(STALE_MESSAGE)
    result = asToolResult(await run(tool, args))
  } catch (err) {
    // 도구가 실패한 것은 MCP 에서 규약 오류가 아니라 결과다. AI 가 이유를 읽고 고쳐 부를 수 있다.
    result = { content: [{ type: 'text', text: describeError(err) }], isError: true }
  }
  await mcpReply(callId, { ok: true, result }).catch((err) => console.error('[mcp] 답을 돌려주지 못했습니다', err))
}

async function run(tool: string, raw: unknown): Promise<unknown> {
  // Rust 쪽 문이 열려 있어도 설정이 방금 바뀌었을 수 있다. 정본은 설정이다.
  const access = useSettings.getState().mcpAccess
  if (!isOpen(access)) throw new Error("Memojjang's AI connection is turned off.")

  const handler = handlers[tool]
  if (!handler) throw new Error(`Unknown tool: ${tool}`)
  if (access === 'read' && !READ_ONLY.has(tool)) throw new Error(READ_ONLY_MESSAGE)

  await whenReady()
  const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return handler(args)
}

/** 도구가 MCP 결과 모양(content)을 직접 만들었으면 그대로, 아니면 JSON 글 한 덩이로 싼다. */
function asToolResult(value: unknown): unknown {
  if (value && typeof value === 'object' && 'content' in value) return value
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}
