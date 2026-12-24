// Frees Win+V from Windows' own clipboard history, as in src/main/winkey.js:
// Explorer skips every Win+<letter> listed in the per-user DisabledHotkeys
// value, which it reads at startup.
use std::os::windows::process::CommandExt;
use std::process::Command;

const KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced";
const VALUE: &str = "DisabledHotkeys";
const NO_WINDOW: u32 = 0x0800_0000;

fn run(program: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(program).args(args).creation_flags(NO_WINDOW).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

// Adds or removes "V", leaving other letters the user may have set alone.
pub fn set_win_v_freed(freed: bool) -> Result<bool, String> {
    let current = run("reg.exe", &["query", KEY, "/v", VALUE])
        .and_then(|out| {
            let line = out.lines().find(|l| l.trim_start().starts_with(VALUE))?;
            line.split_whitespace().nth(2).map(String::from)
        })
        .unwrap_or_default();
    let others: String = current.chars().filter(|c| !c.eq_ignore_ascii_case(&'v')).collect();
    let next = if freed { others + "V" } else { others };
    if next == current {
        return Ok(false);
    }
    let done = if next.is_empty() {
        run("reg.exe", &["delete", KEY, "/v", VALUE, "/f"])
    } else {
        run("reg.exe", &["add", KEY, "/v", VALUE, "/t", "REG_EXPAND_SZ", "/d", &next, "/f"])
    };
    done.map(|_| true).ok_or_else(|| "Không sửa được registry".into())
}

pub fn restart_explorer() {
    let _ = run("taskkill.exe", &["/f", "/im", "explorer.exe"]);
    let _ = Command::new("explorer.exe").spawn();
}
