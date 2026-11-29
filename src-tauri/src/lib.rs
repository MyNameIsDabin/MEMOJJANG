#[cfg(desktop)]
mod autostart;
#[cfg(desktop)]
mod capture;
#[cfg(desktop)]
mod clipboard_rich;
mod clipboard_watch;
mod files;
#[cfg(desktop)]
mod hotkey;
#[cfg(desktop)]
mod mcp_bridge;
mod mcp_host;
mod net;
#[cfg(desktop)]
mod tray;

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Manager, WindowEvent};

/// 닫기 버튼의 뜻 — 참이면 숨기기, 거짓이면 진짜 종료.
/// 설정 화면에서 바꾸며, 기본값은 settingsStore 의 minimizeToTray 와 맞춰 둔다.
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(true);

#[tauri::command]
fn set_close_to_tray(enabled: bool) {
    CLOSE_TO_TRAY.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
fn set_clipboard_watch(enabled: bool) {
    #[cfg(desktop)]
    clipboard_watch::set_enabled(enabled);
    #[cfg(not(desktop))]
    let _ = enabled;
}

/// `accelerator` 가 없으면 전역 단축키를 끈다.
/// 실패 이유는 그대로 프론트로 올려 사용자에게 보여 준다 — 대개 다른 앱과 겹친 경우다.
#[tauri::command]
fn set_global_hotkey(_app: tauri::AppHandle, accelerator: Option<String>) -> Result<(), String> {
    #[cfg(desktop)]
    return hotkey::apply(&_app, accelerator.as_deref());
    #[cfg(not(desktop))]
    {
        let _ = accelerator;
        Ok(())
    }
}

/// 캡처 단축키. `accelerator` 가 없으면 끈다.
#[tauri::command]
fn set_capture_hotkey(_app: tauri::AppHandle, accelerator: Option<String>) -> Result<(), String> {
    #[cfg(desktop)]
    return hotkey::apply_capture(&_app, accelerator.as_deref());
    #[cfg(not(desktop))]
    {
        let _ = accelerator;
        Ok(())
    }
}

/// 로그인할 때 함께 뜨는가. 정본은 레지스트리라 매번 거기에 물어본다.
#[tauri::command]
fn get_autostart() -> bool {
    #[cfg(desktop)]
    return autostart::enabled();
    #[cfg(not(desktop))]
    false
}

#[tauri::command]
fn set_autostart(_enabled: bool) -> Result<(), String> {
    #[cfg(desktop)]
    return autostart::set(_enabled);
    #[cfg(not(desktop))]
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();

    /* AI 앱이 `mcp` 인자로 띄운 것이면 창 없이 중계로만 돈다(mcp_bridge.rs).
       식별자와 판 번호는 설정에서 그대로 가져온다 — 앱 데이터 폴더가 식별자로 정해지므로,
       식별자를 바꾼 빌드에서도 중계와 앱이 같은 폴더를 보게 된다. */
    #[cfg(desktop)]
    if mcp_bridge::requested() {
        let identifier = context.config().identifier.clone();
        let version = context.config().version.clone().unwrap_or_default();
        std::process::exit(mcp_bridge::run(&identifier, &version));
    }

    let builder = tauri::Builder::default();

    // 맨 먼저 걸어야 한다. 두 번째로 뜬 쪽이 다른 플러그인을 띄우기 전에 물러나야 하기 때문이다.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        // 사용자가 다시 실행했으면 이미 떠 있는 창을 불러 준다. 중계가 트레이로 띄우려던 것이면 가만히 둔다.
        if !args.iter().any(|arg| arg == autostart::TRAY_ARG) {
            hotkey::summon(app);
        }
    }));

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|_app| {
            #[cfg(desktop)]
            {
                _app.handle()
                    .plugin(tauri_plugin_global_shortcut::Builder::new().build())?;
                _app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                _app.handle().plugin(tauri_plugin_process::init())?;
                tray::init(_app.handle())?;
                clipboard_watch::spawn(_app.handle().clone());
                // 설정을 읽은 프론트가 곧 정확한 값으로 다시 걸어 준다.
                // 그 전까지의 짧은 순간에도 기본 단축키는 살아 있도록 여기서 미리 건다.
                if let Err(err) = hotkey::apply(_app.handle(), Some(hotkey::DEFAULT_ACCELERATOR)) {
                    eprintln!("[hotkey] {err}");
                }
                if let Err(err) =
                    hotkey::apply_capture(_app.handle(), Some(hotkey::DEFAULT_CAPTURE_ACCELERATOR))
                {
                    eprintln!("[hotkey] {err}");
                }

                /* 창은 설정에서 숨겨 둔 채로 만들어진다(tauri.conf.json 의 visible: false).
                   흰 화면이 한 번 번쩍이는 것을 막으려는 것인데, 자동 시작으로 켜진 경우에는
                   아예 띄우지 않고 트레이에만 남기는 데에도 그대로 쓴다. */
                if !autostart::started_for_tray() {
                    if let Some(window) = _app.get_webview_window("main") {
                        let _ = window.show();
                    }
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if CLOSE_TO_TRAY.load(Ordering::Relaxed) {
                    // 종료를 막고 숨기기만 한다. 트레이 메뉴의 "종료" 로 완전히 끌 수 있다.
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            // 전역 단축키가 "숨길지 불러낼지" 판단하는 근거가 된다.
            #[cfg(desktop)]
            WindowEvent::Focused(focused) => hotkey::note_focus_changed(*focused),
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            set_close_to_tray,
            set_clipboard_watch,
            clipboard_rich::copy_image_rich,
            set_global_hotkey,
            set_capture_hotkey,
            get_autostart,
            set_autostart,
            files::read_text_file,
            files::write_text_file,
            files::read_binary_file,
            files::write_binary_file,
            files::delete_file,
            files::file_exists,
            files::list_dir,
            files::rename_path,
            files::reveal_in_explorer,
            net::download_image,
            capture::begin_capture,
            capture::expand_capture,
            capture::crop_capture,
            capture::end_capture,
            mcp_host::set_mcp_enabled,
            mcp_host::mcp_reply,
            mcp_host::mcp_launch_path,
            mcp_host::mcp_summon
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|_app, event| {
            // 문 번호를 남겨 두면 중계가 이미 없는 앱을 두드리다 늦어진다.
            if let tauri::RunEvent::Exit = event {
                mcp_host::stop();
            }
        });
}
