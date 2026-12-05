use std::io::{self, BufReader};

#[cfg(target_os = "windows")]
mod thumbnail;

fn main() {
    #[cfg(target_os = "windows")]
    if let Some(result) = match std::env::args().nth(1).as_deref() {
        Some("--window-thumbnail") => Some(thumbnail::run()),
        Some("--monitor-thumbnail") => Some(thumbnail::run_monitor()),
        _ => None,
    } {
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    let stdin = io::stdin();
    let stdout = io::stdout();
    if let Err(error) = lycansync_media::run(BufReader::new(stdin.lock()), stdout) {
        // stdout 保持 JSON Lines 协议纯净，进程级故障通过 stderr 诊断。
        eprintln!("media helper stopped: {error}");
        std::process::exit(1);
    }
}
