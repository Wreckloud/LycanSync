use crate::clean_title;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
use windows::Win32::UI::WindowsAndMessaging::{
    GWL_EXSTYLE, GetClassNameW, GetWindowLongPtrW, GetWindowPlacement, GetWindowRect,
    GetWindowTextW, IsIconic, IsWindowVisible, WINDOWPLACEMENT, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

pub struct WindowSource {
    pub title: String,
    pub width: u32,
    pub height: u32,
    pub minimized: bool,
}

pub fn selectable_window(window: HWND) -> Option<WindowSource> {
    if !unsafe { IsWindowVisible(window) }.as_bool()
        || is_helper_window_style(unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) })
        || is_shell_window(window)
        || is_cloaked(window)
    {
        return None;
    }
    let mut title_buffer = [0u16; 1024];
    let title_length = unsafe { GetWindowTextW(window, &mut title_buffer) };
    if title_length <= 0 {
        return None;
    }
    let title = clean_title(&String::from_utf16_lossy(
        &title_buffer[..title_length as usize],
    ));
    if title.is_empty() {
        return None;
    }
    let minimized = unsafe { IsIconic(window) }.as_bool();
    let mut rect = RECT::default();
    if minimized {
        // 最小化时当前矩形可能为空；选择器使用还原尺寸，真实共享仍以首帧为准。
        let mut placement = WINDOWPLACEMENT {
            length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        if unsafe { GetWindowPlacement(window, &mut placement) }.is_err() {
            return None;
        }
        rect = placement.rcNormalPosition;
    } else if unsafe { GetWindowRect(window, &mut rect) }.is_err() {
        return None;
    }
    let width = rect.right.saturating_sub(rect.left);
    let height = rect.bottom.saturating_sub(rect.top);
    if width <= 0 || height <= 0 {
        return None;
    }
    Some(WindowSource {
        title,
        width: width as u32,
        height: height as u32,
        minimized,
    })
}

fn is_helper_window_style(extended_style: isize) -> bool {
    let helper_style_bits = WS_EX_TOOLWINDOW.0 as isize | WS_EX_NOACTIVATE.0 as isize;
    extended_style & helper_style_bits != 0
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

pub fn is_cloaked(window: HWND) -> bool {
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

#[cfg(test)]
mod tests {
    use super::{WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, is_helper_window_style};

    #[test]
    fn classifies_tool_and_non_activatable_windows_as_helpers() {
        assert!(is_helper_window_style(WS_EX_TOOLWINDOW.0 as isize));
        assert!(is_helper_window_style(WS_EX_NOACTIVATE.0 as isize));
        assert!(!is_helper_window_style(0));
        // 分层和置顶样式本身不用于判定窗口是否为辅助窗口。
        assert!(!is_helper_window_style(0x0008_0000 | 0x0000_0008));
    }
}
