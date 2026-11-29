//! AI 연결(MCP) — 앱 쪽 문.
//!
//! AI 앱이 띄운 중계(`mcp_bridge`, `memojjang.exe mcp`)는 따로 떠 있는 프로세스라 앱의 메모리에 손댈 수 없다.
//! 그렇다고 중계가 캔버스 파일을 직접 고치게 두면 안 된다 — 앱은 보고 있는 캔버스를 메모리에
//! 들고 있다가 바뀔 때마다 파일을 통째로 다시 쓰므로, 바깥에서 고친 내용은 화면에 나오지도 않고
//! 다음 자동 저장 때 지워진다. 그래서 앱이 이 컴퓨터 안에서만 닿는 통로(127.0.0.1)를 열어 두고,
//! 들어온 호출을 프론트에 넘겨 사람이 고칠 때와 같은 길로 처리하게 한다.
//!
//! 통로를 열 때마다 새 토큰을 짓고 앱 데이터 폴더의 `mcp.json` 에 적는다. 그 폴더는 이 사용자만
//! 읽을 수 있다. 토큰을 모르는 손님(다른 프로그램, 주소를 찔러 보는 웹 페이지)은 첫 줄에서 끊긴다.
//!
//! 주고받는 것은 JSON 한 줄에 하나:
//!   중계 → 앱  `{"token": "..."}`            앱 → 중계  `{"ok": true}`
//!   중계 → 앱  `{"id": 1, "tool": "...", "args": {...}}`
//!   앱 → 중계  `{"id": 1, "ok": true, "result": {...}}` 또는 `{"id": 1, "ok": false, "error": "..."}`

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// 프론트가 듣는 이름. 받은 쪽은 `mcp_reply` 로 답한다.
pub const CALL_EVENT: &str = "mcp://call";

/// 중계가 읽는 파일 이름. 앱 데이터 폴더 안에 있다.
pub const ENDPOINT_FILE: &str = "mcp.json";

/// 프론트가 이 안에 답하지 않으면 실패로 돌려준다. 그림을 줄이는 일이 제일 오래 걸려도 몇 초다.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// 늦었다고 일을 거두지는 못한다 — 앞 호출을 기다리던 것이 이제 막 돌고 있을 수 있다.
/// 그대로 다시 부르면 노트가 두 번 생기므로, 먼저 확인하라고 말해 준다.
pub const LATE_MESSAGE: &str =
    "Memojjang did not answer in time. The change may still have gone through, so check (for example with read_notes) before trying again.";

/// 첫 줄(토큰)은 이 안에, 이 길이 안으로 와야 한다. 토큰을 모르는 손님에게 기다려 줄 이유가 없다.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const HANDSHAKE_LIMIT: u64 = 4096;

struct Running {
    addr: SocketAddr,
    file: PathBuf,
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

/// 문을 열고 닫을 때마다 하나씩 올라간다. 닫은 뒤에도 남아 있는 스레드는 자기가 받은 값과
/// 지금 값이 다른 것을 보고 스스로 물러난다.
static GENERATION: AtomicU64 = AtomicU64::new(0);

static NEXT_CALL: AtomicU64 = AtomicU64::new(1);

enum Reply {
    Ok(Value),
    Err(String),
}

/// 프론트의 답을 기다리는 호출들.
static PENDING: LazyLock<Mutex<HashMap<u64, mpsc::Sender<Reply>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Deserialize)]
struct Request {
    #[serde(default)]
    id: Value,
    tool: String,
    #[serde(default)]
    args: Value,
}

/// 설정 화면에서 AI 연결을 켜고 끈다. 읽기만인지 읽고 쓰기인지는 프론트가 가린다 —
/// 여기는 문을 열지 말지만 안다.
#[tauri::command]
pub fn set_mcp_enabled<R: Runtime>(app: AppHandle<R>, enabled: bool) -> Result<(), String> {
    if enabled {
        start(&app)
    } else {
        stop();
        Ok(())
    }
}

/// 프론트가 도구 하나를 마치고 답을 돌려준다.
#[tauri::command]
pub fn mcp_reply(call_id: u64, ok: bool, result: Option<Value>, error: Option<String>) {
    let sender = PENDING.lock().ok().and_then(|mut map| map.remove(&call_id));
    if let Some(sender) = sender {
        let reply = if ok {
            Reply::Ok(result.unwrap_or(Value::Null))
        } else {
            Reply::Err(error.unwrap_or_default())
        };
        let _ = sender.send(reply);
    }
}

/// 이 실행 파일의 자리. 설정 화면이 AI 앱에 등록할 명령을 보여 줄 때 쓴다.
#[tauri::command]
pub fn mcp_launch_path() -> Result<String, String> {
    std::env::current_exe()
        .map(|path| path.display().to_string())
        .map_err(|err| format!("실행 파일 자리를 알 수 없습니다: {err}"))
}

/// AI 가 "보여 줘" 했을 때 창을 앞으로 데려온다. 트레이에 숨어 있었어도 나온다.
#[tauri::command]
pub fn mcp_summon<R: Runtime>(app: AppHandle<R>) {
    #[cfg(desktop)]
    crate::hotkey::summon(&app);
    #[cfg(not(desktop))]
    let _ = app;
}

fn start<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let mut running = RUNNING.lock().map_err(|_| "AI 연결 상태가 잠겨 있습니다".to_string())?;
    if running.is_some() {
        return Ok(());
    }

    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("앱 데이터 폴더를 찾지 못했습니다: {err}"))?;
    std::fs::create_dir_all(&dir).map_err(|err| format!("{} — {err}", dir.display()))?;

    // 포트는 운영체제에 맡긴다. 정해 두면 다른 프로그램과 부딪힐 때 손쓸 길이 없다.
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|err| format!("AI 연결 통로를 열지 못했습니다: {err}"))?;
    let addr = listener
        .local_addr()
        .map_err(|err| format!("AI 연결 통로를 열지 못했습니다: {err}"))?;

    let token = new_token()?;
    let file = dir.join(ENDPOINT_FILE);
    write_endpoint(&file, addr.port(), &token)?;

    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = app.clone();
    std::thread::Builder::new()
        .name("mcp-host".into())
        .spawn(move || accept_loop(handle, listener, token, generation))
        .map_err(|err| format!("AI 연결 스레드를 띄우지 못했습니다: {err}"))?;

    *running = Some(Running { addr, file });
    Ok(())
}

/// 문을 닫는다. 앱을 끌 때도 부른다 — `mcp.json` 이 남아 있으면 중계가 없는 문을 두드린다.
pub fn stop() {
    let Some(running) = RUNNING.lock().ok().and_then(|mut slot| slot.take()) else {
        return;
    };
    GENERATION.fetch_add(1, Ordering::SeqCst);
    let _ = std::fs::remove_file(&running.file);
    // accept 에서 잠들어 있는 스레드를 한 번 두드려 깨운다. 깨어나면 세대가 바뀐 것을 보고 끝난다.
    let _ = TcpStream::connect_timeout(&running.addr, Duration::from_millis(500));
}

fn accept_loop<R: Runtime>(app: AppHandle<R>, listener: TcpListener, token: String, generation: u64) {
    for stream in listener.incoming() {
        if GENERATION.load(Ordering::SeqCst) != generation {
            break;
        }
        let Ok(stream) = stream else {
            continue;
        };
        let app = app.clone();
        let token = token.clone();
        let _ = std::thread::Builder::new()
            .name("mcp-conn".into())
            .spawn(move || {
                if let Err(err) = serve(app, stream, &token, generation) {
                    eprintln!("[mcp] 연결이 끊겼습니다: {err}");
                }
            });
    }
}

fn serve<R: Runtime>(
    app: AppHandle<R>,
    stream: TcpStream,
    token: &str,
    generation: u64,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT))?;
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);

    let mut first = String::new();
    reader.by_ref().take(HANDSHAKE_LIMIT).read_line(&mut first)?;
    let hello: Value = serde_json::from_str(first.trim()).unwrap_or(Value::Null);
    if hello.get("token").and_then(Value::as_str) != Some(token) {
        send(&mut writer, &json!({ "ok": false, "error": "bad token" }))?;
        return Ok(());
    }
    send(&mut writer, &json!({ "ok": true }))?;

    // 토큰이 맞으면 오래 붙어 있어도 된다. 도구 하나가 언제 올지는 AI 만 안다.
    reader.get_ref().set_read_timeout(None)?;

    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        let text = line.trim();
        if text.is_empty() {
            continue;
        }

        let request: Request = match serde_json::from_str(text) {
            Ok(request) => request,
            Err(err) => {
                let error = format!("bad request: {err}");
                send(&mut writer, &json!({ "id": Value::Null, "ok": false, "error": error }))?;
                continue;
            }
        };

        let reply = if GENERATION.load(Ordering::SeqCst) != generation {
            Reply::Err("Memojjang's AI connection was just turned off.".into())
        } else {
            dispatch(&app, &request)
        };

        let message = match reply {
            Reply::Ok(result) => json!({ "id": request.id, "ok": true, "result": result }),
            Reply::Err(error) => json!({ "id": request.id, "ok": false, "error": error }),
        };
        send(&mut writer, &message)?;
    }
}

/// 프론트에 넘기고 답을 기다린다.
fn dispatch<R: Runtime>(app: &AppHandle<R>, request: &Request) -> Reply {
    let call_id = NEXT_CALL.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = mpsc::channel();
    if let Ok(mut pending) = PENDING.lock() {
        pending.insert(call_id, sender);
    }

    let payload = json!({ "callId": call_id, "tool": request.tool, "args": request.args });
    let reply = match app.emit(CALL_EVENT, payload) {
        Err(err) => Reply::Err(format!("Could not reach the Memojjang window: {err}")),
        Ok(()) => receiver
            .recv_timeout(CALL_TIMEOUT)
            .unwrap_or_else(|_| Reply::Err(LATE_MESSAGE.into())),
    };

    if let Ok(mut pending) = PENDING.lock() {
        pending.remove(&call_id);
    }
    reply
}

fn send(writer: &mut TcpStream, message: &Value) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(message)?;
    line.push(b'\n');
    writer.write_all(&line)?;
    writer.flush()
}

fn new_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|err| format!("토큰을 짓지 못했습니다: {err}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// 반쯤 쓴 파일을 중계가 읽지 않도록 옆에 쓴 다음 바꿔 끼운다.
fn write_endpoint(file: &Path, port: u16, token: &str) -> Result<(), String> {
    let contents = json!({ "port": port, "token": token, "pid": std::process::id() });
    let temp = file.with_extension("json.tmp");
    std::fs::write(&temp, contents.to_string()).map_err(|err| format!("{} — {err}", temp.display()))?;
    std::fs::rename(&temp, file).map_err(|err| format!("{} — {err}", file.display()))
}
