use keytap::{EventKind, Tap};
#[cfg(target_os = "macos")]
use std::ffi::c_void;
#[cfg(target_os = "macos")]
use std::ptr;
use std::process::Command;
use std::sync::Mutex;
use std::collections::HashMap;
use std::time::Duration; // macOS/Windows 的 start_refresh_loop 都用它 sleep 光标轮询
use tauri::menu::CheckMenuItem;
use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use serde::{Deserialize, Serialize};
use tauri::command;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, LogicalSize, Manager, Size, WebviewWindow};

// macOS 专属：NSPanel 相关
#[cfg(target_os = "macos")]
use tauri_nspanel::{tauri_panel, PanelLevel, StyleMask, WebviewWindowExt};

struct AppWindow(Mutex<Option<WebviewWindow>>);
struct PanelExpanded(Mutex<bool>);
/// Payload menu radial terakhir. Frontend menu bisa memuat lebih lambat dari
/// event pertama, jadi payload disimpan agar bisa diambil saat siap.
struct RadialPayload(Mutex<Option<serde_json::Value>>);

/// 小猫在窗口内的命中矩形（逻辑像素，相对窗口左上角）。
/// 由前端每 ~100ms 上报（canvas 非透明像素包围盒 → 屏幕坐标映射）。
/// 用于"点击穿透"：光标落在猫上 → 关闭穿透（可交互）；否则 → 开启穿透
/// （窗口透明区域不拦截鼠标，下层应用可正常点击）。
struct CatHitbox(Mutex<Option<(f64, f64, f64, f64)>>);

/// 是否正在拖拽窗口：拖拽期间光标可能瞬时划过透明区，必须保持可交互。
/// 前端 pointerdown 置 true，pointerup/pointercancel 置 false。
struct WindowDragging(Mutex<bool>);

/// 当前是否处于"点击穿透"（set_ignore_cursor_events(true)）状态。
/// 避免每帧重复切换（切一次会重建 WebView 鼠标跟踪）。
struct CursorPassThrough(Mutex<bool>);

/// 「窗口置顶」开关状态。右键菜单与 Tray 菜单共享同一份状态。
struct AlwaysOnTop(Mutex<bool>);

/// Tray 菜单里 id="pin" 的勾选项引用，便于勾选状态同步。
struct TrayPinItem(Mutex<Option<CheckMenuItem<tauri::Wry>>>);

/// 开机自启开关状态。
struct StartupEnabled(Mutex<bool>);

/// Area input yang sedang aktif di jendela kucing: "cat" (hanya badan kucing)
/// atau "full" (seluruh jendela, saat dialog/pomodoro terbuka).
struct PetInputMode(Mutex<String>);

/// Pergeseran kucing di dalam jendela (CSS px). x positif = ke kanan,
/// y positif = ke atas. Dipakai agar kucing bisa menempel ke tepi layar
/// meskipun KWin menahan jendela tetap di dalam work area.
struct PetOffset(Mutex<(f64, f64)>);

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
// 窗口固定尺寸 260×305：启动后永不 resize/移动（避免 WKWebView 重排导致猫闪烁）。
// 宽度 = 名字输入框 258px 左右各多 1px；高度 = 金色输入框底部 290px + 15px 间距。
// 布局：顶部 0~96px 气泡区；猫固定在 96~224px（水平居中）；
// 猫下方 224~305px 为番茄钟倒计时/按钮、名字输入框区域。
const WINDOW_WIDTH: f64 = 260.0;
const WINDOW_HEIGHT: f64 = 305.0;
/// Jarak badan kucing dari tepi bawah jendela. Semua elemen yang menempel
/// pada kucing memakai jangkar bawah ini agar jendela bisa meninggi ke atas
/// (untuk notifikasi panjang) tanpa menggeser kucing di layar.
const CAT_BOTTOM_PX: f64 = 81.0;
const CAT_SIZE_PX: f64 = 128.0;
const MAX_PET_WINDOW_HEIGHT: f64 = 620.0;
const SETTINGS_WIDTH: f64 = 540.0;
const SETTINGS_HEIGHT: f64 = 660.0;

/// Konfigurasi yang bisa diubah dari panel pengaturan. Disimpan sebagai JSON
/// di ~/.config/comnyang/settings.json supaya bertahan dan bisa dibaca Rust
/// (autostart, ukuran input kucing, selalu di atas).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
struct AppSettings {
    scale: f64,
    notification_sec: u64,
    urgent_sec: u64,
    water_interval_min: u64,
    water_amount_ml: u64,
    water_goal_ml: u64,
    water_start_hour: u64,
    water_end_hour: u64,
    stretch_interval_min: u64,
    always_on_top: bool,
    sound_enabled: bool,
    lyrics_enabled: bool,
    notifications_enabled: bool,
    quotes_enabled: bool,
    autostart: bool,
    /// Jeda (detik) mengetik cepat sebelum kucing benar-benar marah.
    anger_delay_sec: f64,
    /// Nama panggilan kucing (ditampilkan di header panel pengaturan).
    cat_name: String,
    /// ID breed aktif; harus salah satu dari CAT_BREEDS di frontend.
    cat_breed: String,
    /// Suara notifikasi: meow | meow-alert | purring | slap | none | custom.
    notification_sound: String,
    /// Tampilkan persentase + animasi saat volume/kecerahan berubah.
    system_level_enabled: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            scale: 1.0,
            notification_sec: 8,
            urgent_sec: 12,
            water_interval_min: 45,
            water_amount_ml: 200,
            water_goal_ml: 2000,
            water_start_hour: 8,
            water_end_hour: 23,
            stretch_interval_min: 60,
            always_on_top: true,
            sound_enabled: true,
            lyrics_enabled: true,
            notifications_enabled: true,
            quotes_enabled: true,
            autostart: false,
            anger_delay_sec: 1.5,
            cat_name: String::new(),
            // Kosong = belum pernah dipilih dari panel; frontend memakai
            // ras yang tersimpan di localStorage agar pilihan lama tidak hilang.
            cat_breed: String::new(),
            notification_sound: "meow".to_string(),
            system_level_enabled: true,
        }
    }
}

impl AppSettings {
    fn normalize(&mut self) {
        self.scale = self.scale.clamp(0.5, 1.5);
        self.anger_delay_sec = self.anger_delay_sec.clamp(0.0, 10.0);
        self.cat_name = self
            .cat_name
            .trim()
            .chars()
            .take(20)
            .collect::<String>();
        self.cat_breed = self
            .cat_breed
            .trim()
            .to_lowercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .take(32)
            .collect();
        let sound = self.notification_sound.trim().to_lowercase();
        self.notification_sound = match sound.as_str() {
            "meow-alert" => "meow-alert",
            "purring" => "purring",
            "slap" => "slap",
            "none" => "none",
            "custom" => "custom",
            _ => "meow",
        }
        .to_string();
        self.notification_sec = self.notification_sec.clamp(3, 60);
        self.urgent_sec = self.urgent_sec.clamp(3, 120);
        self.water_interval_min = self.water_interval_min.clamp(1, 240);
        self.water_amount_ml = self.water_amount_ml.clamp(50, 2000);
        self.water_goal_ml = self.water_goal_ml.clamp(250, 10000);
        self.water_start_hour = self.water_start_hour.min(23);
        self.water_end_hour = self.water_end_hour.clamp(1, 24);
        if self.water_end_hour <= self.water_start_hour {
            self.water_end_hour = (self.water_start_hour + 1).min(24);
        }
        self.stretch_interval_min = self.stretch_interval_min.clamp(5, 480);
    }
}

fn settings_path() -> std::path::PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    std::path::PathBuf::from(home).join(".config/comnyang/settings.json")
}

fn load_settings() -> AppSettings {
    let mut settings = std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<AppSettings>(&raw).ok())
        .unwrap_or_default();
    settings.normalize();
    settings
}

fn save_settings_file(settings: &AppSettings) -> Result<(), String> {
    let path = settings_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("Gagal membuat folder pengaturan: {e}"))?;
    }
    let raw = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("Gagal menyimpan pengaturan: {e}"))?;
    std::fs::write(&path, raw).map_err(|e| format!("Gagal menulis pengaturan: {e}"))
}

// macOS LaunchAgent 文件名：com.comnyang.app.plist（仅 macOS 用）
#[cfg(target_os = "macos")]
const LAUNCH_AGENT_LABEL: &str = "com.comnyang.app";
#[cfg(target_os = "macos")]
const LAUNCH_AGENT_FILENAME: &str = "com.comnyang.app.plist";

#[cfg(target_os = "macos")]
tauri_panel! {
    panel!(BasicPanel {
        config: {
            can_become_key_window: true,
            is_floating_panel: true
        }
    })
}

#[cfg(target_os = "macos")]
#[repr(C)]
struct CursorPoint {
    x: f64,
    y: f64,
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventCreate(source: *const c_void) -> *const c_void;
    fn CGEventGetLocation(event: *const c_void) -> CursorPoint;
    // 查询鼠标指定按键当前是否按下（stateID=0 组合会话状态，button=0 左键）。
    fn CGEventSourceButtonState(stateID: u32, button: u32) -> bool;
}

#[cfg(target_os = "macos")]
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: *const c_void);
}

#[cfg(target_os = "macos")]
fn make_panel_float_on_top(window: &tauri::WebviewWindow) {
    use objc2::msg_send;
    use objc2::runtime::NSObject;

    let panel = match window.to_panel::<BasicPanel>() {
        Ok(p) => p,
        Err(_) => return,
    };

    panel.set_level(PanelLevel::Floating.value());
    panel.set_style_mask(StyleMask::empty().nonactivating_panel().into());

    if let Ok(ptr) = window.ns_window() {
        let ns_window: *mut NSObject = ptr as *mut NSObject;
        if !ns_window.is_null() {
            let flags: u64 = 1 | 16 | 256 | 1024;
            unsafe {
                let _: () = msg_send![ns_window, setCollectionBehavior: flags];
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn start_refresh_loop(app_handle: tauri::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        let mut refresh_counter = 0u8;
        loop {
            // ~60fps（16ms）：果冻拖拽需要平滑的光标速度流。
            std::thread::sleep(Duration::from_millis(16));
            refresh_counter = refresh_counter.wrapping_add(1);
            let h = app_handle.clone();
            let _ = app_handle.run_on_main_thread(move || {
                if let Some(window) = h.get_webview_window("main") {
                    if refresh_counter % 125 == 0 {
                        // 每 ~2s 重申置顶，防止被其他窗口抢层级。
                        make_panel_float_on_top(&window);
                    }

                    let event = unsafe { CGEventCreate(ptr::null()) };
                    if event.is_null() {
                        return;
                    }
                    let cursor = unsafe { CGEventGetLocation(event) };
                    unsafe { CFRelease(event) };

                    // 点击穿透：光标不在猫上 → 窗口透明区让鼠标穿透到下层应用。
                    update_cursor_passthrough(&window, cursor.x, cursor.y);

                    // 左键按下状态：拖动窗口时 WebView 收不到 pointerup，
                    // 前端靠这里同步「是否仍在拖拽」。
                    let left_down = unsafe { CGEventSourceButtonState(0, 0) };

                    if let (Ok(position), Ok(size)) = (window.outer_position(), window.outer_size())
                    {
                        let center_x = position.x as f64 + size.width as f64 / 2.0;
                        let center_y = position.y as f64 + size.height as f64 / 2.0;
                        let _ = h.emit(
                            "cursor-position",
                            serde_json::json!({
                                "x": cursor.x,
                                "y": cursor.y,
                                "dx": cursor.x - center_x,
                                "dy": cursor.y - center_y,
                                "down": left_down
                            }),
                        );
                    }
                }
            });
        }
    });
}

// ============================================================
// 点击穿透（click-through）：窗口透明区域不拦截鼠标
// ============================================================
// 原理：前端每 ~100ms 上报「猫在窗口内的命中矩形」（canvas 非透明像素包围盒，
// CSS 逻辑像素）；本函数每 16ms（光标轮询线程主线程闭包）判断光标是否落在该
// 矩形内，动态切换 set_ignore_cursor_events：
//   - 光标在猫上 或 正在拖拽（左键按下）→ 关闭穿透（ignore=false），可交互；
//   - 光标落在透明区 → 开启穿透（ignore=true），鼠标点击直接穿透到下层应用。
// 为什么不能在 JS 里做：穿透开启时 WebView 收不到任何鼠标事件，只能由 Rust 侧
// 独立轮询光标来判定。
#[allow(dead_code)]
fn update_cursor_passthrough(window: &tauri::WebviewWindow, screen_x: f64, screen_y: f64) {
    let app_handle = window.app_handle();
    let dragging = *app_handle.state::<WindowDragging>().0.lock().unwrap();
    let hitbox = *app_handle.state::<CatHitbox>().0.lock().unwrap();

    let current_ignore = *app_handle.state::<CursorPassThrough>().0.lock().unwrap();

    // 坐标约定：screen_x/screen_y 为「屏幕逻辑像素」；hitbox 由前端用
    // outerPosition（物理）÷ scale_factor + getBoundingClientRect（逻辑）换算成
    // 屏幕逻辑坐标上报。两者同基准，直接比较即可，避免窗口原点/DPI 换算偏差。
    let inside = if dragging || left_button_down() {
        // 拖拽中或左键按下：保持可交互（即使瞬时划过透明区也不穿透）
        true
    } else if let Some((hx, hy, hw, hh)) = hitbox {
        screen_x >= hx
            && screen_x < hx + hw
            && screen_y >= hy
            && screen_y < hy + hh
    } else {
        true // hitbox 还没上报（启动瞬间）→ 保持可交互，避免刚启动就点不动
    };

    let want_ignore = !inside;
    if want_ignore != current_ignore {
        let _ = window.set_ignore_cursor_events(want_ignore);
        *app_handle.state::<CursorPassThrough>().0.lock().unwrap() = want_ignore;
    }
}

// 左键是否正在按下（macOS/Windows 各自实现，见 start_refresh_loop）。
#[cfg(target_os = "macos")]
fn left_button_down() -> bool {
    unsafe { CGEventSourceButtonState(0, 0) }
}
#[cfg(windows)]
fn left_button_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    (unsafe { GetAsyncKeyState(0x01) } & i16::MIN) != 0
}
#[cfg(target_os = "linux")]
static LEFT_BUTTON_DOWN: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "linux")]
fn left_button_down() -> bool {
    LEFT_BUTTON_DOWN.load(std::sync::atomic::Ordering::Relaxed)
}
#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
fn left_button_down() -> bool {
    false
}

// Linux/X11: X11 windows can be positioned freely, unlike native Wayland
// surfaces. Run the app with GDK_BACKEND=x11 so it becomes an XWayland client;
// KWin forwards pointer motion to XWayland even when the cursor is over a
// native Wayland window, so XQueryPointer still returns the real cursor.
#[cfg(target_os = "linux")]
fn make_panel_float_on_top(window: &tauri::WebviewWindow) {
    let _ = window.set_always_on_top(true);
}

#[cfg(target_os = "linux")]
fn start_refresh_loop(app_handle: tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    use x11_dl::xlib;

    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));

        let xlib = match xlib::Xlib::open() {
            Ok(x) => x,
            Err(err) => {
                eprintln!("Comnyang: cannot load libX11 for cursor tracking: {err}");
                return;
            }
        };
        let display = unsafe { (xlib.XOpenDisplay)(std::ptr::null()) };
        if display.is_null() {
            eprintln!("Comnyang: cannot open X display for cursor tracking");
            return;
        }
        let root = unsafe { (xlib.XDefaultRootWindow)(display) };

        // Only wake the webview when the pointer actually moves (or shortly
        // after it stops, so the eyes can settle). A stationary cursor costs
        // almost nothing instead of 30 wakeups per second.
        let mut last_x: std::os::raw::c_int = -1;
        let mut last_y: std::os::raw::c_int = -1;
        let mut last_down = false;
        let mut last_move = std::time::Instant::now() - Duration::from_secs(10);
        let mut idle_ticks: u32 = 0;
        loop {
            // Poll fast even while idle: a click can arrive immediately after
            // the pointer enters the cat, and the window must stop being
            // click-through before that click is delivered.
            std::thread::sleep(Duration::from_millis(33));

            let mut root_ret: xlib::Window = 0;
            let mut child_ret: xlib::Window = 0;
            let mut root_x: std::os::raw::c_int = 0;
            let mut root_y: std::os::raw::c_int = 0;
            let mut win_x: std::os::raw::c_int = 0;
            let mut win_y: std::os::raw::c_int = 0;
            let mut mask: std::os::raw::c_uint = 0;

            let ok = unsafe {
                (xlib.XQueryPointer)(
                    display,
                    root,
                    &mut root_ret,
                    &mut child_ret,
                    &mut root_x,
                    &mut root_y,
                    &mut win_x,
                    &mut win_y,
                    &mut mask,
                )
            };
            if ok == 0 {
                continue;
            }

            // Button1Mask (1 << 8) tells us whether the left mouse button is
            // held, so dragging keeps the window interactive.
            let left_down = (mask & (1 << 8)) != 0;
            LEFT_BUTTON_DOWN.store(left_down, Ordering::Relaxed);

            let moved = root_x != last_x || root_y != last_y;
            let down_changed = left_down != last_down;
            if moved {
                last_x = root_x;
                last_y = root_y;
                last_move = std::time::Instant::now();
            }
            last_down = left_down;

            let emit_cursor = moved || down_changed || last_move.elapsed() < Duration::from_millis(3000);
            // Re-assert always-on-top about every 2 seconds, even while idle.
            let reassert_top = idle_ticks % 60 == 0;
            idle_ticks = idle_ticks.wrapping_add(1);

            let x = root_x as f64;
            let y = root_y as f64;

            // Click-through is now a *static* X11 input shape around the cat
            // (see apply_pet_input_shape). It never flips based on cursor
            // polling, so a fast click can no longer race the 33 ms poll and
            // fall through to the desktop. This thread only feeds cursor
            // positions for eye/body animation and re-asserts always-on-top.
            if !emit_cursor && !reassert_top {
                continue;
            }

            let h = app_handle.clone();
            let _ = app_handle.run_on_main_thread(move || {
                if let Some(window) = h.get_webview_window("main") {
                    if reassert_top {
                        make_panel_float_on_top(&window);
                        // KWin can recreate the backing window after a
                        // workspace/scale change; re-apply the input shape.
                        let mode = h.state::<PetInputMode>().0.lock().unwrap().clone();
                        let scale = load_settings().scale;
                        apply_pet_input_shape(&window, &mode, scale);
                    }

                    if emit_cursor {
                        if let (Ok(position), Ok(size)) =
                            (window.outer_position(), window.outer_size())
                        {
                            let center_x = position.x as f64 + size.width as f64 / 2.0;
                            let center_y = position.y as f64 + size.height as f64 / 2.0;
                            let _ = h.emit(
                                "cursor-position",
                                serde_json::json!({
                                    "x": x,
                                    "y": y,
                                    "dx": x - center_x,
                                    "dy": y - center_y,
                                    "down": left_down
                                }),
                            );
                        }
                    }
                }
            });
        }
    });
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
fn start_refresh_loop(_app_handle: tauri::AppHandle) {}

// ========== Windows 光标轮询（驱动眼睛转动 + 身体形变） ==========
// macOS 用 CoreGraphics 每 16ms 读一次光标并 emit "cursor-position"；
// Windows 用 GetCursorPos + GetAsyncKeyState 实现同样的 cursor-position 事件流，
// 否则前端 handleCursorPosition 收不到事件 → 眼睛不转、身体不动。
#[cfg(windows)]
fn start_refresh_loop(app_handle: tauri::AppHandle) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;

    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        loop {
            // ~60fps（16ms）：与 macOS 版一致，给果冻拖拽平滑的光标速度流。
            std::thread::sleep(Duration::from_millis(16));
            let h = app_handle.clone();
            let _ = app_handle.run_on_main_thread(move || {
                if let Some(window) = h.get_webview_window("main") {
                    // 读取屏幕光标位置（物理像素）
                    let mut point = POINT { x: 0, y: 0 };
                    let ok = unsafe { GetCursorPos(&mut point) };
                    if ok == 0 {
                        return;
                    }
                    // 点击穿透：光标不在猫上 → 窗口透明区让鼠标穿透到下层应用。
                    // GetCursorPos 返回物理像素，统一换算成屏幕逻辑像素再判定。
                    let cscale = window.scale_factor().unwrap_or(1.0);
                    update_cursor_passthrough(&window, point.x as f64 / cscale, point.y as f64 / cscale);

                    // 左键是否按下（VK_LBUTTON = 0x01）：拖动时同步"仍在拖拽"。
                    // GetAsyncKeyState 返回 i16，用 i16::MIN（=-32768，即 0x8000 高位）
                    // 检测最高位是否为 1（键被按下）；0x8000i16 字面量会溢出，不能用。
                    let left_down = (unsafe { GetAsyncKeyState(0x01) } & i16::MIN) != 0;

                    if let (Ok(position), Ok(size)) = (window.outer_position(), window.outer_size())
                    {
                        let center_x = position.x as f64 + size.width as f64 / 2.0;
                        let center_y = position.y as f64 + size.height as f64 / 2.0;
                        let _ = h.emit(
                            "cursor-position",
                            serde_json::json!({
                                "x": point.x as f64,
                                "y": point.y as f64,
                                "dx": point.x as f64 - center_x,
                                "dy": point.y as f64 - center_y,
                                "down": left_down
                            }),
                        );
                    }
                }
            });
        }
    });
}

// ============================================================
// 开机自启（macOS LaunchAgent）
// ============================================================

#[cfg(target_os = "macos")]
fn launch_agent_path() -> std::path::PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    std::path::PathBuf::from(home)
        .join("Library")
        .join("LaunchAgents")
        .join(LAUNCH_AGENT_FILENAME)
}

#[cfg(target_os = "macos")]
fn current_exe_path() -> String {
    std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn write_launch_agent(enabled: bool) -> std::io::Result<()> {
    let plist_path = launch_agent_path();
    let dir = plist_path.parent().unwrap();
    std::fs::create_dir_all(dir)?;

    if !enabled {
        if plist_path.exists() {
            std::fs::remove_file(&plist_path)?;
        }
        // 清理 launchctl 注册
        let _ = std::process::Command::new("launchctl")
            .args(["remove", LAUNCH_AGENT_LABEL])
            .output();
        return Ok(());
    }

    let exe = current_exe_path();
    if exe.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "cannot resolve current executable path",
        ));
    }

    let plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{label}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{exe}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
</dict>
</plist>
"#,
        label = LAUNCH_AGENT_LABEL,
        exe = exe
    );

    std::fs::write(&plist_path, plist)?;

    // 注册到 launchctl
    let _ = std::process::Command::new("launchctl")
        .args(["load", plist_path.to_str().unwrap_or_default()])
        .output();
    Ok(())
}

#[cfg(target_os = "macos")]
fn startup_enabled() -> bool {
    launch_agent_path().exists()
}

#[cfg(target_os = "linux")]
fn autostart_path() -> std::path::PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    std::path::PathBuf::from(home).join(".config/autostart/comnyang.desktop")
}

#[cfg(target_os = "linux")]
fn startup_enabled() -> bool {
    autostart_path().exists()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn startup_enabled() -> bool {
    false
}

/// Linux: write ~/.config/autostart/comnyang.desktop. The app must run as an
/// XWayland client (GDK_BACKEND=x11) because native Wayland clients cannot
/// position their own windows, which the pet needs for dragging.
#[cfg(target_os = "linux")]
fn write_launch_agent(enabled: bool) -> std::io::Result<()> {
    let path = autostart_path();
    if !enabled {
        if path.exists() {
            std::fs::remove_file(path)?;
        }
        return Ok(());
    }

    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }

    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    let installed = std::path::PathBuf::from(&home).join(".local/bin/comnyang");
    let exe = if installed.exists() {
        installed
    } else {
        std::env::current_exe()?
    };

    let content = format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name=Comnyang\n\
         Comment=Kucing piksel di desktop\n\
         Exec=env GDK_BACKEND=x11 \"{}\"\n\
         Terminal=false\n\
         NoDisplay=false\n\
         X-GNOME-Autostart-enabled=true\n",
        exe.display()
    );
    std::fs::write(path, content)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn write_launch_agent(_enabled: bool) -> std::io::Result<()> {
    Ok(())
}

fn set_startup(enabled: bool) -> Result<(), String> {
    write_launch_agent(enabled).map_err(|e| format!("Gagal mengatur autostart: {e}"))
}

/// Work area (tanpa panel/taskbar) dalam piksel fisik.
///
/// Di XWayland, `Monitor::work_area()` dari GDK bisa ngawur: di mesin ini
/// layar 1366x768 dilaporkan punya work area 1006x771, sehingga jendela
/// "tertengah" di 373,233 dan sebagian isi panel pengaturan terpotong.
/// Kalau hasil GDK tidak masuk akal, baca `_NET_WORKAREA` langsung dari X11.
fn work_area_for(window: &WebviewWindow) -> Option<(i32, i32, i32, i32)> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())?;
    let mp = monitor.position();
    let ms = monitor.size();
    let wa = monitor.work_area();
    let (wx, wy, ww, wh) = (
        wa.position.x,
        wa.position.y,
        wa.size.width as i32,
        wa.size.height as i32,
    );
    let sane = ww > 0
        && wh > 0
        && wx >= mp.x
        && wy >= mp.y
        && wx + ww <= mp.x + ms.width as i32
        && wy + wh <= mp.y + ms.height as i32;
    if sane {
        return Some((wx, wy, ww, wh));
    }
    #[cfg(target_os = "linux")]
    if let Some(area) = x11_work_area() {
        return Some(area);
    }
    Some((mp.x, mp.y, ms.width as i32, ms.height as i32))
}

#[cfg(target_os = "linux")]
fn x11_work_area() -> Option<(i32, i32, i32, i32)> {
    use x11_dl::xlib;

    let xlib = xlib::Xlib::open().ok()?;
    unsafe {
        let display = (xlib.XOpenDisplay)(std::ptr::null());
        if display.is_null() {
            return None;
        }
        let root = (xlib.XDefaultRootWindow)(display);
        let atom = (xlib.XInternAtom)(display, b"_NET_WORKAREA\0".as_ptr() as *const _, 0);
        let mut actual_type: xlib::Atom = 0;
        let mut actual_format: std::os::raw::c_int = 0;
        let mut nitems: std::os::raw::c_ulong = 0;
        let mut bytes_after: std::os::raw::c_ulong = 0;
        let mut prop: *mut std::os::raw::c_uchar = std::ptr::null_mut();
        let status = (xlib.XGetWindowProperty)(
            display,
            root,
            atom,
            0,
            4,
            0,
            xlib::XA_CARDINAL,
            &mut actual_type,
            &mut actual_format,
            &mut nitems,
            &mut bytes_after,
            &mut prop,
        );
        let mut out = None;
        if status == 0 && !prop.is_null() && nitems >= 4 && actual_format == 32 {
            let values = prop as *const std::os::raw::c_long;
            let (x, y, w, h) = (*values, *values.add(1), *values.add(2), *values.add(3));
            if w > 0 && h > 0 {
                out = Some((x as i32, y as i32, w as i32, h as i32));
            }
        }
        if !prop.is_null() {
            (xlib.XFree)(prop as *mut std::os::raw::c_void);
        }
        (xlib.XCloseDisplay)(display);
        out
    }
}

fn center_window(window: &WebviewWindow) {
    let size = window.outer_size().unwrap_or_default();
    let Some((ax, ay, aw, ah)) = work_area_for(window) else {
        return;
    };
    let max_x = ax + (aw - size.width as i32).max(0);
    let max_y = ay + (ah - size.height as i32).max(0);
    let x = (ax + (aw - size.width as i32) / 2).clamp(ax, max_x);
    let y = (ay + (ah - size.height as i32) / 2).clamp(ay, max_y);
    eprintln!(
        "Comnyang: center size={}x{} area=({ax},{ay},{aw}x{ah}) -> ({x},{y})",
        size.width, size.height
    );
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
        x, y,
    )));
}

/// Pusatkan memakai ukuran *target* (logical), bukan outer_size() yang bisa
/// masih berisi ukuran lama karena set_size() diproses asinkron oleh GTK.
/// Tanpa ini jendela 260×305 sempat dipusatkan sebagai 619×338 lalu meleset.
fn center_window_sized(window: &WebviewWindow, logical_w: f64, logical_h: f64) {
    let Some((ax, ay, aw, ah)) = work_area_for(window) else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let w = (logical_w * scale).round() as i32;
    let h = (logical_h * scale).round() as i32;
    let max_x = ax + (aw - w).max(0);
    let max_y = ay + (ah - h).max(0);
    let x = (ax + (aw - w) / 2).clamp(ax, max_x);
    let y = (ay + (ah - h) / 2).clamp(ay, max_y);
    eprintln!(
        "Comnyang: center target={w}x{h} area=({ax},{ay},{aw}x{ah}) -> ({x},{y})"
    );
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
        x, y,
    )));
}

/// Keep the click-through hitbox in sync after a programmatic window move.
/// The hitbox is the whole window, expressed in logical screen pixels (the
/// same convention the cursor poller uses).
fn sync_hitbox_from_window(app: &tauri::AppHandle, window: &WebviewWindow) {
    if let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) {
        let scale = window.scale_factor().unwrap_or(1.0);
        let next = Some((
            pos.x as f64 / scale,
            pos.y as f64 / scale,
            size.width as f64 / scale,
            size.height as f64 / scale,
        ));
        if let Ok(mut guard) = app.state::<CatHitbox>().0.lock() {
            *guard = next;
        }
    }
}

/// Linux/X11: pasang *input shape* statis. Hanya area kucing yang menerima
/// klik; sisa jendela transparan tetap meneruskan klik ke aplikasi di bawah.
/// Ini menggantikan polling 33 ms + set_ignore_cursor_events yang menyebabkan
/// klik cepat kadang "jatuh" ke desktop sebelum bentuk jendela berubah.
#[cfg(target_os = "linux")]
fn apply_pet_input_shape(window: &WebviewWindow, mode: &str, scale: f64) {
    use gtk::prelude::*;

    let gtk_window = match window.gtk_window() {
        Ok(w) => w,
        Err(_) => return,
    };
    let gdk_window = match gtk_window.window() {
        Some(w) => w,
        None => return,
    };

    let scale = scale.clamp(0.5, 1.5);
    let dpi = window.scale_factor().unwrap_or(1.0);
    let logical_w = window
        .inner_size()
        .map(|s| s.width as f64 / dpi)
        .unwrap_or(WINDOW_WIDTH);
    let logical_h = window
        .inner_size()
        .map(|s| s.height as f64 / dpi)
        .unwrap_or(WINDOW_HEIGHT);

    if mode == "full" {
        // gdk 0.18 tidak menerima NULL; region penuh = setara reset ke
        // seluruh jendela (dialog/pomodoro butuh semua tombol bisa diklik).
        let full = gtk::cairo::Region::create_rectangle(&gtk::cairo::RectangleInt::new(
            0,
            0,
            logical_w.round().max(1.0) as i32,
            logical_h.round().max(1.0) as i32,
        ));
        gdk_window.input_shape_combine_region(&full, 0, 0);
        return;
    }
    let cat_w = CAT_SIZE_PX * scale;
    let cat_h = CAT_SIZE_PX * scale;
    let (off_x, off_y) = {
        let state = window.app_handle().state::<PetOffset>();
        let guard = state.0.lock().unwrap();
        *guard
    };
    let cat_cx = logical_w / 2.0 + off_x;
    // Kucing dijangkar ke tepi bawah (bottom: 81px) dan diskalakan dari
    // titik tengah-bawah. Offset y positif menggeser kucing ke atas.
    let cat_cy = logical_h - CAT_BOTTOM_PX - off_y - cat_h / 2.0;

    // Padding cukup untuk ekor/head-tilt/body stretch (hingga ~30%) tanpa
    // membuat area klik selebar jendela.
    let pad_x = 22.0;
    let pad_top = 30.0;
    let pad_bottom = 18.0;
    let x = (cat_cx - cat_w / 2.0 - pad_x).max(0.0);
    let y = (cat_cy - cat_h / 2.0 - pad_top).max(0.0);
    let w = (cat_w + pad_x * 2.0).min(logical_w - x);
    let h = (cat_h + pad_top + pad_bottom).min(logical_h - y);

    let region = gtk::cairo::Region::create_rectangle(&gtk::cairo::RectangleInt::new(
        x.round() as i32,
        y.round() as i32,
        w.round().max(1.0) as i32,
        h.round().max(1.0) as i32,
    ));
    gdk_window.input_shape_combine_region(&region, 0, 0);
}

#[cfg(not(target_os = "linux"))]
fn apply_pet_input_shape(_window: &WebviewWindow, _mode: &str, _scale: f64) {}

fn set_window_panel_mode(_window: &WebviewWindow, _expanded: bool) -> tauri::Result<()> {
    Ok(())
}

// ============================================================
// 菜单
// ============================================================

/// Linux: listen to desktop notifications without replacing Plasma's
/// notification server. `busctl monitor` is read-only: every Notify method
/// call is forwarded to the cat's bubble, while KDE still shows its own popup.
#[cfg(target_os = "linux")]
fn start_notification_monitor(app: tauri::AppHandle) {
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;

    std::thread::spawn(move || loop {
        let child = std::process::Command::new("busctl")
            .args([
                "--user",
                "monitor",
                "--json=short",
                "org.freedesktop.Notifications",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();

        let mut child = match child {
            Ok(child) => child,
            Err(err) => {
                eprintln!("Comnyang: busctl monitor tidak tersedia: {err}");
                std::thread::sleep(Duration::from_secs(10));
                continue;
            }
        };

        if let Some(stdout) = child.stdout.take() {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if !line.contains("\"member\":\"Notify\"") {
                    continue;
                }
                let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
                    continue;
                };
                let payload = &value["payload"];
                let Some(data) = payload["data"].as_array() else {
                    continue;
                };

                let app_name = data.first().and_then(|v| v.as_str()).unwrap_or("");
                let summary = data.get(3).and_then(|v| v.as_str()).unwrap_or("");
                let body = data.get(4).and_then(|v| v.as_str()).unwrap_or("");
                if summary.is_empty() && body.is_empty() {
                    continue;
                }

                let hints = data.get(6);
                let hint_str = |key: &str| -> String {
                    hints
                        .and_then(|h| h.get(key))
                        .and_then(|v| v.get("data"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string()
                };
                let urgency = hints
                    .and_then(|h| h.get("urgency"))
                    .and_then(|v| v.get("data"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1);

                let _ = app.emit(
                    "desktop-notification",
                    serde_json::json!({
                        "app": app_name,
                        "summary": summary,
                        "body": body,
                        "urgency": urgency,
                        "category": hint_str("category"),
                        "desktopEntry": hint_str("desktop-entry"),
                    }),
                );
            }
        }

        let _ = child.kill();
        let _ = child.wait();
        std::thread::sleep(Duration::from_secs(5));
    });
}

/// Baca volume sink bawaan lewat pactl. Outputnya berisi token "95%".
#[cfg(target_os = "linux")]
fn read_sink_volume_percent() -> Option<i32> {
    let out = Command::new("pactl")
        .args(["get-sink-volume", "@DEFAULT_SINK@"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for token in text.split_whitespace() {
        if let Some(number) = token.strip_suffix('%') {
            if let Ok(value) = number.parse::<i32>() {
                return Some(value.clamp(0, 100));
            }
        }
    }
    None
}

/// Kirim perubahan volume/kecerahan ke frontend. Frontend yang memutuskan
/// apakah animasi ditampilkan (pengaturan "Reaksi volume & kecerahan").
#[cfg(target_os = "linux")]
fn emit_system_level(app: &tauri::AppHandle, kind: &str, percent: i32, previous: Option<i32>) {
    let percent = percent.clamp(0, 100);
    if previous == Some(percent) {
        return;
    }
    let direction = match previous {
        Some(old) if percent < old => "down",
        _ => "up",
    };
    let _ = app.emit(
        "system-level-changed",
        serde_json::json!({
            "kind": kind,
            "percent": percent,
            "direction": direction,
        }),
    );
}

/// Pantau volume PipeWire/PulseAudio tanpa polling: `pactl subscribe`
/// mengirim event setiap sink berubah, lalu kita baca persentasenya.
#[cfg(target_os = "linux")]
fn start_volume_monitor(app: tauri::AppHandle) {
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;

    std::thread::spawn(move || {
        let mut last = read_sink_volume_percent();
        loop {
            let child = Command::new("pactl")
                .args(["subscribe"])
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn();
            let mut child = match child {
                Ok(child) => child,
                Err(err) => {
                    eprintln!("Comnyang: pactl subscribe tidak tersedia: {err}");
                    std::thread::sleep(Duration::from_secs(10));
                    continue;
                }
            };

            if let Some(stdout) = child.stdout.take() {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    // Abaikan event sink-input (mis. suara notifikasi sendiri).
                    if !(line.contains("on sink #") || line.contains("on server")) {
                        continue;
                    }
                    // Beri waktu PulseAudio menulis nilai baru, lalu baca
                    // sekali. Event beruntun dari satu tombol volume akan
                    // menghasilkan persentase yang sama dan tidak diulang.
                    std::thread::sleep(Duration::from_millis(45));
                    let Some(value) = read_sink_volume_percent() else {
                        continue;
                    };
                    eprintln!("Comnyang: volume berubah -> {value}% (sebelumnya {last:?})");
                    emit_system_level(&app, "volume", value, last);
                    last = Some(value);
                }
            }

            let _ = child.kill();
            let _ = child.wait();
            std::thread::sleep(Duration::from_secs(5));
        }
    });
}

/// Pantau kecerahan layar lewat sinyal KDE Plasma 6
/// `org.kde.ScreenBrightness.BrightnessChanged`. Nilai sinyal memakai skala
/// internal KDE (mis. 2000 dari 10000), bukan persen.
#[cfg(target_os = "linux")]
fn start_brightness_monitor(app: tauri::AppHandle) {
    use dbus::blocking::stdintf::org_freedesktop_dbus::Properties;
    use dbus::blocking::{Connection, Proxy};
    use dbus::message::MatchRule;

    std::thread::spawn(move || loop {
        let conn = match Connection::new_session() {
            Ok(conn) => conn,
            Err(err) => {
                eprintln!("Comnyang: D-Bus sesi tidak tersedia: {err}");
                std::thread::sleep(Duration::from_secs(10));
                continue;
            }
        };

        let proxy = Proxy::new(
            "org.kde.ScreenBrightness",
            "/org/kde/ScreenBrightness/display0",
            Duration::from_secs(2),
            &conn,
        );
        let max_brightness: i32 = proxy
            .get("org.kde.ScreenBrightness.Display", "MaxBrightness")
            .unwrap_or(10000)
            .max(1);
        let initial: i32 = proxy
            .get("org.kde.ScreenBrightness.Display", "Brightness")
            .unwrap_or(0);
        let mut last = if initial > 0 {
            Some(((initial as f64 / max_brightness as f64) * 100.0).round() as i32)
        } else {
            None
        };

        let rule = MatchRule::new_signal("org.kde.ScreenBrightness", "BrightnessChanged")
            .with_path("/org/kde/ScreenBrightness");
        let app_for_signal = app.clone();
        let _token = conn.add_match(
            rule,
            move |_: (), _: &Connection, msg: &dbus::Message| {
                if let Ok((_display, value, _context, _key)) =
                    msg.read4::<String, i32, String, String>()
                {
                    let percent =
                        ((value as f64 / max_brightness as f64) * 100.0).round() as i32;
                    eprintln!("Comnyang: kecerahan berubah -> {percent}% (nilai {value}/{max_brightness})");
                    emit_system_level(&app_for_signal, "brightness", percent, last);
                    last = Some(percent.clamp(0, 100));
                }
                true
            },
        );

        // Tetap hidup selama service KDE ada. process() memblokir sampai ada
        // pesan atau timeout; error berarti koneksi putus → sambung ulang.
        loop {
            match conn.process(Duration::from_secs(10)) {
                Ok(_) => {}
                Err(err) => {
                    eprintln!("Comnyang: monitor kecerahan berhenti: {err}");
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_secs(3));
    });
}

/// Linux: tiny localhost endpoint used by the OpenCode plugin to make the cat
/// announce that a task finished. POST /notify with JSON
/// { app, type, title, body }. GET /health answers for quick checks.
#[cfg(target_os = "linux")]
fn start_notify_endpoint(app: tauri::AppHandle) {
    use std::io::{Read, Write};

    fn respond(stream: &mut std::net::TcpStream, status: &str, body: &str) {
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes());
    }

    std::thread::spawn(move || {
        let listener = loop {
            match std::net::TcpListener::bind("127.0.0.1:39876") {
                Ok(listener) => break listener,
                Err(err) => {
                    eprintln!("Comnyang: tidak bisa bind 127.0.0.1:39876: {err}");
                    std::thread::sleep(Duration::from_secs(5));
                }
            }
        };

        for stream in listener.incoming() {
            let mut stream = match stream {
                Ok(stream) => stream,
                Err(_) => continue,
            };
            let app = app.clone();

            std::thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));

                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let mut header_end = None;
                while buf.len() < 64 * 1024 {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                header_end = Some(pos + 4);
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }

                let Some(header_end) = header_end else {
                    respond(&mut stream, "400 Bad Request", "{\"error\":\"bad request\"}");
                    return;
                };

                let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let mut lines = head.lines();
                let request_line = lines.next().unwrap_or("");
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let content_length = lines
                    .filter_map(|line| line.split_once(':'))
                    .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);

                let mut body = buf[header_end..].to_vec();
                while body.len() < content_length {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => body.extend_from_slice(&chunk[..n]),
                        Err(_) => break,
                    }
                }

                if method == "GET" && path == "/health" {
                    respond(&mut stream, "200 OK", "{\"ok\":true}");
                    return;
                }
                // Debug lokal: buka menu radial tanpa pointer sintetis.
                if method == "GET" && path == "/menu" {
                    match show_radial_menu(app.clone()) {
                        Ok(()) => respond(&mut stream, "200 OK", "{\"ok\":true}"),
                        Err(err) => respond(
                            &mut stream,
                            "500 Internal Server Error",
                            &format!("{{\"error\":\"{}\"}}", err.replace('"', "'")),
                        ),
                    }
                    return;
                }
                if method == "GET" && (path == "/settings" || path == "/show-settings") {
                    match show_settings(app.clone()) {
                        Ok(()) => respond(&mut stream, "200 OK", "{\"ok\":true}"),
                        Err(err) => respond(
                            &mut stream,
                            "500 Internal Server Error",
                            &format!("{{\"error\":\"{}\"}}", err.replace('"', "'")),
                        ),
                    }
                    return;
                }
                if method == "GET" && (path == "/hide-settings" || path == "/close-settings") {
                    let _ = hide_settings(app.clone());
                    respond(&mut stream, "200 OK", "{\"ok\":true}");
                    return;
                }
                if method == "GET" && path == "/state" {
                    let settings = load_settings();
                    let body = serde_json::to_string(&settings)
                        .unwrap_or_else(|_| "{}".to_string());
                    respond(&mut stream, "200 OK", &body);
                    return;
                }
                // Debug lokal: geometri jendela + kotak kucing, dan pemicu
                // clamp yang sama dengan akhir drag. Dipakai untuk menguji
                // penempatan kucing di tepi layar tanpa pointer sintetis.
                if method == "GET" && path == "/geometry" {
                    if let Some(window) = app.get_webview_window("main") {
                        let pos = window.outer_position().ok();
                        let size = window.outer_size().ok();
                        let dpr = window.scale_factor().unwrap_or(1.0);
                        let scale = load_settings().scale;
                        let cat_w = CAT_SIZE_PX * scale * dpr;
                        let cat_h = CAT_SIZE_PX * scale * dpr;
                        let (x, y) = pos.map(|p| (p.x, p.y)).unwrap_or((0, 0));
                        let (w, h) = size.map(|s| (s.width, s.height)).unwrap_or((0, 0));
                        let (off_x, off_y) = {
                            let state = app.state::<PetOffset>();
                            let guard = state.0.lock().unwrap();
                            *guard
                        };
                        let cat_x = x
                            + ((w as f64 - cat_w) / 2.0 + off_x * dpr).round() as i32;
                        let cat_y = y
                            + (h as f64 - (CAT_BOTTOM_PX + off_y) * dpr - cat_h)
                                .round() as i32;
                        let body = serde_json::json!({
                            "x": x, "y": y, "width": w, "height": h,
                            "scaleFactor": dpr, "scale": scale,
                            "offsetX": off_x, "offsetY": off_y,
                            "cat": {
                                "x": cat_x, "y": cat_y,
                                "width": cat_w.round() as i32,
                                "height": cat_h.round() as i32
                            }
                        });
                        respond(&mut stream, "200 OK", &body.to_string());
                    } else {
                        respond(&mut stream, "500 Internal Server Error", "{\"error\":\"main window not ready\"}");
                    }
                    return;
                }
                // Debug lokal: taruh pusat kucing di koordinat layar (logical px).
                // Jalur ini memakai matematika yang sama dengan drag.
                if method == "GET" && path.starts_with("/place?") {
                    let query = path.split_once('?').map(|(_, q)| q).unwrap_or("");
                    let mut x = None;
                    let mut y = None;
                    for pair in query.split('&') {
                        if let Some((k, v)) = pair.split_once('=') {
                            if k == "x" { x = v.parse::<f64>().ok(); }
                            if k == "y" { y = v.parse::<f64>().ok(); }
                        }
                    }
                    if let (Some(x), Some(y)) = (x, y) {
                        match drag_pet_to(app.clone(), x, y) {
                            Ok(value) => respond(&mut stream, "200 OK", &value.to_string()),
                            Err(err) => respond(
                                &mut stream,
                                "500 Internal Server Error",
                                &format!("{{\"error\":\"{}\"}}", err.replace('"', "'")),
                            ),
                        }
                    } else {
                        respond(&mut stream, "400 Bad Request", "{\"error\":\"x and y required\"}");
                    }
                    return;
                }
                if method == "GET" && path == "/clamp" {
                    match clamp_pet_window(app.clone()) {
                        Ok(()) => respond(&mut stream, "200 OK", "{\"ok\":true}"),
                        Err(err) => respond(
                            &mut stream,
                            "500 Internal Server Error",
                            &format!("{{\"error\":\"{}\"}}", err.replace('"', "'")),
                        ),
                    }
                    return;
                }
                // Debug lokal: pindahkan jendela ke koordinat fisik tertentu.
                // Dipakai bersama /clamp untuk menguji tepi layar.
                if method == "GET" && path.starts_with("/move?") {
                    let query = path.split_once('?').map(|(_, q)| q).unwrap_or("");
                    let mut x = None;
                    let mut y = None;
                    for pair in query.split('&') {
                        if let Some((k, v)) = pair.split_once('=') {
                            if k == "x" { x = v.parse::<i32>().ok(); }
                            if k == "y" { y = v.parse::<i32>().ok(); }
                        }
                    }
                    if let (Some(x), Some(y)) = (x, y) {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.set_position(tauri::Position::Physical(
                                tauri::PhysicalPosition::new(x, y),
                            ));
                            respond(&mut stream, "200 OK", "{\"ok\":true}");
                        } else {
                            respond(&mut stream, "500 Internal Server Error", "{\"error\":\"main window not ready\"}");
                        }
                    } else {
                        respond(&mut stream, "400 Bad Request", "{\"error\":\"x and y required\"}");
                    }
                    return;
                }
                if method != "POST" || path != "/notify" {
                    respond(&mut stream, "404 Not Found", "{\"error\":\"not found\"}");
                    return;
                }

                let value: serde_json::Value = serde_json::from_slice(&body)
                    .unwrap_or(serde_json::Value::Null);
                let text = |key: &str| -> String {
                    value
                        .get(key)
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string()
                };
                let summary = text("title");
                let message = text("body");
                if summary.is_empty() && message.is_empty() {
                    respond(&mut stream, "400 Bad Request", "{\"error\":\"empty\"}");
                    return;
                }

                let _ = app.emit(
                    "desktop-notification",
                    serde_json::json!({
                        "app": text("app"),
                        "summary": summary,
                        "body": message,
                        "urgency": 1,
                        "category": text("type"),
                        "desktopEntry": "",
                    }),
                );
                respond(&mut stream, "200 OK", "{\"ok\":true}");
            });
        }
    });
}

fn emit_water_reminder(app: &tauri::AppHandle) {
    let _ = app.emit("water-reminder-now", ());
}

fn build_tray_menu(
    app: &tauri::AppHandle,
) -> tauri::Result<(Menu<tauri::Wry>, CheckMenuItem<tauri::Wry>)> {
    let title = MenuItem::with_id(
        app,
        "title",
        format!("Comnyang kucing piksel v{}", APP_VERSION),
        false,
        None::<&str>,
    )?;
    let show = MenuItem::with_id(app, "show", "Tampilkan kucing", true, None::<&str>)?;
    let pin_checked = *app.state::<AlwaysOnTop>().0.lock().unwrap();
    let pin_item = CheckMenuItem::with_id(app, "pin", "Selalu di atas", true, pin_checked, None::<&str>)?;
    let center_item = MenuItem::with_id(app, "center", "Kembali ke tengah layar", true, None::<&str>)?;
    let music = MenuItem::with_id(app, "music", "Musik", true, None::<&str>)?;
    let settings_panel =
        MenuItem::with_id(app, "settings_panel", "Panel pengaturan...", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Keluar dari Comnyang", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &title,
            &PredefinedMenuItem::separator(app)?,
            &show,
            &PredefinedMenuItem::separator(app)?,
            &pin_item,
            &center_item,
            &PredefinedMenuItem::separator(app)?,
            &music,
            &settings_panel,
            &quit,
        ],
    )?;
    Ok((menu, pin_item))
}

/// Hitung pusat kucing dalam koordinat fisik layar.
fn cat_center_physical(main: &WebviewWindow, app: &tauri::AppHandle) -> Option<(f64, f64)> {
    let pos = main.outer_position().ok()?;
    let size = main.outer_size().ok()?;
    let dpr = main.scale_factor().ok()?;
    let scale = load_settings().scale.clamp(0.5, 1.5);
    let cat_w = CAT_SIZE_PX * scale * dpr;
    let cat_h = cat_w;
    let (off_x, off_y) = {
        let state = app.state::<PetOffset>();
        let guard = state.0.lock().ok()?;
        *guard
    };
    let left = pos.x as f64 + ((size.width as f64 - cat_w) / 2.0 + off_x * dpr);
    let top = pos.y as f64
        + (size.height as f64 - (CAT_BOTTOM_PX + off_y) * dpr - cat_h);
    Some((left + cat_w / 2.0, top + cat_h / 2.0))
}

/// Atur opasitas jendela menu lewat GTK. Dipakai untuk mencegah kedipan
/// hitam: jendela ditampilkan dengan opacity 0, lalu frontend memanggil
/// radial_ready setelah frame pertamanya siap.
#[cfg(target_os = "linux")]
fn set_radial_opacity(app: &tauri::AppHandle, opacity: f64) {
    let app = app.clone();
    let _ = app.clone().run_on_main_thread(move || {
        if let Some(radial) = app.get_webview_window("radial") {
            match radial.gtk_window() {
                Ok(win) => {
                    use gtk::prelude::*;
                    // gtk_widget_set_opacity tidak selalu menulis properti
                    // _NET_WM_WINDOW_OPACITY pada toplevel X11. GdkWindow
                    // langsung menulisnya, jadi KWin benar-benar menghormati
                    // opacity 0 sebelum jendela dipetakan.
                    if let Some(gdk_window) = win.window() {
                        gdk_window.set_opacity(opacity);
                    } else {
                        win.set_opacity(opacity);
                    }
                }
                Err(err) => eprintln!("Comnyang: gtk_window radial gagal: {err}"),
            }
        }
    });
}

#[cfg(not(target_os = "linux"))]
fn set_radial_opacity(_app: &tauri::AppHandle, _opacity: f64) {}

/// Tampilkan menu radial: jendela transparan seukuran monitor, ikon-ikon
/// mengelilingi kucing. Teks hanya muncul saat ikon di-hover.
#[tauri::command]
fn show_radial_menu(app: tauri::AppHandle) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or("jendela kucing belum siap")?;
    let radial = app
        .get_webview_window("radial")
        .ok_or("jendela menu belum siap")?;
    let (cat_cx, cat_cy) =
        cat_center_physical(&main, &app).ok_or("geometri kucing tidak tersedia")?;
    let monitor = main
        .monitor_from_point(cat_cx, cat_cy)
        .ok()
        .flatten()
        .or_else(|| main.current_monitor().ok().flatten())
        .ok_or("monitor tidak ditemukan")?;
    let monitor_pos = monitor.position();
    let monitor_size = monitor.size();
    let dpr = monitor.scale_factor().max(0.1);
    let cat_x = (cat_cx - monitor_pos.x as f64) / dpr;
    let cat_y = (cat_cy - monitor_pos.y as f64) / dpr;

    let pinned = *app.state::<AlwaysOnTop>().0.lock().unwrap();
    let startup = *app.state::<StartupEnabled>().0.lock().unwrap();
    let payload = serde_json::json!({
        "catX": cat_x,
        "catY": cat_y,
        "screenW": monitor_size.width as f64 / dpr,
        "screenH": monitor_size.height as f64 / dpr,
        "pinned": pinned,
        "startup": startup,
    });
    // Simpan sebelum show: halaman radial bisa memuat setelah event pertama
    // dikirim, lalu mengambil payload ini lewat get_radial_state.
    if let Ok(mut guard) = app.state::<RadialPayload>().0.lock() {
        *guard = Some(payload.clone());
    }

    let target_pos = tauri::PhysicalPosition::new(monitor_pos.x, monitor_pos.y);
    let target_size = tauri::PhysicalSize::new(monitor_size.width, monitor_size.height);

    #[cfg(target_os = "linux")]
    {
        // Jendela radial sudah dipetakan sejak startup dengan opacity
        // sangat kecil. Jangan show/hide lagi: map ulang adalah sumber
        // kedipan hitam WebKitGTK. Cukup aktifkan input, posisi, dan fokus.
        if !radial.is_visible().unwrap_or(false) {
            set_radial_opacity(&app, 0.01);
            let _ = radial.show();
        }
        if radial.outer_size().ok() != Some(target_size)
            || radial.outer_position().ok() != Some(target_pos)
        {
            let _ = radial.set_size(target_size);
            let _ = radial.set_position(target_pos);
        }
        let _ = radial.set_always_on_top(true);
        let _ = radial.set_ignore_cursor_events(false);
        let _ = radial.set_focusable(true);
        let _ = radial.set_focus();
    }

    #[cfg(not(target_os = "linux"))]
    {
        // KWin mengabaikan set_position untuk jendela yang masih hidden,
        // jadi pindahkan sekali lagi setelah show.
        let _ = radial.set_size(target_size);
        let _ = radial.set_position(target_pos);
        let _ = radial.show();
        let _ = radial.set_position(target_pos);
        let _ = radial.set_size(target_size);
        let _ = radial.set_always_on_top(true);
        let _ = radial.set_focus();
    }

    // Sembunyikan bubble kucing supaya ikon tidak bertumpuk dengan teks.
    let _ = app.emit_to("main", "radial-prepare", ());
    let _ = app.emit_to("radial", "radial-open", payload);
    Ok(())
}

/// Dipanggil frontend setelah frame menu pertama siap. Baru sekarang
/// jendela diopacity-kan penuh dan diberi fokus.
#[tauri::command]
fn radial_ready(app: tauri::AppHandle) {
    let open = app
        .state::<RadialPayload>()
        .0
        .lock()
        .map(|guard| guard.is_some())
        .unwrap_or(false);
    if !open {
        return;
    }
    if let Some(radial) = app.get_webview_window("radial") {
        set_radial_opacity(&app, 1.0);
        let _ = radial.set_ignore_cursor_events(false);
        let _ = radial.set_focusable(true);
        let _ = radial.set_focus();
    }
}

/// Dipanggil sekali saat halaman radial selesai dimuat. Opacity dinaikkan
/// dari 0.01 ke 1 supaya WebKit sudah punya frame transparan yang siap
/// sebelum menu pertama kali dibuka.
#[tauri::command]
fn radial_boot_ready(app: tauri::AppHandle) {
    #[cfg(target_os = "linux")]
    set_radial_opacity(&app, 1.0);
    #[cfg(not(target_os = "linux"))]
    let _ = &app;
}

#[tauri::command]
fn get_radial_state(app: tauri::AppHandle) -> Option<serde_json::Value> {
    app.state::<RadialPayload>()
        .0
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

fn hide_radial_now(app: &tauri::AppHandle) {
    if let Some(radial) = app.get_webview_window("radial") {
        #[cfg(target_os = "linux")]
        {
            // Jangan hide: overlay tetap terpetakan, transparan, dan
            // meneruskan klik. Dengan begitu membuka menu lagi tidak
            // pernah memetakan ulang jendela WebKit (sumber kedipan).
            let _ = radial.set_ignore_cursor_events(true);
            let _ = radial.set_focusable(false);
            // Overlay tidak boleh terus memegang fokus keyboard setelah
            // ditutup. Kembalikan ke jendela kucing yang barusan dipakai.
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.set_focus();
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            set_radial_opacity(app, 0.0);
            let _ = radial.hide();
        }
    }
    let was_open = app
        .state::<RadialPayload>()
        .0
        .lock()
        .map(|mut guard| guard.take().is_some())
        .unwrap_or(false);
    if was_open {
        let _ = app.emit_to("main", "radial-closed", ());
    }
}

#[tauri::command]
fn hide_radial_menu(app: tauri::AppHandle) {
    hide_radial_now(&app);
}

#[tauri::command]
fn radial_action(app: tauri::AppHandle, id: String) -> Result<(), String> {
    hide_radial_now(&app);
    handle_menu_action(&app, &id);
    Ok(())
}

fn menu_event_handler(app: &tauri::AppHandle, event: MenuEvent) {
    handle_menu_action(app, event.id().as_ref());
}

fn handle_menu_action(app: &tauri::AppHandle, id: &str) {
    let window = app.get_webview_window("main");
    match id {
        "quit" => app.exit(0),
        "center" => {
            if let Some(ref w) = window {
                center_window(w);
                sync_hitbox_from_window(app, w);
            }
        }
        "hide" => {
            if let Some(ref w) = window {
                let _ = set_window_panel_mode(w, false);
                if let Ok(mut expanded) = app.state::<PanelExpanded>().0.lock() {
                    *expanded = false;
                }
                let _ = w.hide();
            }
        }
        "show" => {
            if let Some(ref w) = window {
                let _ = w.show();
                #[cfg(target_os = "macos")]
                make_panel_float_on_top(w);
            }
        }
        "pin" => {
            let pinned = {
                let state = app.state::<AlwaysOnTop>();
                let mut guard = state.0.lock().unwrap();
                *guard = !*guard;
                *guard
            };
            if let Some(ref w) = window {
                let _ = w.set_always_on_top(pinned);
                #[cfg(target_os = "macos")]
                make_panel_float_on_top(w);
            }
            sync_pin_checks(app, pinned);
        }
        "pomodoro" => {
            if let Some(ref w) = window {
                let _ = set_window_panel_mode(w, true);
            }
            #[cfg(target_os = "macos")]
            if let Some(ref w) = window {
                if let Ok(panel) = w.to_panel::<BasicPanel>() {
                    panel.make_key_window();
                }
            }
            let _ = app.emit("open-pomodoro", ());
        }
        "music" => {
            let _ = show_player(app.clone());
        }
        "settings_panel" => {
            let _ = show_settings(app.clone());
        }
        "water_reminder" => emit_water_reminder(app),
        "choose_cat" => {
            let _ = app.emit("open-cat-dialog", ());
        }
        "todo_stretch" => {
            let _ = app.emit("stretch-reminder-now", ());
        }
        "todo_name" => {
            let _ = app.emit("open-name-dialog", ());
        }
        "todo_startup" => {
            let enabled = {
                let state = app.state::<StartupEnabled>();
                let mut guard = state.0.lock().unwrap();
                *guard = !*guard;
                *guard
            };
            match set_startup(enabled) {
                Ok(()) => {
                    let _ = app.emit(
                        "show-toast",
                        if enabled {
                            "Comnyang akan berjalan otomatis saat login"
                        } else {
                            "Comnyang tidak lagi berjalan otomatis saat login"
                        },
                    );
                }
                Err(e) => {
                    // 失败时回滚勾选状态
                    let state = app.state::<StartupEnabled>();
                    let mut guard = state.0.lock().unwrap();
                    *guard = !enabled;
                    let _ = app.emit("show-toast", e);
                }
            }
        }
        _ => {}
    }
}

fn sync_pin_checks(app: &tauri::AppHandle, pinned: bool) {
    let state = app.state::<TrayPinItem>();
    let guard = state.0.lock().unwrap();
    if let Some(item) = guard.as_ref() {
        let _ = item.set_checked(pinned);
    }
}

// ============================================================
// 音乐播放器（YouTube / yt-dlp）
// 集成自 my-player 项目：搜索、获取音频流、获取标题三个命令，
// 通过系统 yt-dlp + node 解析 YouTube 音频流。
// ============================================================

#[derive(Serialize, Clone)]
struct SearchItem {
    video_id: String,
    title: String,
    author: String,
    duration: u64,
    thumbnail: Option<String>,
}

#[derive(Serialize, Clone)]
struct AudioStream {
    url: String,
    title: String,
    author: String,
    /// 视频真实时长（秒），由 yt-dlp 提供。WebKit 的 audio.duration 对某些流
    /// 读取不准（如 4 分钟被读成 8 分钟），前端应优先用本字段显示总时长。
    duration: u64,
}

// 音频流解析结果缓存：key = 视频完整 URL。解析一次（约 4s）后缓存，
// 同一视频再次播放/切换直接命中秒开，避免每次都重新跑 yt-dlp。
static AUDIO_CACHE: Mutex<Option<HashMap<String, AudioStream>>> = Mutex::new(None);

// 搜索结果缓存：key = 搜索关键词（小写）。同一关键词不重复搜索，直接返回缓存。
static SEARCH_CACHE: Mutex<Option<HashMap<String, Vec<SearchItem>>>> = Mutex::new(None);

/// 把 "2:15" / "1:02:33" 解析为秒数。
fn parse_duration(s: &str) -> u64 {
    let parts: Vec<&str> = s.trim().split(':').collect();
    let mut seconds: u64 = 0;
    for part in parts {
        seconds = seconds * 60 + part.parse::<u64>().unwrap_or(0);
    }
    seconds
}

/// 查找可用的 yt-dlp 可执行文件路径。
/// GUI 启动的应用 PATH 很有限（通常不含 Homebrew/Python 框架目录），
/// 因此除 PATH 外还要显式探测常见安装位置：
///   - 打包版：随应用捆绑的 sidecar（Windows only，见 tauri.windows.conf.json）
///   - Homebrew (Apple Silicon / Intel)
///   - python.org 官方 Python 框架
///   - 用户 pip install --user
/// 找不到则回退 "yt-dlp"（交给 PATH / 报错）。
fn resolve_ytdlp_path() -> std::path::PathBuf {
    let name = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };

    // 1) 发布版：捆绑 sidecar（仅 release；debug 下 target 目录可能有残留干扰）
    if !cfg!(debug_assertions) {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let same_dir = dir.join(name);
                let bin_dir = dir.join("bin").join(name);
                if same_dir.is_file() {
                    return same_dir;
                }
                if bin_dir.is_file() {
                    return bin_dir;
                }
            }
        }
    }

    // 2) 常见安装路径（GUI 启动时 PATH 里没有这些目录）
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    let home = std::env::var("HOME").unwrap_or_default();
    // Homebrew
    candidates.push("/opt/homebrew/bin/yt-dlp".into());
    candidates.push("/usr/local/bin/yt-dlp".into());
    // python.org 官方 Python 框架（各版本 + Current）
    if let Ok(entries) = std::fs::read_dir("/Library/Frameworks/Python.framework/Versions") {
        for e in entries.flatten() {
            candidates.push(e.path().join("bin").join("yt-dlp"));
        }
    }
    candidates.push(
        "/Library/Frameworks/Python.framework/Versions/Current/bin/yt-dlp".into(),
    );
    // pip --user 安装（macOS: ~/Library/Python/<版本>/bin；通用: ~/.local/bin）
    if !home.is_empty() {
        let user_py = std::path::PathBuf::from(&home).join("Library/Python");
        if let Ok(entries) = std::fs::read_dir(&user_py) {
            for e in entries.flatten() {
                candidates.push(e.path().join("bin").join(name));
            }
        }
        candidates.push(std::path::PathBuf::from(&home).join(".local/bin").join(name));
    }
    // Windows pip 脚本目录
    if cfg!(windows) {
        candidates.push("C:\\Program Files\\yt-dlp\\yt-dlp.exe".into());
    }

    for c in candidates {
        if c.is_file() {
            return c;
        }
    }

    // 3) 都没找到 → 回退到 PATH 查找（可能失败，由调用方报错）
    std::path::PathBuf::from(name)
}

/// 返回 yt-dlp 命令。**仅发布版（release，即打包后的应用）**使用随应用捆绑的
/// sidecar 二进制；开发/调试模式（debug）一律用系统安装的 yt-dlp。查找顺序见
/// `resolve_ytdlp_path`——GUI 启动时 PATH 受限，需显式探测常见安装路径。
fn ytdlp_cmd() -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(resolve_ytdlp_path());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;

        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}
/// 查找 node 可执行文件的绝对路径（GUI 启动时 PATH 受限，需显式探测）。
fn resolve_node_path() -> Option<std::path::PathBuf> {
    let candidates = [
        "/usr/local/bin/node",
        "/opt/homebrew/bin/node",
        "/opt/homebrew/opt/node/bin/node",
    ];
    for c in candidates {
        let p = std::path::PathBuf::from(c);
        if p.is_file() {
            return Some(p);
        }
    }
    // PATH 里找
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join("node");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// 给 yt-dlp 命令附加 JS 运行时参数。
/// GUI 启动时 PATH 受限，`--js-runtimes node` 可能找不到 node → 走慢速降级。
/// 因此这里解析 node 绝对路径并以 `node:<path>` 形式传入（yt-dlp 支持
/// RUNTIME:PATH 语法）；找不到 node 时不传参（由 yt-dlp 自行降级）。
fn with_js_runtime(cmd: Command) -> Command {
    let mut cmd = cmd;
    if let Some(node) = resolve_node_path() {
        cmd.args(["--js-runtimes", &format!("node:{}", node.display())]);
    }
    cmd
}


#[command]
async fn search_youtube(query: String) -> Result<Vec<SearchItem>, String> {
    // 命中缓存直接返回（同一关键词秒回）
    let cache_key = query.trim().to_lowercase();
    if let Ok(guard) = SEARCH_CACHE.lock() {
        if let Some(map) = guard.as_ref() {
            if let Some(hit) = map.get(&cache_key) {
                return Ok(hit.clone());
            }
        }
    }

    let output = with_js_runtime(ytdlp_cmd())
        .args([
            &format!("ytsearch5:{}", query),
            "--print",
            "id",
            "--print",
            "title",
            "--print",
            "duration",
            "--print",
            "uploader",
            "--no-playlist",
            "--encoding",
            "utf-8",
        ])
        .output()
        .map_err(|e| format!("Gagal menjalankan yt-dlp: {}", e))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Kesalahan pencarian yt-dlp: {}", err));
    }

    let stdout = String::from_utf8(output.stdout)
        .map_err(|e| format!("Keluaran yt-dlp bukan UTF-8 yang valid: {}", e))?;
    let lines: Vec<&str> = stdout.lines().collect();
    let mut items = Vec::new();
    let mut i = 0;
    // yt-dlp --print 输出顺序：id, title, duration, uploader（每视频 4 行）
    while i + 3 < lines.len() {
        let video_id = lines[i].trim().to_string();
        let title = lines[i + 1].trim().to_string();
        let duration_str = lines[i + 2].trim();
        let duration: u64 = duration_str.parse().unwrap_or_else(|_| parse_duration(duration_str));
        let author = lines[i + 3].trim().to_string();
        items.push(SearchItem {
            video_id,
            title,
            author,
            duration,
            thumbnail: None,
        });
        i += 4;
    }
    // 写入搜索缓存，同一关键词下次秒回
    if let Ok(mut guard) = SEARCH_CACHE.lock() {
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(cache_key, items.clone());
    }
    Ok(items)
}

#[command]
async fn get_video_title(url: String) -> Result<String, String> {
    let full_url = if url.starts_with("http") {
        url
    } else {
        format!("https://youtube.com/watch?v={}", url)
    };

    let output = with_js_runtime(ytdlp_cmd())
        .args([
            "--get-title",
            "--no-playlist",
            "--encoding",
            "utf-8",
            &full_url,
        ])
        .output()
        .map_err(|e| format!("Gagal menjalankan yt-dlp: {}", e))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Kesalahan yt-dlp: {}", err));
    }

    let stdout = String::from_utf8(output.stdout)
        .map_err(|e| format!("Keluaran yt-dlp bukan UTF-8 yang valid: {}", e))?;
    let title = stdout
        .lines()
        .next()
        .ok_or("Judul tidak ditemukan")?
        .trim()
        .to_string();

    Ok(title)
}

#[command]
async fn get_audio_stream(url: String) -> Result<AudioStream, String> {
    let full_url = if url.starts_with("http") {
        url
    } else {
        format!("https://youtube.com/watch?v={}", url)
    };

    // 命中缓存直接返回（同一视频秒开，避免重复跑 yt-dlp 解析）
    if let Ok(guard) = AUDIO_CACHE.lock() {
        if let Some(map) = guard.as_ref() {
            if let Some(hit) = map.get(&full_url) {
                return Ok(hit.clone());
            }
        }
    }

    let output = with_js_runtime(ytdlp_cmd())
        .args([
            "-f",
            // 优先 m4a/AAC（WebKit 对 AAC 的 seek 支持完善），回退到其他音频。
            // 注意：不能用 webm/opus，Tauri 的 WebKit 对 opus 流 seek（拖动进度条）后
            // 缓冲恢复支持差 → 跳到中间会无声。m4a 是最稳的。
            "bestaudio[ext=m4a]/bestaudio",
            "--print",
            "title",
            "--print",
            "url",
            "--print",
            "uploader",
            "--print",
            "duration",
            "--no-playlist",
            "--encoding",
            "utf-8",
            &full_url,
        ])
        .output()
        .map_err(|e| format!("Gagal menjalankan yt-dlp: {}", e))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Kesalahan yt-dlp: {}", err));
    }

    let stdout = String::from_utf8(output.stdout)
        .map_err(|e| format!("Keluaran yt-dlp bukan UTF-8 yang valid: {}", e))?;
    let mut lines = stdout.lines();
    // yt-dlp --print 顺序：title | url | uploader | duration
    let title = lines.next().ok_or("Judul tidak ditemukan")?.trim().to_string();
    let audio_url = lines.next().ok_or("URL audio tidak ditemukan")?.trim().to_string();
    let author = lines.next().unwrap_or("").trim().to_string();
    let duration_str = lines.next().unwrap_or("0").trim();
    // duration 可能是纯秒数（如 "240"）或 "4:00" / "1:02:33" 格式
    let duration: u64 = duration_str
        .parse()
        .unwrap_or_else(|_| parse_duration(duration_str));

    let stream = AudioStream { url: audio_url, title, author, duration };
    // 写入缓存，同一视频下次播放秒开
    if let Ok(mut guard) = AUDIO_CACHE.lock() {
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(full_url, stream.clone());
    }
    Ok(stream)
}

/// 显示/隐藏独立音乐播放器窗口（macOS 上转成 NSPanel，其他平台直接显示/隐藏）。
#[tauri::command]
fn show_player(app: tauri::AppHandle) -> Result<(), String> {
    // 通知主窗口：音乐播放器打开 → 猫戴上耳机
    let _ = app.emit("player-open", ());
    #[cfg(target_os = "macos")]
    {
        if let Some(window) = app.get_webview_window("player") {
            if let Ok(panel) = window.to_panel::<BasicPanel>() {
                panel.show_and_make_key();
                return Ok(());
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(window) = app.get_webview_window("player") {
            // Di X11/KWin, show() bisa diabaikan kalau jendela pernah
            // dibuat dengan visible:false lalu state internal Tauri masih
            // menganggapnya terlihat. Siklus hide+show memaksa MapRequest
            // baru sehingga panel pemutar benar-benar muncul.
            let _ = window.hide();
            let _ = window.show();
            let _ = window.set_focus();
            return Ok(());
        }
    }
    Err("player window not ready".into())
}

/// ✕ 完全退出播放器：停止音频 + 隐藏窗口。再次点「音乐」重新打开。
#[tauri::command]
fn close_player(app: tauri::AppHandle) -> Result<(), String> {
    // 通知前端停止音频并清空播放器
    let _ = app.emit("player-exit", ());
    if let Some(window) = app.get_webview_window("player") {
        let _ = window.hide();
        return Ok(());
    }
    Err("player window not ready".into())
}

/// （-）最小化到后台：仅隐藏窗口，音频继续后台播放。
/// 再次点「音乐」即可恢复窗口控制。
#[tauri::command]
fn minimize_player(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("player") {
        let _ = window.hide();
        return Ok(());
    }
    Err("player window not ready".into())
}

/// 前端上报「猫在窗口内的命中矩形」（逻辑像素，相对窗口左上角）。
/// 由 canvas 非透明像素包围盒计算，每 ~100ms 上报一次；Rust 侧据此动态
/// 切换 set_ignore_cursor_events，实现"透明穿透、猫体可交互"。
#[tauri::command]
fn set_pet_hitbox(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    state: tauri::State<'_, CatHitbox>,
) {
    let mut guard = state.0.lock().unwrap();
    let next = if width > 0.0 && height > 0.0 {
        Some((x, y, width, height))
    } else {
        None
    };
    *guard = next;
}

/// 前端通知是否正在拖拽窗口（pointerdown=true / pointerup|pointercancel=false）。
#[tauri::command]
fn set_window_dragging(dragging: bool, state: tauri::State<'_, WindowDragging>) {
    *state.0.lock().unwrap() = dragging;
}

/// Ganti area input jendela kucing: "cat" = hanya badan kucing (klik tembus
/// di sekitarnya), "full" = seluruh jendela (dialog/pomodoro butuh tombol).
#[tauri::command]
fn set_pet_input_mode(app: tauri::AppHandle, mode: String, state: tauri::State<'_, PetInputMode>) {
    let mode = if mode == "full" { "full" } else { "cat" }.to_string();
    *state.0.lock().unwrap() = mode.clone();
    if let Some(window) = app.get_webview_window("main") {
        let scale = load_settings().scale;
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            apply_pet_input_shape(&win, &mode, scale);
        });
    }
}

#[tauri::command]
fn get_settings() -> AppSettings {
    let mut settings = load_settings();
    settings.autostart = startup_enabled();
    settings
}

#[tauri::command]
fn save_settings(app: tauri::AppHandle, mut settings: AppSettings) -> Result<AppSettings, String> {
    settings.normalize();
    save_settings_file(&settings)?;

    // Autostart: tulis/hapus ~/.config/autostart/comnyang.desktop.
    set_startup(settings.autostart)?;
    *app.state::<StartupEnabled>().0.lock().unwrap() = settings.autostart;

    // Selalu di atas + sinkronkan centang tray.
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_always_on_top(settings.always_on_top);
        let scale = settings.scale;
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            apply_pet_input_shape(&win, "cat", scale);
        });
    }
    *app.state::<AlwaysOnTop>().0.lock().unwrap() = settings.always_on_top;
    sync_pin_checks(&app, settings.always_on_top);

    let _ = app.emit("settings-changed", &settings);
    Ok(settings)
}

/// Ubah tinggi jendela kucing untuk memuat bubble notifikasi panjang.
/// Kucing dijangkar ke tepi bawah, jadi jendela tumbuh ke atas dan posisi
/// layar kucing tidak bergeser (kecuali mentok tepi atas work area).
#[tauri::command]
fn resize_pet_window(app: tauri::AppHandle, height: f64) -> Result<(), String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("main window not ready".into());
    };
    let target = height.clamp(WINDOW_HEIGHT, MAX_PET_WINDOW_HEIGHT);
    let mode = app.state::<PetInputMode>().0.lock().unwrap().clone();
    let scale_setting = load_settings().scale;
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        let window = win;
        let scale = window.scale_factor().unwrap_or(1.0);
        let old_pos = window.outer_position().ok();
        let old_size = window.outer_size().ok();
        let old_h = old_size
            .map(|s| s.height as f64 / scale)
            .unwrap_or(WINDOW_HEIGHT);

        // Jangan pernah lebih tinggi dari work area (panel KDE dihitung).
        let mut target = target;
        let area = work_area_for(&window);
        if let Some((_, _, _, ah)) = area {
            target = target.min(ah as f64 / scale);
        }
        if (target - old_h).abs() < 0.5 {
            apply_pet_input_shape(&window, &mode, scale_setting);
            return;
        }

        let _ = window.set_size(Size::Logical(LogicalSize::new(WINDOW_WIDTH, target)));
        if let (Some(pos), Some((_ax, ay, _aw, ah))) = (old_pos, area) {
            let delta = target - old_h;
            // X tidak boleh di-clamp ke work area: jendela lebih lebar dari
            // kucing, jadi saat kucing menempel di sisi kiri/kanan layar,
            // posisi jendela memang negatif/melewati tepi. Meng-clamp X di
            // sini akan menggeser kucing setiap bubble muncul/hilang.
            let x = pos.x;
            let h = (target * scale).round() as i32;
            let max_y = ay + ah - h;
            // Kalau jendela sudah mentok atas, jangkar tepi atas: bubble
            // tumbuh ke bawah dan kucing kembali ke tepi atas saat bubble
            // mengecil. Di posisi lain, jangkar tepi bawah agar kucing tidak
            // bergeser di layar.
            let at_top = pos.y <= ay + 1;
            let y = if at_top {
                ay
            } else {
                (pos.y - (delta * scale).round() as i32)
                    .max(ay)
                    .min(max_y.max(ay))
            };
            let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
                x, y,
            )));
        }
        apply_pet_input_shape(&window, &mode, scale_setting);
    });
    Ok(())
}

/// Hitung posisi jendela + offset kucing agar pusat kucing (logical screen
/// px) berada sedekat mungkin dengan target, tanpa membuat jendela keluar
/// work area. KWin menahan jendela di dalam layar, jadi sisa gerakan diserap
/// oleh offset di dalam jendela.
fn compute_pet_placement(
    window: &WebviewWindow,
    cat_cx: f64,
    cat_cy: f64,
    scale: f64,
) -> Option<(i32, i32, f64, f64)> {
    let (ax, ay, aw, ah) = work_area_for(window)?;
    let dpr = window.scale_factor().unwrap_or(1.0);
    let size = window.outer_size().ok()?;
    let win_w = size.width as f64;
    let win_h = size.height as f64;
    let cat_w = CAT_SIZE_PX * scale * dpr;
    let cat_h = CAT_SIZE_PX * scale * dpr;
    let cat_cx_px = cat_cx * dpr;
    let cat_cy_px = cat_cy * dpr;

    let max_win_x = (ax as f64 + aw as f64 - win_w).max(ax as f64);
    let max_win_y = (ay as f64 + ah as f64 - win_h).max(ay as f64);
    let win_x = (cat_cx_px - win_w / 2.0).clamp(ax as f64, max_win_x);
    let base_cy = win_h - CAT_BOTTOM_PX * dpr - cat_h / 2.0;
    let win_y = (cat_cy_px - base_cy).clamp(ay as f64, max_win_y);

    let max_off_x = ((win_w - cat_w) / 2.0).max(0.0);
    let off_x = (cat_cx_px - (win_x + win_w / 2.0)).clamp(-max_off_x, max_off_x) / dpr;
    // Kucing boleh naik sampai menyentuh tepi atas jendela. Saat itu bubble
    // otomatis dipindah ke bawah kucing oleh frontend.
    let max_up = ((win_h - CAT_BOTTOM_PX * dpr - cat_h) / dpr).max(0.0);
    let off_y = ((win_y + base_cy - cat_cy_px) / dpr).clamp(-CAT_BOTTOM_PX, max_up);

    Some((win_x.round() as i32, win_y.round() as i32, off_x, off_y))
}

/// Terapkan offset kucing + beri tahu frontend lewat event `pet-offset`.
fn commit_pet_offset(app: &tauri::AppHandle, window: &WebviewWindow, off_x: f64, off_y: f64, scale: f64) {
    *app.state::<PetOffset>().0.lock().unwrap() = (off_x, off_y);
    let _ = app.emit(
        "pet-offset",
        serde_json::json!({ "x": off_x, "y": off_y }),
    );
    let mode = app.state::<PetInputMode>().0.lock().unwrap().clone();
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        apply_pet_input_shape(&win, &mode, scale);
    });
}

/// Geser kucing ke pusat layar (logical px). Dipakai drag dan endpoint debug.
#[tauri::command]
fn drag_pet_to(
    app: tauri::AppHandle,
    cat_cx: f64,
    cat_cy: f64,
) -> Result<serde_json::Value, String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("main window not ready".into());
    };
    let scale = load_settings().scale;
    let Some((x, y, off_x, off_y)) = compute_pet_placement(&window, cat_cx, cat_cy, scale)
    else {
        return Err("work area unavailable".into());
    };
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x, y)));
    commit_pet_offset(&app, &window, off_x, off_y, scale);
    Ok(serde_json::json!({ "x": off_x, "y": off_y }))
}

/// Offset kucing saat ini (CSS px). Frontend memakainya saat startup agar
/// posisi hasil drag tidak hilang kalau event pet-offset terlewat.
#[tauri::command]
fn get_pet_offset(app: tauri::AppHandle) -> serde_json::Value {
    let (x, y) = {
        let state = app.state::<PetOffset>();
        let guard = state.0.lock().unwrap();
        *guard
    };
    serde_json::json!({ "x": x, "y": y })
}

/// Simpan offset kucing (dipakai saat skala berubah / koreksi manual).
#[tauri::command]
fn set_pet_offset(
    app: tauri::AppHandle,
    x: f64,
    y: f64,
) -> Result<serde_json::Value, String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("main window not ready".into());
    };
    let scale = load_settings().scale;
    let dpr = window.scale_factor().unwrap_or(1.0);
    let logical_w = window
        .inner_size()
        .map(|s| s.width as f64 / dpr)
        .unwrap_or(WINDOW_WIDTH);
    let max_x = ((logical_w - CAT_SIZE_PX * scale) / 2.0).max(0.0);
    let logical_h = window
        .inner_size()
        .map(|s| s.height as f64 / dpr)
        .unwrap_or(WINDOW_HEIGHT);
    let max_up = (logical_h - CAT_BOTTOM_PX - CAT_SIZE_PX * scale).max(0.0);
    let off_x = x.clamp(-max_x, max_x);
    let off_y = y.clamp(-CAT_BOTTOM_PX, max_up);
    commit_pet_offset(&app, &window, off_x, off_y, scale);
    Ok(serde_json::json!({ "x": off_x, "y": off_y }))
}

#[tauri::command]
fn show_settings(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.unminimize();
        // Panel selalu 540×660 agar dashboard dan footer muat. KWin kadang
        // memulihkan ukuran lama (560px) dari sesi sebelumnya.
        let _ = window.set_size(Size::Logical(LogicalSize::new(SETTINGS_WIDTH, SETTINGS_HEIGHT)));
        // Panel frameless ini selalu di atas; kucing sementara diturunkan agar
        // tidak menutupi panel saat keduanya sama-sama always-on-top.
        let _ = window.set_always_on_top(true);
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_always_on_top(false);
        }
        let _ = window.show();
        // Posisikan *setelah* window dipetakan: KWin mengabaikan set_position
        // untuk window yang masih hidden, sehingga panel bisa muncul di pojok.
        // Pakai ukuran target karena set_size() belum tentu selesai.
        center_window_sized(&window, SETTINGS_WIDTH, SETTINGS_HEIGHT);
        let _ = window.set_focus();
        return Ok(());
    }
    Err("settings window not ready".into())
}

#[tauri::command]
fn hide_settings(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.hide();
        // Pulihkan status always-on-top kucing sesuai pengaturan pengguna.
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_always_on_top(load_settings().always_on_top);
        }
        return Ok(());
    }
    Err("settings window not ready".into())
}

#[tauri::command]
fn reset_pet_position(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        let mode = app.state::<PetInputMode>().0.lock().unwrap().clone();
        let scale = load_settings().scale;
        *app.state::<PetOffset>().0.lock().unwrap() = (0.0, 0.0);
        let _ = app.emit("pet-offset", serde_json::json!({ "x": 0.0, "y": 0.0 }));
        let _ = window.set_size(Size::Logical(LogicalSize::new(WINDOW_WIDTH, WINDOW_HEIGHT)));
        center_window_sized(&window, WINDOW_WIDTH, WINDOW_HEIGHT);
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            apply_pet_input_shape(&win, &mode, scale);
        });
        return Ok(());
    }
    Err("main window not ready".into())
}

/// Setelah drag, paksa jendela tetap di dalam work area monitor. Tanpa ini
/// jendela bisa tertinggal sebagian di luar layar dan sulit diambil lagi.
#[tauri::command]
fn clamp_pet_window(app: tauri::AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("main window not ready".into());
    };
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        let window = win;
        let Ok(pos) = window.outer_position() else { return; };
        let Ok(size) = window.outer_size() else { return; };
        let Some((ax, ay, aw, ah)) = work_area_for(&window) else { return; };

        // Jendela lebih lebar/tinggi dari kucing (area transparan), jadi clamp
        // berdasarkan kotak kucing — bukan kotak jendela. Dengan begitu kucing
        // bisa menempel ke pojok/sisi layar; jendela transparannya boleh
        // keluar layar tanpa membuat kucing hilang.
        let dpr = window.scale_factor().unwrap_or(1.0);
        let scale = load_settings().scale;
        let cat_w = CAT_SIZE_PX * scale * dpr;
        let cat_h = CAT_SIZE_PX * scale * dpr;
        let cat_x = (size.width as f64 - cat_w) / 2.0;
        let cat_y = size.height as f64 - CAT_BOTTOM_PX * dpr - cat_h;
        let min_x = ax - cat_x.round() as i32;
        let max_x = ax + aw - (cat_x + cat_w).round() as i32;
        let min_y = ay - cat_y.round() as i32;
        let max_y = ay + ah - (cat_y + cat_h).round() as i32;
        let x = pos.x.clamp(min_x, max_x.max(min_x));
        let y = pos.y.clamp(min_y, max_y.max(min_y));
        if x != pos.x || y != pos.y {
            let _ = window.set_position(tauri::Position::Physical(
                tauri::PhysicalPosition::new(x, y),
            ));
        }
        let mode = window
            .app_handle()
            .state::<PetInputMode>()
            .0
            .lock()
            .unwrap()
            .clone();
        apply_pet_input_shape(&window, &mode, load_settings().scale);
    });
    Ok(())
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn keep_on_top(state: tauri::State<'_, AppWindow>) {
    if let Some(ref window) = *state.0.lock().unwrap() {
        #[cfg(target_os = "macos")]
        make_panel_float_on_top(window);
        #[cfg(not(target_os = "macos"))]
        let _ = window.set_always_on_top(true);
    }
}

/// JS 调用：让 panel 成为 key window，使 WebView 能接收鼠标点击。
#[tauri::command]
fn make_panel_key(state: tauri::State<'_, AppWindow>) {
    #[cfg(target_os = "macos")]
    if let Some(ref window) = *state.0.lock().unwrap() {
        if let Ok(panel) = window.to_panel::<BasicPanel>() {
            panel.make_key_window();
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = state;
}

// 显示/隐藏独立喝水记录面板（macOS 上用 NSPanel，其他平台直接显示窗口）。前端通过
// invoke 调用这两个命令即可打开/关闭大面板，无需抢占小猫主窗口空间。
#[tauri::command]
fn show_water_log(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(window) = app.get_webview_window("water-log") {
            if let Ok(panel) = window.to_panel::<BasicPanel>() {
                panel.show_and_make_key();
                return Ok(());
            }
        }
    }
    // Windows/Linux：直接显示窗口
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(window) = app.get_webview_window("water-log") {
            let _ = window.show();
            let _ = window.set_focus();
            return Ok(());
        }
    }
    Err("panel not ready".into())
}

#[tauri::command]
fn hide_water_log(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(window) = app.get_webview_window("water-log") {
            if let Ok(panel) = window.to_panel::<BasicPanel>() {
                panel.hide();
            }
        }
    }
    // Windows/Linux：直接隐藏窗口
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(window) = app.get_webview_window("water-log") {
            let _ = window.hide();
        }
    }
    Ok(())
}

#[tauri::command]
fn set_panel_expanded(
    expanded: bool,
    state: tauri::State<'_, AppWindow>,
    expanded_state: tauri::State<'_, PanelExpanded>,
) -> Result<(), String> {
    let mut guard = expanded_state.0.lock().unwrap();
    if *guard == expanded {
        return Ok(());
    }

    if let Some(ref window) = *state.0.lock().unwrap() {
        set_window_panel_mode(window, expanded).map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        make_panel_float_on_top(window);
    }

    *guard = expanded;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // macOS 需要 builder 可变（注册 NSPanel 插件）；Windows/Linux 上不用可变。
    // 用 cfg_attr 消除非 macOS 的 unused_mut 警告又不影响 macOS 的可变需求。
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut builder = tauri::Builder::default();

    // macOS 专属：NSPanel 插件（全屏覆盖）
    #[cfg(target_os = "macos")]
    {
        builder = builder.plugin(tauri_nspanel::init());
    }

    builder
        .manage(AppWindow(Mutex::new(None)))
        .manage(PanelExpanded(Mutex::new(false)))
        .manage(RadialPayload(Mutex::new(None)))
        .manage(CatHitbox(Mutex::new(None)))
        .manage(WindowDragging(Mutex::new(false)))
        .manage(CursorPassThrough(Mutex::new(false)))
        .manage(PetInputMode(Mutex::new("cat".to_string())))
        .manage(PetOffset(Mutex::new((0.0, 0.0))))
        .manage(AlwaysOnTop(Mutex::new(true)))
        .manage(TrayPinItem(Mutex::new(None)))
        // 开机自启：Linux 读取 ~/.config/autostart/comnyang.desktop 的真实状态；
        // macOS 保持默认开启（首次运行写入 LaunchAgent）。
        .manage(StartupEnabled(Mutex::new(if cfg!(target_os = "macos") {
            true
        } else {
            startup_enabled()
        })))
        .invoke_handler(tauri::generate_handler![
            keep_on_top,
            show_radial_menu,
            hide_radial_menu,
            get_radial_state,
            radial_ready,
            radial_boot_ready,
            radial_action,
            make_panel_key,
            set_panel_expanded,
            show_water_log,
            hide_water_log,
            set_pet_hitbox,
            set_window_dragging,
            set_pet_input_mode,
            drag_pet_to,
            set_pet_offset,
            get_pet_offset,
            get_settings,
            save_settings,
            resize_pet_window,
            show_settings,
            hide_settings,
            reset_pet_position,
            clamp_pet_window,
            quit_app,
            search_youtube,
            get_audio_stream,
            get_video_title,
            show_player,
            close_player,
            minimize_player
        ])
        .on_menu_event(menu_event_handler)
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // Menu radial: petakan sekali sejak awal dengan opacity sangat
            // kecil. WebKitGTK melukis hitam satu frame saat jendela baru
            // dipetakan; dengan memetakannya di awal lalu membiarkannya
            // transparan, klik kanan tidak pernah memicu map ulang.
            #[cfg(target_os = "linux")]
            if let Some(radial) = app.get_webview_window("radial") {
                let _ = radial.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
                if let Ok(win) = radial.gtk_window() {
                    use gtk::prelude::*;
                    win.realize();
                    if let Some(gdk_window) = win.window() {
                        gdk_window.set_opacity(0.01);
                    }
                }
                let _ = radial.set_focusable(false);
                let _ = radial.set_ignore_cursor_events(true);
                let _ = radial.show();
                let _ = radial.set_ignore_cursor_events(true);
                if let Ok(Some(monitor)) = app.primary_monitor() {
                    let pos = monitor.position();
                    let size = monitor.size();
                    let _ = radial.set_position(tauri::PhysicalPosition::new(pos.x, pos.y));
                    let _ = radial.set_size(tauri::PhysicalSize::new(size.width, size.height));
                }
                let _ = radial.set_always_on_top(true);
            }

            // 开机自启：默认开启（若 LaunchAgent 尚未写入则自动写入）。
            // 这样用户无需手动勾选，安装后即默认随系统启动。
            {
                let enabled = *app.state::<StartupEnabled>().0.lock().unwrap();
                if enabled {
                    let _ = set_startup(true);
                }
            }

            // 独立喝水记录面板：tauri.conf.json 预注册的透明无边框 water-log 窗口
            // 在此转成 NSPanel（与 main 同一路径，绝不用 PanelBuilder——它在已有
            // panel 的应用里创建第二个 panel 会在 did_finish_launching 处 panic）。
            // 默认隐藏；前端点「喝水提醒」时通过 show_water_log 命令显示。
            #[cfg(target_os = "macos")]
            {
                if let Some(window) = app.get_webview_window("water-log") {
                    make_panel_float_on_top(&window);
                    if let Ok(panel) = window.to_panel::<BasicPanel>() {
                        panel.hide();
                    }
                }
            }

            // 独立音乐播放器窗口：与 water-log 同一路径，转成 NSPanel 并默认隐藏；
            // 前端右键菜单「音乐」通过 show_player 命令显示。
            #[cfg(target_os = "macos")]
            {
                if let Some(window) = app.get_webview_window("player") {
                    make_panel_float_on_top(&window);
                    if let Ok(panel) = window.to_panel::<BasicPanel>() {
                        panel.hide();
                    }
                }
            }

            // Linux: WebKitGTK memblokir audio sampai ada klik pertama.
            // Kucing ini jarang diklik sebelum notifikasi datang, jadi
            // izinkan autoplay agar meong pertama tetap berbunyi.
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.with_webview(|webview| {
                    use webkit2gtk::{SettingsExt, WebViewExt};
                    let view = webview.inner();
                    if let Some(settings) = view.settings() {
                        settings.set_media_playback_requires_user_gesture(false);
                    }
                });
            }

            // Menu radial: Alt+F4 / close request cukup menyembunyikan
            // overlay, bukan menutup aplikasi.
            if let Some(radial_window) = app.get_webview_window("radial") {
                let handle = app.handle().clone();
                radial_window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        hide_radial_now(&handle);
                    }
                });
            }

            // Panel pengaturan: tombol close hanya menyembunyikan, bukan
            // mematikan aplikasi. Aplikasi keluar lewat menu "Keluar".
            if let Some(settings_window) = app.get_webview_window("settings") {
                let win = settings_window.clone();
                settings_window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = win.hide();
                        // Tutup via judul/Alt+F4 juga harus memulihkan kucing.
                        if let Some(main) = win.app_handle().get_webview_window("main") {
                            let _ = main.set_always_on_top(load_settings().always_on_top);
                        }
                    }
                });
            }

            if let Some(window) = app.get_webview_window("main") {
                app.state::<AppWindow>()
                    .0
                    .lock()
                    .unwrap()
                    .replace(window.clone());

                #[cfg(target_os = "macos")]
                make_panel_float_on_top(&window);

                #[cfg(target_os = "macos")]
                if let Ok(panel) = window.to_panel::<BasicPanel>() {
                    panel.show_and_make_key();
                }

                // 光标轮询：macOS 用 CoreGraphics、Windows 用 GetCursorPos，
                // 都推送 cursor-position 事件驱动眼睛转动 + 身体形变。
                start_refresh_loop(app.handle().clone());

                // 初始窗口 = 固定 260×305，启动后永不 resize/移动。
                let _ = window.set_size(Size::Logical(LogicalSize::new(WINDOW_WIDTH, WINDOW_HEIGHT)));
                center_window_sized(&window, WINDOW_WIDTH, WINDOW_HEIGHT);
                let _ = window.show();
                let _ = window.set_focus();
            }

            let (tray_menu, pin_item) = build_tray_menu(app.handle())?;
            app.state::<TrayPinItem>()
                .0
                .lock()
                .unwrap()
                .replace(pin_item);
            TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().cloned().expect("no window icon"))
                .icon_as_template(true)
                .tooltip(format!("Comnyang kucing piksel v{}", APP_VERSION))

                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(menu_event_handler)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            #[cfg(target_os = "macos")]
                            make_panel_float_on_top(&window);
                        }
                    }
                })
                .build(app)?;

            let handle = app.handle().clone();
            std::thread::spawn(move || {
                match Tap::new() {
                    Ok(tap) => {
                        for event in tap.iter() {
                            // KeyRepeat ikut dihitung supaya menahan tombol
                            // (backspace/panah) juga memanaskan kucing,
                            // bukan hanya ketikan naik-turun.
                            if matches!(
                                event.kind,
                                EventKind::KeyDown(_) | EventKind::KeyRepeat(_)
                            ) {
                                let _ = handle.emit("typing", ());
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!(
                            "Failed to start global keyboard listener. Check macOS Accessibility permission: {err}"
                        );
                        // Do not open System Settings from the listener thread. On some macOS
                        // versions that re-entrant launch can terminate the panel process before
                        // the pet window becomes visible. The tray/context menu remains usable,
                        // and the permission can be granted manually for this stable app id.
                        let _ = handle.emit(
                            "show-toast",
                            "Izinkan aksesibilitas/pemantauan input di pengaturan sistem, lalu jalankan ulang Comnyang",
                        );
                    }
                }
            });

            // Notifikasi desktop + endpoint OpenCode (khusus Linux).
            #[cfg(target_os = "linux")]
            {
                start_notification_monitor(app.handle().clone());
                start_notify_endpoint(app.handle().clone());
                start_volume_monitor(app.handle().clone());
                start_brightness_monitor(app.handle().clone());
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}