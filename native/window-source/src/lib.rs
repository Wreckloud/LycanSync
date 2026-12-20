//! 窗口共享和伴奏共用的窗口筛选，不启动采集或读取画面。

#[cfg(target_os = "windows")]
mod discovery;
#[cfg(target_os = "windows")]
pub use discovery::{WindowSource, is_cloaked, selectable_window};

pub const MAX_TITLE_BYTES: usize = 128;

pub fn clean_title(title: &str) -> String {
    let mut cleaned = String::with_capacity(title.len().min(MAX_TITLE_BYTES));
    for character in title.chars().filter(|character| !character.is_control()) {
        if cleaned.len() + character.len_utf8() > MAX_TITLE_BYTES {
            break;
        }
        cleaned.push(character);
    }
    cleaned
}
