//! Windows 来源发现及窗口身份校验；采集前再次核对身份，防止 HWND 重用指向别的窗口。

use super::{CaptureTarget, DiscoveredSource, MAX_VIDEO_SOURCES, clean_title};
use crate::protocol::{
    AnnotationWindow, Capability, ErrorCode, MonitorBounds, VideoSource, VideoSourceKind,
};
use std::collections::HashMap;
use std::sync::Arc;
use windows::Win32::Foundation::{
    CloseHandle, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM, POINT, RECT,
};
use windows::Win32::Graphics::Dwm::{
    DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute,
};
use windows::Win32::Graphics::Gdi::{
    ClientToScreen, EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORENUMPROC,
    MONITORINFOEXW,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForWindow,
    SetThreadDpiAwarenessContext,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GCW_ATOM, GW_HWNDPREV, GWL_EXSTYLE, GWL_STYLE, GetClassLongPtrW, GetClassNameW,
    GetClientRect, GetForegroundWindow, GetWindow, GetWindowLongPtrW, GetWindowPlacement,
    GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
    MONITORINFOF_PRIMARY, WINDOWPLACEMENT, WNDENUMPROC, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_MAXIMIZE, WS_MINIMIZE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};
use windows::core::{BOOL, PWSTR};

#[path = "window_lifetime.rs"]
mod window_lifetime;
use window_lifetime::{WindowLifetime, WindowObserver};

pub(super) use windows::Win32::Foundation::HWND as NativeHwnd;
pub(super) use windows::Win32::Graphics::Gdi::HMONITOR as NativeHmonitor;

pub(crate) fn monitor_and_virtual_bounds(handle: usize) -> Option<(RECT, RECT)> {
    let _dpi_context = ThreadDpiAwarenessContext::per_monitor_v2().ok()?;
    let monitor = HMONITOR(handle as *mut std::ffi::c_void);
    if monitor.is_invalid() {
        return None;
    }
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if !unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }.as_bool() {
        return None;
    }
    let x = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let y = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    let height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
    if width <= 1 || height <= 1 {
        return None;
    }
    Some((
        info.monitorInfo.rcMonitor,
        RECT {
            left: x,
            top: y,
            right: x.saturating_add(width),
            bottom: y.saturating_add(height),
        },
    ))
}

#[derive(Clone, Debug)]
pub(crate) struct WindowIdentity {
    lifetime: Arc<WindowLifetime>,
    process_id: u32,
    thread_id: u32,
    process_creation_time: u64,
    class_atom: usize,
    class_name: String,
    style: isize,
    extended_style: isize,
}

const MAX_CALLBACK_SOURCES: usize = MAX_VIDEO_SOURCES;

pub(super) struct WindowsDiscovery {
    client_process_id: u32,
    observer: WindowObserver,
}

impl WindowsDiscovery {
    pub(super) fn new() -> Result<Self, ErrorCode> {
        let client_process_id = parent_process_id().ok_or(ErrorCode::SourceDiscoveryFailed)?;
        Ok(Self {
            client_process_id,
            observer: WindowObserver::new()?,
        })
    }

    pub(super) fn capability(&self) -> Capability {
        Capability {
            available: true,
            reason: "available",
        }
    }

    pub(super) fn discover(&mut self) -> Result<Vec<DiscoveredSource>, ErrorCode> {
        let _dpi_awareness = ThreadDpiAwarenessContext::per_monitor_v2()?;
        let mut context = DiscoveryContext {
            sources: Vec::new(),
            helper_process_id: unsafe { GetCurrentProcessId() },
            client_process_id: self.client_process_id,
            client_executable: process_executable(self.client_process_id),
            excluded_processes: HashMap::new(),
            observer: &mut self.observer,
        };
        let context_pointer = &mut context as *mut DiscoveryContext;
        let monitors: MONITORENUMPROC = Some(enumerate_monitor);
        unsafe {
            if !EnumDisplayMonitors(None, None, monitors, LPARAM(context_pointer as isize))
                .as_bool()
            {
                return Err(ErrorCode::SourceDiscoveryFailed);
            }
        }
        let windows: WNDENUMPROC = Some(enumerate_window);
        unsafe {
            EnumWindows(windows, LPARAM(context_pointer as isize))
                .map_err(|_| ErrorCode::SourceDiscoveryFailed)?;
        }
        Ok(context.sources)
    }

    pub(super) fn target_is_valid(&self, target: &CaptureTarget) -> bool {
        match target {
            CaptureTarget::Window(window, identity) => window_matches_identity(*window, identity),
            CaptureTarget::Monitor(monitor) => is_live_monitor(*monitor),
            #[cfg(test)]
            CaptureTarget::Test(_) => false,
        }
    }
}

struct ThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT);

impl ThreadDpiAwarenessContext {
    fn per_monitor_v2() -> Result<Self, ErrorCode> {
        let previous =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        if previous.0.is_null() {
            return Err(ErrorCode::SourceDiscoveryFailed);
        }
        Ok(Self(previous))
    }
}

impl Drop for ThreadDpiAwarenessContext {
    fn drop(&mut self) {
        unsafe { SetThreadDpiAwarenessContext(self.0) };
    }
}

struct DiscoveryContext<'a> {
    sources: Vec<DiscoveredSource>,
    helper_process_id: u32,
    client_process_id: u32,
    client_executable: Option<String>,
    excluded_processes: HashMap<u32, bool>,
    observer: &'a mut WindowObserver,
}

unsafe extern "system" fn enumerate_monitor(
    monitor: HMONITOR,
    _device_context: HDC,
    _monitor_rect: *mut RECT,
    parameter: LPARAM,
) -> BOOL {
    let context = unsafe { &mut *(parameter.0 as *mut DiscoveryContext) };
    if context.sources.len() >= MAX_CALLBACK_SOURCES {
        return BOOL(1);
    }
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if !unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }.as_bool() {
        return BOOL(1);
    }
    let width = info
        .monitorInfo
        .rcMonitor
        .right
        .saturating_sub(info.monitorInfo.rcMonitor.left);
    let height = info
        .monitorInfo
        .rcMonitor
        .bottom
        .saturating_sub(info.monitorInfo.rcMonitor.top);
    if width <= 0 || height <= 0 {
        return BOOL(1);
    }
    let device_name = String::from_utf16_lossy(&info.szDevice);
    context.sources.push(DiscoveredSource {
        source: VideoSource {
            source_id: String::new(),
            kind: VideoSourceKind::Monitor,
            title: clean_title(device_name.trim_end_matches('\0')),
            width: width as u32,
            height: height as u32,
            primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
            minimized: false,
            window_id: None,
            monitor_origin: Some(crate::protocol::MonitorOrigin {
                x: info.monitorInfo.rcMonitor.left,
                y: info.monitorInfo.rcMonitor.top,
            }),
        },
        target: CaptureTarget::Monitor(monitor),
    });
    BOOL(1)
}

unsafe extern "system" fn enumerate_window(window: HWND, parameter: LPARAM) -> BOOL {
    let context = unsafe { &mut *(parameter.0 as *mut DiscoveryContext) };
    if context.sources.len() >= MAX_CALLBACK_SOURCES {
        return BOOL(1);
    }
    if !unsafe { IsWindowVisible(window) }.as_bool() {
        return BOOL(1);
    }
    let mut process_id = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&mut process_id)) };
    let extended_style = unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) };
    // 只在本次快照内缓存，同进程多窗口不重复查路径，避免跨快照复用旧 PID。
    let excluded = *context
        .excluded_processes
        .entry(process_id)
        .or_insert_with(|| {
            should_exclude_window(
                process_id,
                context.helper_process_id,
                context.client_process_id,
            ) || process_executable(process_id).is_some_and(|path| {
                is_client_executable(&path, context.client_executable.as_deref())
            })
        });
    if excluded
        || is_helper_window_style(extended_style)
        || is_shell_window(window)
        || is_cloaked(window)
    {
        return BOOL(1);
    }
    let mut title_buffer = [0u16; 1024];
    let title_length = unsafe { GetWindowTextW(window, &mut title_buffer) };
    if title_length <= 0 {
        return BOOL(1);
    }
    let title = clean_title(&String::from_utf16_lossy(
        &title_buffer[..title_length as usize],
    ));
    if title.is_empty() {
        return BOOL(1);
    }
    let Some(identity) = window_identity(window, context.observer) else {
        return BOOL(1);
    };
    let minimized = unsafe { IsIconic(window) }.as_bool();
    let mut rect = RECT::default();
    if minimized {
        // 最小化时当前矩形可能为空；选择器使用还原尺寸，真实共享仍以首帧为准。
        let mut placement = WINDOWPLACEMENT {
            length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        if unsafe { GetWindowPlacement(window, &mut placement) }.is_err() {
            return BOOL(1);
        }
        rect = placement.rcNormalPosition;
    } else if unsafe { GetWindowRect(window, &mut rect) }.is_err() {
        return BOOL(1);
    }
    let width = rect.right.saturating_sub(rect.left);
    let height = rect.bottom.saturating_sub(rect.top);
    if width <= 0 || height <= 0 {
        return BOOL(1);
    }
    context.sources.push(DiscoveredSource {
        source: VideoSource {
            source_id: String::new(),
            kind: VideoSourceKind::Window,
            title,
            width: width as u32,
            height: height as u32,
            primary: false,
            minimized,
            window_id: Some((window.0 as usize).to_string()),
            monitor_origin: None,
        },
        target: CaptureTarget::Window(window, identity),
    });
    BOOL(1)
}

struct MonitorCheck {
    target: HMONITOR,
    found: bool,
}
fn is_live_monitor(target: HMONITOR) -> bool {
    let mut context = MonitorCheck {
        target,
        found: false,
    };
    let callback: MONITORENUMPROC = Some(find_monitor);
    unsafe {
        EnumDisplayMonitors(
            None,
            None,
            callback,
            LPARAM(&mut context as *mut _ as isize),
        )
        .as_bool()
            && context.found
    }
}
unsafe extern "system" fn find_monitor(
    monitor: HMONITOR,
    _device_context: HDC,
    _monitor_rect: *mut RECT,
    parameter: LPARAM,
) -> BOOL {
    let context = unsafe { &mut *(parameter.0 as *mut MonitorCheck) };
    if monitor == context.target {
        context.found = true;
        return BOOL(1);
    }
    BOOL(1)
}

fn is_shell_window(window: HWND) -> bool {
    let mut class_name = [0u16; 256];
    let length = unsafe { GetClassNameW(window, &mut class_name) };
    if length <= 0 {
        return false;
    }
    matches!(
        String::from_utf16_lossy(&class_name[..length as usize]).as_str(),
        "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
    )
}
fn is_cloaked(window: HWND) -> bool {
    let mut cloaked = 0u32;
    unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut _,
            std::mem::size_of_val(&cloaked) as u32,
        )
    }
    .map(|_| cloaked != 0)
    .unwrap_or(true)
}

fn window_identity(window: HWND, observer: &mut WindowObserver) -> Option<WindowIdentity> {
    let lifetime = observer.watch(window)?;
    let fingerprint = read_window_fingerprint(window)?;
    Some(WindowIdentity {
        lifetime,
        process_id: fingerprint.process_id,
        thread_id: fingerprint.thread_id,
        process_creation_time: fingerprint.process_creation_time,
        class_atom: fingerprint.class_atom,
        class_name: fingerprint.class_name,
        style: stable_window_style(fingerprint.style),
        extended_style: fingerprint.extended_style,
    })
}

pub(crate) fn window_matches_identity(window: HWND, identity: &WindowIdentity) -> bool {
    if !unsafe { IsWindow(Some(window)) }.as_bool() || !identity.lifetime.valid() {
        return false;
    }
    read_window_fingerprint(window).is_some_and(|current| {
        current.process_id == identity.process_id
            && current.thread_id == identity.thread_id
            && current.process_creation_time == identity.process_creation_time
            && current.class_atom == identity.class_atom
            && current.class_name == identity.class_name
            && stable_window_style(current.style) == identity.style
            && current.extended_style == identity.extended_style
    })
}

pub(super) fn window_video_target(
    window: HWND,
    identity: &WindowIdentity,
) -> Result<crate::protocol::ReservedVideoTarget, ErrorCode> {
    if !window_matches_identity(window, identity) {
        return Err(ErrorCode::InvalidRequest);
    }
    let executable =
        process_executable(identity.process_id).ok_or(ErrorCode::SourceDiscoveryFailed)?;
    // 读取程序路径后再次核对实例，分类结果不能绑定到复用的 PID 或窗口。
    if !window_matches_identity(window, identity) {
        return Err(ErrorCode::InvalidRequest);
    }
    Ok(crate::protocol::ReservedVideoTarget::Window {
        window_id: (window.0 as usize).to_string(),
        lifetime_name: identity.lifetime.name.clone(),
        process_id: identity.process_id,
        process_creation_time: identity.process_creation_time.to_string(),
        minimized: unsafe { IsIconic(window) }.as_bool()
            || !unsafe { IsWindowVisible(window) }.as_bool(),
        requires_window_capture: prefers_game_window_capture(&executable, &identity.class_name),
        requires_elevation: requires_capture_elevation(identity.process_id)?,
        executable,
    })
}

pub(super) fn annotation_window(
    window: HWND,
    identity: &WindowIdentity,
    overlay: Option<usize>,
) -> Option<AnnotationWindow> {
    const MAX_OCCLUSION_WINDOWS: usize = 128;
    let _dpi_context = ThreadDpiAwarenessContext::per_monitor_v2().ok()?;
    if unsafe { GetForegroundWindow() } != window
        || !unsafe { IsWindowVisible(window) }.as_bool()
        || unsafe { IsIconic(window) }.as_bool()
        || is_cloaked(window)
        || !window_matches_identity(window, identity)
    {
        return None;
    }

    let mut client = RECT::default();
    unsafe { GetClientRect(window, &mut client) }.ok()?;
    let mut origin = POINT {
        x: client.left,
        y: client.top,
    };
    let mut end = POINT {
        x: client.right,
        y: client.bottom,
    };
    if !unsafe { ClientToScreen(window, &mut origin) }.as_bool()
        || !unsafe { ClientToScreen(window, &mut end) }.as_bool()
        || end.x - origin.x < 2
        || end.y - origin.y < 2
    {
        return None;
    }
    let mut frame = RECT::default();
    // WGC 会把超出 DWM 帧左上角的裁切起点夹回帧内，遇到这种来源不能用客户区原点。
    unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut frame as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
    }
    .ok()?;
    if origin.x < frame.left || origin.y < frame.top {
        return None;
    }

    // 前台窗口仍可能被不抢焦点的置顶窗遮挡。只排除本次自己的绘图窗。
    let mut above = window;
    for _ in 0..MAX_OCCLUSION_WINDOWS {
        let Ok(next) = (unsafe { GetWindow(above, GW_HWNDPREV) }) else {
            let dpi = unsafe { GetDpiForWindow(window) };
            if dpi == 0 || unsafe { GetForegroundWindow() } != window || !identity.lifetime.valid()
            {
                return None;
            }
            return Some(AnnotationWindow {
                bounds: MonitorBounds {
                    x: origin.x,
                    y: origin.y,
                    width: end.x - origin.x,
                    height: end.y - origin.y,
                },
                dpi,
            });
        };
        above = next;
        if overlay == Some(above.0 as usize)
            || !unsafe { IsWindowVisible(above) }.as_bool()
            || unsafe { IsIconic(above) }.as_bool()
            || is_cloaked(above)
        {
            continue;
        }
        let mut bounds = RECT::default();
        unsafe { GetWindowRect(above, &mut bounds) }.ok()?;
        if bounds.left < end.x
            && bounds.top < end.y
            && bounds.right > origin.x
            && bounds.bottom > origin.y
        {
            return None;
        }
    }
    None
}

fn prefers_game_window_capture(executable: &str, class_name: &str) -> bool {
    let path = std::path::Path::new(executable);
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    // PEAK 的游戏采集曾连续收不到首帧，同一窗口已验证可用 WGC。
    if name.eq_ignore_ascii_case("peak.exe") {
        return path
            .parent()
            .and_then(|dir| dir.file_name())
            .and_then(|dir| dir.to_str())
            .is_some_and(|dir| dir.eq_ignore_ascii_case("peak"));
    }
    // 饥荒 GLES 渲染器的钩子报告隐藏的 1×1 辅助窗，不能据此授权可见游戏窗。
    class_name == "opengles2.0" && name.eq_ignore_ascii_case("dontstarve_steam_x64.exe")
}

fn requires_capture_elevation(process_id: u32) -> Result<bool, ErrorCode> {
    use windows::Win32::Security::{
        GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    fn elevated(process: HANDLE) -> Option<bool> {
        let mut token = HANDLE::default();
        unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.ok()?;
        let mut value = TOKEN_ELEVATION::default();
        let mut size = 0;
        let result = unsafe {
            GetTokenInformation(
                token,
                TokenElevation,
                Some((&mut value as *mut TOKEN_ELEVATION).cast()),
                std::mem::size_of_val(&value) as u32,
                &mut size,
            )
        };
        let _ = unsafe { CloseHandle(token) };
        result.ok().map(|()| value.TokenIsElevated != 0)
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id) }
        .map_err(|_| ErrorCode::SourceDiscoveryFailed)?;
    let target = elevated(process);
    let _ = unsafe { CloseHandle(process) };
    let current = elevated(unsafe { GetCurrentProcess() });
    target
        .zip(current)
        .map(|(target, current)| target && !current)
        .ok_or(ErrorCode::SourceDiscoveryFailed)
}

pub(super) fn monitor_video_target(
    monitor: HMONITOR,
) -> Result<crate::protocol::ReservedVideoTarget, ErrorCode> {
    let _dpi_context = ThreadDpiAwarenessContext::per_monitor_v2()?;
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if !is_live_monitor(monitor)
        || !unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }.as_bool()
    {
        return Err(ErrorCode::InvalidRequest);
    }
    let rect = info.monitorInfo.rcMonitor;
    Ok(crate::protocol::ReservedVideoTarget::Monitor {
        monitor_name: String::from_utf16_lossy(&info.szDevice)
            .trim_end_matches('\0')
            .to_owned(),
        monitor_bounds: crate::protocol::MonitorBounds {
            x: rect.left,
            y: rect.top,
            width: rect.right - rect.left,
            height: rect.bottom - rect.top,
        },
    })
}

fn stable_window_style(style: isize) -> isize {
    style & !(WS_MINIMIZE.0 as isize | WS_MAXIMIZE.0 as isize)
}

fn should_exclude_window(process_id: u32, helper_process_id: u32, client_process_id: u32) -> bool {
    process_id == helper_process_id || process_id == client_process_id
}

fn is_client_executable(path: &str, current_client: Option<&str>) -> bool {
    path.rsplit(['\\', '/'])
        .next()
        .is_some_and(|name| name.eq_ignore_ascii_case("LycanSync.exe"))
        || current_client.is_some_and(|client| path.eq_ignore_ascii_case(client))
}

fn process_executable(process_id: u32) -> Option<String> {
    let process =
        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id) }.ok()?;
    let mut path = vec![0u16; 32768];
    let mut length = path.len() as u32;
    let queried = unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(path.as_mut_ptr()),
            &mut length,
        )
    };
    let closed = unsafe { CloseHandle(process) };
    (queried.is_ok() && closed.is_ok()).then(|| String::from_utf16_lossy(&path[..length as usize]))
}

fn is_helper_window_style(extended_style: isize) -> bool {
    let helper_style_bits = WS_EX_TOOLWINDOW.0 as isize | WS_EX_NOACTIVATE.0 as isize;
    extended_style & helper_style_bits != 0
}

fn parent_process_id() -> Option<u32> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.ok()?;
    if snapshot == INVALID_HANDLE_VALUE {
        return None;
    }
    struct Snapshot(HANDLE);
    impl Drop for Snapshot {
        fn drop(&mut self) {
            let _ = unsafe { CloseHandle(self.0) };
        }
    }
    let _snapshot = Snapshot(snapshot);
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let helper_process_id = unsafe { GetCurrentProcessId() };
    if unsafe { Process32FirstW(snapshot, &mut entry) }.is_err() {
        return None;
    }
    loop {
        if entry.th32ProcessID == helper_process_id {
            return (entry.th32ParentProcessID != 0).then_some(entry.th32ParentProcessID);
        }
        if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
            return None;
        }
    }
}

struct WindowFingerprint {
    process_id: u32,
    thread_id: u32,
    process_creation_time: u64,
    class_atom: usize,
    class_name: String,
    style: isize,
    extended_style: isize,
}

fn read_window_fingerprint(window: HWND) -> Option<WindowFingerprint> {
    if !unsafe { IsWindow(Some(window)) }.as_bool() {
        return None;
    }
    let mut process_id = 0;
    let thread_id = unsafe { GetWindowThreadProcessId(window, Some(&mut process_id)) };
    if process_id == 0 || thread_id == 0 {
        return None;
    }
    let process =
        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id) }.ok()?;
    let mut creation = Default::default();
    let mut exit = Default::default();
    let mut kernel = Default::default();
    let mut user = Default::default();
    let process_time_ok =
        unsafe { GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) }
            .is_ok();
    unsafe { windows::Win32::Foundation::CloseHandle(process) }.ok()?;
    if !process_time_ok {
        return None;
    }

    let mut class_buffer = [0u16; 256];
    let class_length = unsafe { GetClassNameW(window, &mut class_buffer) };
    if class_length <= 0 {
        return None;
    }
    Some(WindowFingerprint {
        process_id,
        thread_id,
        process_creation_time: (u64::from(creation.dwHighDateTime) << 32)
            | u64::from(creation.dwLowDateTime),
        class_atom: unsafe { GetClassLongPtrW(window, GCW_ATOM) },
        class_name: String::from_utf16_lossy(&class_buffer[..class_length as usize]),
        style: unsafe { GetWindowLongPtrW(window, GWL_STYLE) },
        extended_style: unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) },
    })
}

#[cfg(test)]
mod tests {
    use super::{
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_MAXIMIZE, WS_MINIMIZE, is_client_executable,
        is_helper_window_style, prefers_game_window_capture, should_exclude_window,
        stable_window_style,
    };

    #[test]
    fn routes_confirmed_dont_starve_gles_surface_to_window_capture() {
        assert!(prefers_game_window_capture(
            r"D:\Games\dontstarve_steam_x64.exe",
            "opengles2.0"
        ));
        assert!(!prefers_game_window_capture(
            r"D:\Games\other.exe",
            "opengles2.0"
        ));
        assert!(!prefers_game_window_capture(
            r"D:\Games\dontstarve_steam_x64.exe",
            "SDL_app"
        ));
    }

    #[test]
    fn prefers_window_capture_for_peak_game_only() {
        assert!(prefers_game_window_capture(
            r"D:\Steam\common\PEAK\Peak.exe",
            "UnityWndClass"
        ));
        assert!(!prefers_game_window_capture(
            r"D:\Tools\Peak.exe",
            "UnityWndClass"
        ));
        assert!(!prefers_game_window_capture(
            r"D:\Steam\common\PEAK\Other.exe",
            "UnityWndClass"
        ));
    }

    #[test]
    fn window_identity_style_ignores_minimize_and_maximize_bits() {
        let base = 0x1000isize;
        let volatile = WS_MINIMIZE.0 as isize | WS_MAXIMIZE.0 as isize;
        assert_eq!(
            stable_window_style(base),
            stable_window_style(base | volatile)
        );
        assert_ne!(
            stable_window_style(base),
            stable_window_style(base | 0x0004_0000)
        );
    }

    #[test]
    fn excludes_helper_and_parent_client_windows_without_title_matching() {
        assert!(should_exclude_window(20, 10, 20));
        assert!(should_exclude_window(10, 10, 20));
        assert!(!should_exclude_window(30, 10, 20));
    }

    #[test]
    fn excludes_other_installed_and_same_runtime_client_instances() {
        assert!(is_client_executable(
            r"D:\Programs\LycanSync\LycanSync.exe",
            None
        ));
        assert!(is_client_executable(r"E:\Test\LYCANSYNC.EXE", None));
        assert!(is_client_executable(
            r"D:\app\electron.exe",
            Some(r"d:\APP\Electron.exe")
        ));
        assert!(!is_client_executable(
            r"D:\Other\electron.exe",
            Some(r"D:\app\electron.exe")
        ));
        assert!(!is_client_executable(r"D:\Programs\msedge.exe", None));
    }

    #[test]
    fn classifies_tool_and_non_activatable_windows_as_helpers() {
        assert!(is_helper_window_style(WS_EX_TOOLWINDOW.0 as isize));
        assert!(is_helper_window_style(WS_EX_NOACTIVATE.0 as isize));
        assert!(!is_helper_window_style(0));
        // 分层和置顶样式本身不用于判定窗口是否为辅助窗口。
        assert!(!is_helper_window_style(0x0008_0000 | 0x0000_0008));
    }
}
