use crate::tokenizer::ToolCall;
use crate::tools::ToolOut;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub static STOP: AtomicBool = AtomicBool::new(false);
static HOOKED: AtomicBool = AtomicBool::new(false);
pub static SESSION: AtomicU64 = AtomicU64::new(0);
static LAST: Mutex<Screen> = Mutex::new(Screen { items: Vec::new(), hidden: Vec::new(), next: 1, windows: Vec::new() });
static LAST_TITLE: Mutex<String> = Mutex::new(String::new());

pub const MARK: &str = "Controls (number role name):";
pub const SAME: &str = "Nothing changed.";
const SHOWN: usize = 48;
const SHOWN_LATER: usize = 30;
const SHOWN_MORE: usize = 40;
const SHOWN_NEXT: usize = 18;

struct Screen {
    items: Vec<(u32, Item)>,
    hidden: Vec<Item>,
    next: u32,
    windows: Vec<String>,
}

#[derive(Clone)]
pub struct Item {
    pub role: &'static str,
    pub name: String,
    pub rect: [i32; 4],
    pub focused: bool,
    pub password: bool,
    pub key: String,
}

pub struct View {
    pub title: String,
    pub items: Vec<Item>,
    pub windows: Vec<String>,
    pub screen: (i32, i32),
    pub origin: (i32, i32),
    pub window: [i32; 4],
    pub note: String,
}

const RISKY: [&str; 26] = [
    "delete", "remove", "erase", "format", "uninstall", "send", "submit", "post", "publish", "purchase", "buy", "pay", "checkout", "order", "transfer", "sign out", "log out", "reset", "wipe", "empty recycle", "permanently", "shut down", "restart", "allow", "grant", "accept",
];

#[path = "desktop_linux.rs"]
mod imp;


pub fn arm() -> u64 {
    let s = SESSION.fetch_add(1, Ordering::SeqCst) + 1;
    STOP.store(false, Ordering::SeqCst);
    if !HOOKED.swap(true, Ordering::SeqCst) {
        imp::start_hook();
    }
    imp::post_hook(true);
    s
}

pub fn cursor(s: u64, on: bool) {
    if current(s) {
        imp::ai_cursor(on);
    }
}

pub fn restore_cursor() {
    imp::ai_cursor(false);
}

pub fn current(s: u64) -> bool {
    SESSION.load(Ordering::SeqCst) == s
}

pub fn disarm(s: u64) {
    if current(s) {
        imp::post_hook(false);
    }
}

fn big(r: &[i32; 4]) -> bool {
    (r[2] - r[0]) as i64 * (r[3] - r[1]) as i64 > 60_000
}

fn rank(it: &Item) -> i32 {
    if it.focused {
        return 100;
    }
    let base = match it.role {
        "field" | "combobox" | "document" => 90,
        "tab" => 80,
        "button" | "menuitem" | "checkbox" | "radio" | "splitbutton" | "slider" | "spinner" => 70,
        "item" | "treeitem" | "cell" | "header" => 60,
        "link" => 50,
        "text" if it.rect[3] - it.rect[1] >= 34 && it.name.chars().count() <= 60 => 72,
        "text" => 34,
        _ if big(&it.rect) => 64,
        _ => 25,
    };
    if it.name.trim().is_empty() {
        base - 35
    } else {
        base
    }
}

fn pick(items: &[Item], most: usize) -> Vec<bool> {
    let mut order: Vec<usize> = (0..items.len()).collect();
    order.sort_by_key(|&i| -rank(&items[i]));
    let content = |i: usize| matches!(items[i].role, "item" | "cell" | "link" | "text" | "document" | "image" | "header") && !items[i].name.trim().is_empty();
    let mut on = vec![false; items.len()];
    let share = most * 2 / 5;
    let mut left = most;
    for i in order.iter().copied().filter(|&i| content(i)).take(share).chain(order.iter().copied()) {
        if left > 0 && !on[i] {
            on[i] = true;
            left -= 1;
        }
    }
    on
}

fn line(id: u32, it: &Item) -> String {
    let [l, t, r, b] = it.rect;
    let name: String = it.name.chars().take(60).collect();
    let name = name.trim();
    let mut s = format!("{id} {}", it.role);
    if !name.is_empty() {
        s.push(' ');
        s.push_str(name);
    }
    if big(&it.rect) && matches!(it.role, "document" | "pane" | "group" | "custom" | "image" | "field") {
        s.push_str(&format!(" [{l},{t} to {r},{b}]"));
    } else if name.is_empty() {
        s.push_str(&format!(" @{},{}", (l + r) / 2, (t + b) / 2));
    }
    if it.focused {
        s.push_str(" (focused)");
    }
    if it.password {
        s.push_str(" (password)");
    }
    s
}

fn spans(mut ids: Vec<u32>) -> String {
    ids.sort_unstable();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < ids.len() {
        let mut j = i;
        while j + 1 < ids.len() && ids[j + 1] == ids[j] + 1 {
            j += 1;
        }
        out.push(if j > i { format!("{}-{}", ids[i], ids[j]) } else { ids[i].to_string() });
        i = j + 1;
    }
    out.join(", ")
}

fn others(w: &[String]) -> String {
    w.iter().map(|w| format!("\"{}\"", w.chars().take(60).collect::<String>())).collect::<Vec<_>>().join(", ")
}

fn remember_title(t: &str) {
    *LAST_TITLE.lock().unwrap_or_else(|e| e.into_inner()) = t.to_string();
}

fn full(v: View, s: &mut Screen, most: usize) -> String {
    let first = most == SHOWN;
    let on = pick(&v.items, most);
    let total = v.items.len();
    let mut text = if first { format!("Screen {}x{}{}. ", v.screen.0, v.screen.1, if v.origin != (0, 0) { format!(" starting at {},{}", v.origin.0, v.origin.1) } else { String::new() }) } else { String::new() };
    text.push_str(&format!("Active window: \"{}\"", v.title));
    if total < 12 {
        text.push_str(&format!(" [{},{} to {},{}]", v.window[0], v.window[1], v.window[2], v.window[3]));
    }
    text.push('\n');
    s.items.clear();
    s.hidden.clear();
    s.next = 1;
    if total == 0 {
        text.push_str("No controls were found in this window. Use keyboard shortcuts, open, or focus another window.\n");
    } else {
        text.push_str(MARK);
        text.push('\n');
        for (it, on) in v.items.into_iter().zip(&on) {
            if !on {
                s.hidden.push(it);
                continue;
            }
            text.push_str(&line(s.next, &it));
            text.push('\n');
            s.items.push((s.next, it));
            s.next += 1;
        }
        if total > s.items.len() {
            text.push_str(&format!("({} more not listed; they can be clicked by name)\n", total - s.items.len()));
        }
    }
    if !v.note.is_empty() {
        text.push_str(&format!("Note: {}\n", v.note));
    }
    if first && !v.windows.is_empty() {
        text.push_str(&format!("Other windows: {}\n", others(&v.windows)));
    }
    s.windows = v.windows;
    text
}

fn match_ids(old: &[(u32, Item)], new: &[Item]) -> (Vec<u32>, Vec<u32>) {
    let mut used = vec![false; old.len()];
    let mut ids = vec![0u32; new.len()];
    for exact in [true, false] {
        for (i, n) in new.iter().enumerate() {
            if ids[i] != 0 {
                continue;
            }
            let mut best: Option<(i64, usize)> = None;
            for (j, (_, o)) in old.iter().enumerate() {
                if used[j] || o.role != n.role || o.name != n.name {
                    continue;
                }
                if exact {
                    if o.rect == n.rect {
                        best = Some((0, j));
                        break;
                    }
                    continue;
                }
                let d = (0..4).map(|k| (o.rect[k] - n.rect[k]).abs() as i64).sum::<i64>();
                if best.map(|b| d < b.0).unwrap_or(true) {
                    best = Some((d, j));
                }
            }
            if let Some((_, j)) = best {
                used[j] = true;
                ids[i] = old[j].0;
            }
        }
    }
    let gone = old.iter().zip(&used).filter(|(_, u)| !**u).map(|(o, _)| o.0).collect();
    (ids, gone)
}

fn changes(v: View, s: &mut Screen, old_title: &str, most: usize) -> (String, bool, bool) {
    let (mut ids, gone) = match_ids(&s.items, &v.items);
    let on = pick(&v.items, SHOWN);
    let fresh: Vec<usize> = (0..v.items.len()).filter(|&i| ids[i] == 0 && on[i]).collect();
    if s.items.is_empty() || fresh.len() > 45 || (fresh.len() > 14 && gone.len() * 2 > s.items.len()) {
        return (full(v, s, most), true, false);
    }
    let was = s.items.iter().find(|(_, i)| i.focused).map(|(id, _)| *id);
    let mut text = if v.title == old_title { String::new() } else { format!("Active window: \"{}\"\n", v.title) };
    for &i in &fresh {
        ids[i] = s.next;
        s.next += 1;
        text.push_str(&format!("+ {}\n", line(ids[i], &v.items[i])));
    }
    if !gone.is_empty() {
        text.push_str(&format!("gone: {}\n", spans(gone.clone())));
    }
    let now = v.items.iter().zip(&ids).find(|(i, id)| i.focused && **id != 0).map(|(_, id)| *id);
    if let Some(f) = now.filter(|f| Some(*f) != was && !fresh.iter().any(|&i| ids[i] == *f)) {
        text.push_str(&format!("focused: {f}\n"));
    }
    let same = fresh.is_empty() && gone.is_empty() && now == was;
    if most == SHOWN_LATER && v.windows != s.windows {
        text.push_str(&format!("Other windows: {}\n", others(&v.windows)));
    }
    if !v.note.is_empty() {
        text.push_str(&format!("Note: {}\n", v.note));
    }
    s.items.clear();
    s.hidden.clear();
    for (i, id) in v.items.into_iter().zip(ids) {
        if id != 0 {
            s.items.push((id, i));
        } else {
            s.hidden.push(i);
        }
    }
    s.windows = v.windows;
    (text, false, same)
}

pub fn look() -> Result<String, String> {
    let v = imp::observe()?;
    remember_title(&v.title);
    Ok(full(v, &mut LAST.lock().unwrap_or_else(|e| e.into_inner()), SHOWN))
}

fn look_changes(retry: bool) -> Result<String, String> {
    let before = LAST_TITLE.lock().unwrap_or_else(|e| e.into_inner()).clone();
    for round in 0..2 {
        let v = imp::observe()?;
        let title = v.title.clone();
        let (text, _, same) = changes(v, &mut LAST.lock().unwrap_or_else(|e| e.into_inner()), &before, SHOWN_NEXT);
        if same && title == before {
            if retry && round == 0 && !STOP.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(320));
                continue;
            }
            return Ok(format!("{text}{SAME} All controls are still the ones listed before.\n"));
        }
        remember_title(&title);
        return Ok(text);
    }
    Ok(String::new())
}

fn look_more() -> Result<String, String> {
    if LAST.lock().unwrap_or_else(|e| e.into_inner()).items.is_empty() {
        return look();
    }
    let mut text = look_changes(false)?;
    let mut s = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if s.hidden.is_empty() {
        return Ok(text);
    }
    if text.starts_with(SAME) {
        text.clear();
    }
    let on = pick(&s.hidden, SHOWN_MORE);
    text.push_str("More controls:\n");
    let mut rest = Vec::new();
    for (it, on) in std::mem::take(&mut s.hidden).into_iter().zip(on) {
        if on {
            let id = s.next;
            s.next += 1;
            text.push_str(&format!("{}\n", line(id, &it)));
            s.items.push((id, it));
        } else {
            rest.push(it);
        }
    }
    if !rest.is_empty() {
        text.push_str(&format!("({} more; look again lists them)\n", rest.len()));
    }
    s.hidden = rest;
    Ok(text)
}

fn look_for(word: &str) -> Result<String, String> {
    let v = imp::observe()?;
    remember_title(&v.title);
    let want = word.trim().to_lowercase();
    let mut s = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let (ids, _) = match_ids(&s.items, &v.items);
    let mut out = String::new();
    let mut n = 0;
    for (it, id) in v.items.into_iter().zip(ids) {
        if n >= 40 || !it.name.to_lowercase().contains(&want) {
            continue;
        }
        n += 1;
        let id = if id == 0 {
            s.next += 1;
            let id = s.next - 1;
            s.items.push((id, it.clone()));
            id
        } else {
            id
        };
        out.push_str(&line(id, &it));
        out.push('\n');
    }
    Ok(if n == 0 { format!("Active window: \"{}\"\nNothing on screen contains \"{}\".", v.title, word.trim()) } else { format!("Active window: \"{}\"\nControls with \"{}\" in the name:\n{out}", v.title, word.trim()) })
}

pub fn since() -> Result<Option<String>, String> {
    let v = imp::observe()?;
    let title = v.title.clone();
    let before = LAST_TITLE.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let (text, _, same) = changes(v, &mut LAST.lock().unwrap_or_else(|e| e.into_inner()), &before, SHOWN_LATER);
    remember_title(&title);
    Ok(if same && title == before { None } else { Some(text) })
}

fn arg<'a>(c: &'a ToolCall, k: &str) -> Option<&'a str> {
    c.args.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str())
}
fn num(c: &ToolCall, k: &str) -> Option<i32> {
    arg(c, k).and_then(|v| v.trim().trim_matches('"').parse::<f64>().ok()).map(|v| v.round() as i32)
}
fn yes(c: &ToolCall, k: &str) -> bool {
    arg(c, k).map(|v| v.trim().eq_ignore_ascii_case("true")).unwrap_or(false)
}

fn by_name(s: &Screen, name: &str) -> Option<Item> {
    let plain = |t: &str| t.chars().filter(|c| c.is_alphanumeric() || c.is_whitespace()).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let (raw, want) = (name.trim().to_lowercase(), plain(name));
    let all = || s.items.iter().map(|(_, i)| i).chain(s.hidden.iter());
    let grade = |i: &Item| {
        let n = i.name.trim().to_lowercase();
        let p = plain(&n);
        let fit = if n == raw {
            0
        } else if want.is_empty() {
            return None;
        } else if p == want || format!("{} {p}", i.role) == want || format!("{p} {}", i.role) == want {
            1
        } else if p.starts_with(&want) {
            2
        } else if want.chars().count() >= 3 && format!(" {p} ").contains(&format!(" {want} ")) {
            3
        } else {
            return None;
        };
        Some((fit, -rank(i)))
    };
    all().filter_map(|i| grade(i).map(|g| (g, i))).min_by_key(|(g, _)| *g).map(|(_, i)| i.clone())
}

fn target(c: &ToolCall, id_key: &str, x_key: &str, y_key: &str) -> Result<((i32, i32), Option<Item>), String> {
    if let Some(raw) = arg(c, id_key).map(|v| v.trim().trim_matches('"')).filter(|v| !v.is_empty()) {
        let last = LAST.lock().unwrap_or_else(|e| e.into_inner());
        let it = match raw.parse::<u32>() {
            Ok(id) if last.items.iter().any(|(n, _)| *n == id) => last.items.iter().find(|(n, _)| *n == id).map(|(_, i)| i.clone()),
            _ => by_name(&last, raw),
        };
        let it = it.ok_or_else(|| format!("there is no control \"{raw}\" on screen; use a number from the list or the exact name"))?;
        let [l, t, r, b] = it.rect;
        return Ok((((l + r) / 2, (t + b) / 2), Some(it)));
    }
    match (num(c, x_key), num(c, y_key)) {
        (Some(x), Some(y)) => Ok(((x, y), None)),
        _ => Err("give an id from the controls list, or x and y".into()),
    }
}

fn risky_name(s: &str) -> Option<&'static str> {
    let words: Vec<String> = s.to_lowercase().split(|ch: char| !ch.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_string).collect();
    let line = format!(" {} ", words.join(" "));
    RISKY.iter().find(|w| line.contains(&format!(" {w} "))).copied()
}

pub fn focused_item() -> Option<Item> {
    focused()
}

pub fn text_target() -> Option<Item> {
    let last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let edits: Vec<&Item> = last.items.iter().map(|(_, i)| i).filter(|i| matches!(i.role, "field" | "document") && !i.password).collect();
    edits.iter().find(|i| i.focused).or(if edits.len() == 1 { edits.first() } else { None }).map(|i| (*i).clone())
}

pub fn in_terminal_pub() -> bool {
    in_terminal()
}

pub fn kde_doctor() -> String {
    imp::kde_doctor()
}

pub fn screen_size() -> (i32, i32) {
    imp::screen_size()
}

pub fn capture_screen(max_width: u32) -> Result<(i32, i32, String, String, String), String> {
    imp::capture_screen(max_width)
}

fn focused() -> Option<Item> {
    LAST.lock().unwrap_or_else(|e| e.into_inner()).items.iter().find(|(_, i)| i.focused).map(|(_, i)| i.clone())
}

fn in_terminal() -> bool {
    let t = LAST_TITLE.lock().unwrap_or_else(|e| e.into_inner()).to_lowercase();
    ["terminal", "bash", "fish", "konsole", "yakuake", "console", "kgx", "tilix", "wezterm", "foot", "ghostty", "xterm", "zsh", "alacritty", "kitty"].iter().any(|w| t.contains(w))
}

fn front() -> (isize, String) {
    (0, imp::observe().map(|v| v.title).unwrap_or_default())
}

fn wait_change(before: &(isize, String), least: u64, most: u64) -> bool {
    let t0 = Instant::now();
    std::thread::sleep(Duration::from_millis(least));
    loop {
        let now = front();
        if now != *before && !now.1.trim().is_empty() {
            return true;
        }
        if t0.elapsed().as_millis() as u64 >= most || STOP.load(Ordering::SeqCst) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn wait_calm(most: u64) {
    let t0 = Instant::now();
    let mut last = front().1;
    let mut since = Instant::now();
    while (t0.elapsed().as_millis() as u64) < most && since.elapsed() < Duration::from_millis(350) && !STOP.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(60));
        let now = front().1;
        if now != last {
            last = now;
            since = Instant::now();
        }
    }
}

const FILE_ENDINGS: &[&str] = &[
    "txt", "md", "rtf", "log", "csv", "tsv", "json", "xml", "yml", "yaml", "ini", "cfg", "conf", "toml", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico", "psd", "mp3", "wav", "flac", "ogg", "m4a", "mp4", "mkv", "avi", "webm", "mov", "zip", "rar", "7z", "tar", "gz", "iso", "exe", "msc", "cpl", "dll", "sys", "bat", "cmd", "ps1", "vbs", "js", "ts", "rs", "c", "cpp", "h", "html", "htm", "css", "py", "sh", "lnk", "app", "desktop",
];

fn site_of(what: &str) -> Option<String> {
    let t = what.trim().trim_matches(|c: char| matches!(c, '"' | '\'' | '<' | '>')).trim_end_matches(['.', ',', '!', '?', ';']);
    if t.is_empty() || t.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\\' | '<' | '>' | '|' | '*')) {
        return None;
    }
    let l = t.to_lowercase();
    if l.starts_with("https://") || l.starts_with("http://") {
        return Some(t.to_string());
    }
    let host = l.split(['/', '?', '#']).next().unwrap_or("").split(':').next().unwrap_or("");
    let parts: Vec<&str> = host.split('.').collect();
    let end = parts[parts.len() - 1];
    let named = parts.len() > 1 && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_alphanumeric() || c == '-'));
    if !named || end.chars().count() < 2 || !end.chars().all(char::is_alphabetic) || FILE_ENDINGS.contains(&end) || std::path::Path::new(t).exists() {
        return None;
    }
    Some(format!("https://{t}"))
}

fn all_windows() -> Vec<(isize, String)> {
    imp::windows()
}

fn raise_new(before: &[(isize, String)]) -> bool {
    imp::adopt_new(before)
}

fn risky_open(target: &str) -> bool {
    let l = target.trim().trim_matches('"').to_lowercase();
    let base = l.rsplit(['\\', '/']).next().unwrap_or(&l).to_string();
    if ["sh", "bash", "zsh", "fish", "sudo", "terminal", "konsole", "yakuake", "console", "kgx", "tilix", "wezterm", "foot", "ghostty", "xterm", "kitty", "alacritty", "rm", "dd", "mkfs", "gparted"].contains(&base.as_str()) {
        return true;
    }
    [".sh", ".run", ".appimage", ".bin", ".py", ".js"].iter().any(|e| base.ends_with(e))
}

fn canonical_combo(parts: &[String]) -> String {
    let mut norm: Vec<String> = parts
        .iter()
        .map(|p| {
            let low = p.trim().to_ascii_lowercase();
            match low.as_str() {
                "control" | "ctrl" => "ctrl".to_string(),
                "option" | "alt" => "alt".to_string(),
                "shift" => "shift".to_string(),
                "win" | "windows" | "super" | "meta" | "cmd" | "command" => "win".to_string(),
                "del" | "delete" => "delete".to_string(),
                "return" | "enter" => "enter".to_string(),
                "escape" | "esc" => "esc".to_string(),
                _ => low,
            }
        })
        .collect();
    norm.sort_unstable();
    norm.dedup();
    norm.join("+")
}

pub fn act(c: &ToolCall) -> Result<String, String> {
    if STOP.load(Ordering::SeqCst) {
        return Err("stopped: the user pressed Esc".into());
    }
    let action = arg(c, "action").unwrap_or("look").trim().to_lowercase();
    imp::real_foreground();
    let brief = yes(c, "brief");
    let confirmed = yes(c, "confirmed");
    let settle = |ms: u64| std::thread::sleep(Duration::from_millis(ms));
    let before = front();
    let done = match action.as_str() {
        "look" | "observe" | "screen" => {
            let word = arg(c, "text").unwrap_or("").trim();
            return if word.is_empty() { look_more() } else { look_for(word) };
        }
        "click" | "double_click" | "right_click" => {
            let ((x, y), it) = target(c, "id", "x", "y")?;
            if let Some(it) = &it {
                if let Some(w) = risky_name(&it.name) {
                    if !confirmed {
                        return Err(format!("\"{}\" looks like it could {w} something. Ask the user first with ask, then repeat this click with confirmed=true.", it.name));
                    }
                }
            }
            let button = if action == "right_click" { "right" } else { arg(c, "button").unwrap_or("left") };
            let count = if action == "double_click" { 2 } else { num(c, "count").unwrap_or(1).clamp(1, 3) as u32 };
            let pressed = button == "left" && count == 1 && it.as_ref().map(imp::press).unwrap_or(false);
            if !pressed {
                imp::input_ready("pointer")?;
                imp::click(x, y, button, count)?;
            }
            match it.filter(|i| !i.name.trim().is_empty()) {
                Some(i) => format!("Clicked {} \"{}\".", i.role, i.name.chars().take(60).collect::<String>()),
                None => format!("Clicked at {x},{y}."),
            }
        }
        "type" => {
            let text = arg(c, "text").unwrap_or("");
            let enter = yes(c, "enter");
            if in_terminal() && !confirmed {
                return Err("this is a command window, where typed text can run commands. Tell the user the exact command with ask, then repeat with confirmed=true.".into());
            }
            let mut placed = false;
            let has_id = arg(c, "id").map(|v| !v.trim().is_empty()).unwrap_or(false);
            if has_id {
                let ((x, y), it) = target(c, "id", "x", "y")?;
                if it.as_ref().map(|i| i.password).unwrap_or(false) {
                    return Err("that is a password field; the user types passwords themselves".into());
                }
                placed = it.as_ref().map(|i| imp::insert(i, text)).unwrap_or(false);
                if !placed {
                    imp::click(x, y, "left", 1)?;
                    settle(120);
                }
            } else if focused().map(|i| i.password).unwrap_or(false) {
                return Err("that is a password field; the user types passwords themselves".into());
            }
            if !placed {
                imp::input_ready("text")?;
                imp::type_text(text)?;
            }
            if enter {
                if let Err(e) = imp::input_ready("keys") {
                    return Ok(format!("Typed {} characters, but did not press Enter: {e}", text.chars().count()));
                }
                settle(60);
                if let Some(k) = imp::vk_of("enter") {
                    imp::chord(&[k])?;
                }
            }
            format!("Typed {} characters{}.", text.chars().count(), if enter { " and pressed Enter" } else { "" })
        }
        "key" | "keys" | "hotkey" => {
            let steps = key_steps(arg(c, "keys").or(arg(c, "text")).unwrap_or(""))?;
            let spec = imp::adapt_keys(&steps.iter().map(|g| g.join("+")).collect::<Vec<_>>().join(", "));
            let canon_steps: Vec<String> = steps.iter().map(|g| canonical_combo(g)).collect();
            if canon_steps.iter().any(|cs| cs == "alt+f4" || cs == "q+win") {
                return shut("");
            }
            if canon_steps.iter().any(|cs| matches!(cs.as_str(), "win" | "r+win" | "s+win" | "e+win" | "ctrl+esc" | "space+win")) {
                return Err("shortcuts to find or start things are not needed: use action open with the name of the app, file, folder or website".into());
            }
            if canon_steps.iter().any(|cs| cs.contains("delete") && cs.contains("shift")) && !confirmed {
                return Err(format!("{spec} can delete things for good. Ask the user first, then repeat with confirmed=true."));
            }
            let parts: Vec<String> = canon_steps.iter().flat_map(|cs| cs.split('+').map(str::to_string)).collect();
            if !confirmed {
                let f = focused();
                let in_text = f.as_ref().map(|i| matches!(i.role, "field" | "document")).unwrap_or(false);
                if parts.iter().any(|p| p == "delete") && !in_text {
                    return Err("Delete outside a text box can delete files or items. Ask the user first, then repeat with confirmed=true.".into());
                }
                if parts.iter().any(|p| p == "enter" || p == "space") {
                    if let Some(w) = f.as_ref().and_then(|i| if matches!(i.role, "field" | "document") { None } else { risky_name(&i.name) }) {
                        return Err(format!("the focused control \"{}\" could {w} something. Ask the user first, then repeat with confirmed=true.", f.map(|i| i.name).unwrap_or_default()));
                    }
                }
                if in_terminal() && parts.iter().any(|p| p == "enter") {
                    return Err("pressing Enter in a command window runs a command. Ask the user first, then repeat with confirmed=true.".into());
                }
            }
            imp::input_ready("keys")?;
            for (k, group) in spec.split(", ").enumerate() {
                let mut vks: Vec<imp::Key> = Vec::new();
                for part in group.split('+') {
                    vks.push(imp::vk_of(part).ok_or_else(|| format!("unknown key \"{part}\""))?);
                }
                if k > 0 {
                    settle(70);
                }
                imp::chord(&vks)?;
            }
            format!("Pressed {spec}.")
        }
        "scroll" => {
            let (x, y) = match target(c, "id", "x", "y") {
                Ok((at, _)) => at,
                Err(_) => scroll_place(),
            };
            let amount = num(c, "amount").unwrap_or(3).clamp(-30, 30);
            imp::input_ready("scroll")?;
            imp::wheel(x, y, amount)?;
            format!("Scrolled {amount} at {x},{y}.")
        }
        "drag" => {
            imp::input_ready("pointer")?;
            let (a, _) = target(c, "id", "x", "y")?;
            let (b, _) = target(c, "to_id", "to_x", "to_y")?;
            imp::drag(a, b)?;
            format!("Dragged from {},{} to {},{}.", a.0, a.1, b.0, b.1)
        }
        "move" => {
            imp::input_ready("pointer")?;
            let ((x, y), _) = target(c, "id", "x", "y")?;
            imp::move_to(x, y)?;
            format!("Moved the pointer to {x},{y}.")
        }
        "open" => {
            let what = arg(c, "app").or(arg(c, "text")).unwrap_or("").trim().to_string();
            if what.is_empty() {
                return Err("say which app, file or website to open".into());
            }
            let site = site_of(&what);
            if site.is_none() && risky_open(&what) && !confirmed {
                return Err(format!("opening {what} can run commands or change the system. Ask the user first, then repeat with confirmed=true."));
            }
            let target = match &site {
                Some(url) => url.clone(),
                None => what.clone(),
            };
            let had = all_windows();
            imp::open(&target).map_err(|_| format!("could not open {what}. Use the app's name as it appears in the app menu, a full file path, or a website address like example.com"))?;
            let came = wait_change(&before, 150, 650) || raise_new(&had) || wait_change(&before, 50, 1200) || raise_new(&had) || wait_change(&before, 50, 2500) || raise_new(&had);
            if came {
                wait_calm(if brief { 1200 } else { 2500 });
                format!("Opened {what}.")
            } else {
                format!("Started {what}, but no new window came to the front yet.")
            }
        }
        "focus" | "switch" => {
            let w = arg(c, "window").or(arg(c, "text")).unwrap_or("").to_string();
            let t = imp::focus(&w)?;
            format!("Switched to \"{t}\".")
        }
        "close" => {
            let w = arg(c, "window").or(arg(c, "app")).or(arg(c, "text")).unwrap_or("").trim().to_string();
            return shut(&w);
        }
        "wait" => {
            let ms = num(c, "ms").unwrap_or(800).clamp(50, 8000) as u64;
            let until = Instant::now() + Duration::from_millis(ms);
            while Instant::now() < until && !STOP.load(Ordering::SeqCst) {
                settle(40);
            }
            format!("Waited {ms} ms.")
        }
        "screenshot" => {
            let max_w = num(c, "width").unwrap_or(1280).clamp(320, 3840) as u32;
            let (w, h, mime, _b64, backend) = capture_screen(max_w)?;
            return Ok(format!("Captured screenshot ({w}x{h}, {mime}, via {backend})."));
        }
        other => return Err(format!("unknown action \"{other}\". Use look, click, double_click, right_click, type, key, scroll, drag, move, open, focus, close, screenshot or wait")),
    };
    let entered = yes(c, "enter") || (action.starts_with("key") || action == "hotkey") && arg(c, "keys").or(arg(c, "text")).unwrap_or("").to_lowercase().contains("enter");
    if entered && !brief {
        if wait_change(&before, 150, 900) {
            wait_calm(2500);
        }
    } else if action != "wait" && action != "open" {
        settle(if brief { 120 } else { 260 });
    }
    if STOP.load(Ordering::SeqCst) {
        return Err("stopped: the user pressed Esc".into());
    }
    if brief {
        return Ok(done);
    }
    Ok(format!("{done}\n\n{}", look_changes(!matches!(action.as_str(), "wait" | "move" | "scroll"))?))
}

fn shut(window: &str) -> Result<String, String> {
    let (title, gone) = imp::close(window)?;
    if STOP.load(Ordering::SeqCst) {
        return Err("stopped: the user pressed Esc".into());
    }
    std::thread::sleep(Duration::from_millis(200));
    if !gone {
        return Ok(format!("\"{title}\" is still open. It may be asking something first, like saving changes.\n\n{}", look_changes(false)?));
    }
    let now = front().1;
    LAST.lock().unwrap_or_else(|e| e.into_inner()).items.clear();
    remember_title(&now);
    Ok(format!("Closed \"{title}\".\n\nActive window: \"{now}\"\n"))
}

fn key_steps(raw: &str) -> Result<Vec<Vec<String>>, String> {
    let clean: String = raw.chars().filter(|c| !matches!(c, '[' | ']' | '"' | '\'')).collect();
    let clean = clean.trim().to_string();
    let known = |k: &str| !k.is_empty() && imp::vk_of(k).is_some();
    if clean == "+" || known(&clean) {
        return Ok(vec![vec![if clean == "+" { "plus".into() } else { clean }]]);
    }
    let mut steps: Vec<Vec<String>> = Vec::new();
    for group in clean.split(',').map(str::trim).filter(|g| !g.is_empty()) {
        let joined: String = group.split_whitespace().collect();
        let parts: Vec<String> = if group.contains('+') {
            group.split('+').map(|p| p.split_whitespace().collect::<String>()).filter(|p| !p.is_empty()).collect()
        } else if known(&joined) {
            vec![joined]
        } else {
            group.split(['-', ' ']).map(|p| p.trim().to_string()).filter(|p| !p.is_empty()).collect()
        };
        if let Some(bad) = parts.iter().find(|p| !known(p)) {
            return Err(format!("unknown key \"{bad}\". Write keys like ctrl+s, enter or alt+tab"));
        }
        if !parts.is_empty() {
            steps.push(parts);
        }
    }
    let holds = |k: &str| matches!(k.to_lowercase().as_str(), "ctrl" | "control" | "alt" | "shift" | "win" | "windows" | "super" | "meta" | "cmd" | "command" | "option" | "opt");
    if steps.len() > 1 && steps[..steps.len() - 1].iter().all(|g| g.len() == 1 && holds(&g[0])) {
        steps = vec![steps.concat()];
    }
    if steps.is_empty() {
        return Err("give keys like ctrl+s".into());
    }
    steps.truncate(12);
    Ok(steps)
}

fn scroll_place() -> (i32, i32) {
    let last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    last.items.iter().map(|(_, i)| i).find(|i| i.role == "document" || i.role == "pane").map(|i| ((i.rect[0] + i.rect[2]) / 2, (i.rect[1] + i.rect[3]) / 2)).unwrap_or((600, 400))
}

pub fn tool(c: &ToolCall) -> ToolOut {
    let action = arg(c, "action").unwrap_or("look").to_string();
    let title = match action.as_str() {
        "click" | "double_click" | "right_click" => "Clicked".to_string(),
        "type" => format!("Typed “{}”", arg(c, "text").unwrap_or("").chars().take(40).collect::<String>()),
        "key" | "keys" | "hotkey" => format!("Pressed {}", arg(c, "keys").or(arg(c, "text")).unwrap_or("")),
        "open" => format!("Opened {}", arg(c, "app").or(arg(c, "text")).unwrap_or("")),
        "focus" | "switch" => format!("Switched to {}", arg(c, "window").unwrap_or("")),
        "close" => format!("Closed {}", arg(c, "window").or(arg(c, "app")).unwrap_or("the window")),
        "scroll" => "Scrolled".to_string(),
        "drag" => "Dragged".to_string(),
        "wait" => "Waited".to_string(),
        _ => "Looked at the screen".to_string(),
    };
    match act(c) {
        Ok(text) => {
            let first = text.lines().next().unwrap_or("").to_string();
            let title = if first.starts_with("Clicked ") { first.trim_end_matches('.').to_string() } else { title };
            let title = if action == "close" && first.contains("is still open") { first.split(" is still open").next().map(|w| format!("Could not close {w}")).unwrap_or(title) } else { title };
            ToolOut { ok: true, model: text.clone(), title, detail: first, path: None, added: 0, removed: 0 }
        }
        Err(e) => ToolOut::err("Computer action not done", e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_combo_normalizes_order_and_aliases() {
        assert_eq!(canonical_combo(&["f4".into(), "alt".into()]), "alt+f4");
        assert_eq!(canonical_combo(&["Meta".into(), "r".into()]), "r+win");
        assert_eq!(canonical_combo(&["super".into(), "r".into()]), "r+win");
        assert_eq!(canonical_combo(&["del".into(), "shift".into()]), "delete+shift");
        assert_eq!(canonical_combo(&["Delete".into(), "Shift".into()]), "delete+shift");
        assert_eq!(canonical_combo(&["Control".into(), "Escape".into()]), "ctrl+esc");
    }

    #[test]
    fn risky_open_catches_kde_terminals() {
        assert!(risky_open("fish"));
        assert!(risky_open("yakuake"));
        assert!(risky_open("console"));
        assert!(risky_open("/usr/bin/fish"));
        assert!(!risky_open("dolphin"));
    }
}
