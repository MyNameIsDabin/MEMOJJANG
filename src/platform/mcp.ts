/** AI 연결(MCP)의 Rust 쪽 문(src-tauri/src/mcp_host.rs)을 여닫고 답을 돌려준다.
 *  브라우저에서는 문이 없으니 전부 조용히 넘어간다. */
import { isTauri } from './env'

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(command, args)
}

export async function setMcpEnabled(enabled: boolean): Promise<void> {
  if (!isTauri()) return
  await call('set_mcp_enabled', { enabled })
}

export async function mcpReply(
  callId: number,
  reply: { ok: true; result: unknown } | { ok: false; error: string },
): Promise<void> {
  await call('mcp_reply', { callId, ...reply })
}

/** 이 실행 파일의 자리. AI 앱에 등록할 명령에 그대로 들어간다. 브라우저에서는 null. */
export async function mcpLaunchPath(): Promise<string | null> {
  if (!isTauri()) return null
  return call<string>('mcp_launch_path').catch(() => null)
}

/** 창을 맨 앞으로. 트레이에 숨어 있었어도 나온다. */
export async function summonWindow(): Promise<void> {
  if (!isTauri()) return
  await call('mcp_summon')
}

/** Rust 가 도구 호출을 넘겨줄 때 쓰는 이름. mcp_host.rs 의 CALL_EVENT 와 같아야 한다. */
export const MCP_CALL_EVENT = 'mcp://call'

export interface McpCall {
  callId: number
  tool: string
  args: unknown
}
