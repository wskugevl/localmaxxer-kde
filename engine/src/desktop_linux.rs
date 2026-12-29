use super::{Item, View, STOP};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

#[path = "desktop_kde_wayland.rs"]
mod kde_wayland;

pub fn kde_doctor() -> String {
    kde_wayland::doctor_report()
}

pub fn screen_size() -> (i32, i32) {
    kde_wayland::screen_size()
}

pub fn capture_screen(max_width: u32) -> Result<(i32, i32, String, String, String), String> {
    let s = kde_wayland::capture_screen(max_width)?;
    Ok((s.orig_w, s.orig_h, s.mime, s.data_b64, s.backend))
}

pub type Key = u32;

static ARMED: AtomicBool = AtomicBool::new(false);
static INJECTING: AtomicBool = AtomicBool::new(false);
static BUS: Mutex<Option<Bus>> = Mutex::new(None);

extern "C" {
    fn getuid() -> u32;
}

struct W {
    b: Vec<u8>,
}

impl W {
    fn pad(&mut self, a: usize) {
        while self.b.len() % a != 0 {
            self.b.push(0);
        }
    }
    fn u32(&mut self, v: u32) {
        self.pad(4);
        self.b.extend_from_slice(&v.to_le_bytes());
    }
    fn i32(&mut self, v: i32) {
        self.pad(4);
        self.b.extend_from_slice(&v.to_le_bytes());
    }
    fn str(&mut self, s: &str) {
        self.u32(s.len() as u32);
        self.b.extend_from_slice(s.as_bytes());
        self.b.push(0);
    }
    fn sig(&mut self, s: &str) {
        self.b.push(s.len() as u8);
        self.b.extend_from_slice(s.as_bytes());
        self.b.push(0);
    }
}

enum A<'a> {
    S(&'a str),
    U(u32),
    I(i32),
    VB(bool),
}

struct R<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> R<'a> {
    fn align(&mut self, a: usize) {
        while self.p % a != 0 {
            self.p += 1;
        }
    }
    fn u32(&mut self) -> Option<u32> {
        self.align(4);
        let v = u32::from_le_bytes(self.b.get(self.p..self.p + 4)?.try_into().ok()?);
        self.p += 4;
        Some(v)
    }
    fn i32(&mut self) -> Option<i32> {
        self.u32().map(|v| v as i32)
    }
    fn str(&mut self) -> Option<String> {
        let n = self.u32()? as usize;
        let s = String::from_utf8_lossy(self.b.get(self.p..self.p + n)?).to_string();
        self.p += n + 1;
        Some(s)
    }
    fn sig(&mut self) -> Option<String> {
        let n = *self.b.get(self.p)? as usize;
        let s = String::from_utf8_lossy(self.b.get(self.p + 1..self.p + 1 + n)?).to_string();
        self.p += n + 2;
        Some(s)
    }
    fn variant_str(&mut self) -> Option<String> {
        let s = self.sig()?;
        match s.as_str() {
            "s" | "o" => self.str(),
            "i" => self.i32().map(|v| v.to_string()),
            "u" => self.u32().map(|v| v.to_string()),
            "b" => self.u32().map(|v| (v != 0).to_string()),
            _ => None,
        }
    }
    fn refs(&mut self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let Some(n) = self.u32() else { return out };
        self.align(8);
        let end = self.p + n as usize;
        while self.p < end {
            self.align(8);
            match (self.str(), self.str()) {
                (Some(a), Some(b)) => out.push((a, b)),
                _ => break,
            }
        }
        out
    }
}

struct Bus {
    s: UnixStream,
    serial: u32,
}

fn unescape(v: &str) -> String {
    let b = v.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(x) = u8::from_str_radix(&v[i + 1..i + 3], 16) {
                out.push(x);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn connect(addr: &str) -> Result<UnixStream, String> {
    for part in addr.split(';') {
        let Some(rest) = part.strip_prefix("unix:") else { continue };
        let kv: HashMap<&str, &str> = rest.split(',').filter_map(|p| p.split_once('=')).collect();
        if let Some(p) = kv.get("path") {
            if let Ok(s) = UnixStream::connect(unescape(p)) {
                return Ok(s);
            }
        }
        if let Some(a) = kv.get("abstract") {
            use std::os::linux::net::SocketAddrExt;
            if let Ok(sa) = std::os::unix::net::SocketAddr::from_abstract_name(unescape(a).as_bytes()) {
                if let Ok(s) = UnixStream::connect_addr(&sa) {
                    return Ok(s);
                }
            }
        }
    }
    Err(format!("could not reach the accessibility bus ({addr})"))
}

const NO_REPLY: &str = "no reply";

impl Bus {
    fn call_wait(&mut self, dest: &str, path: &str, iface: &str, member: &str, args: &[A], wait: Duration) -> Result<Option<Vec<u8>>, String> {
        self.s.set_read_timeout(Some(wait)).ok();
        let r = self.call(dest, path, iface, member, args);
        self.s.set_read_timeout(Some(Duration::from_secs(4))).ok();
        match r {
            Ok(v) => Ok(Some(v)),
            Err(e) if e == NO_REPLY => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn open(addr: &str) -> Result<Bus, String> {
        let mut s = connect(addr)?;
        s.set_read_timeout(Some(Duration::from_secs(4))).ok();
        let uid: String = unsafe { getuid() }.to_string().bytes().map(|b| format!("{b:02x}")).collect();
        s.write_all(format!("\0AUTH EXTERNAL {uid}\r\n").as_bytes()).map_err(|e| e.to_string())?;
        let mut line = Vec::new();
        let mut byte = [0u8; 1];
        while !line.ends_with(b"\r\n") && line.len() < 512 {
            s.read_exact(&mut byte).map_err(|e| e.to_string())?;
            line.push(byte[0]);
        }
        if !line.starts_with(b"OK") {
            return Err("the accessibility bus refused the login".into());
        }
        s.write_all(b"BEGIN\r\n").map_err(|e| e.to_string())?;
        let mut bus = Bus { s, serial: 0 };
        bus.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "Hello", &[])?;
        Ok(bus)
    }

    fn call(&mut self, dest: &str, path: &str, iface: &str, member: &str, args: &[A]) -> Result<Vec<u8>, String> {
        self.serial += 1;
        let serial = self.serial;
        let mut body = W { b: Vec::new() };
        let mut sig = String::new();
        for a in args {
            match a {
                A::S(s) => {
                    sig.push('s');
                    body.str(s);
                }
                A::U(v) => {
                    sig.push('u');
                    body.u32(*v);
                }
                A::I(v) => {
                    sig.push('i');
                    body.i32(*v);
                }
                A::VB(v) => {
                    sig.push('v');
                    body.sig("b");
                    body.u32(*v as u32);
                }
            }
        }
        let mut h = W { b: vec![b'l', 1, 0, 1] };
        h.u32(body.b.len() as u32);
        h.u32(serial);
        h.u32(0);
        let start = h.b.len();
        let field = |h: &mut W, code: u8, ty: &str, val: &str| {
            h.pad(8);
            h.b.push(code);
            h.sig(ty);
            if ty == "g" {
                h.sig(val);
            } else {
                h.str(val);
            }
        };
        field(&mut h, 1, "o", path);
        field(&mut h, 2, "s", iface);
        field(&mut h, 3, "s", member);
        field(&mut h, 6, "s", dest);
        if !sig.is_empty() {
            field(&mut h, 8, "g", &sig);
        }
        let len = (h.b.len() - start) as u32;
        h.b[12..16].copy_from_slice(&len.to_le_bytes());
        h.pad(8);
        h.b.extend_from_slice(&body.b);
        self.s.write_all(&h.b).map_err(|e| e.to_string())?;
        loop {
            let mut fixed = [0u8; 16];
            self.s.read_exact(&mut fixed).map_err(|e| if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) { NO_REPLY.to_string() } else { e.to_string() })?;
            let blen = u32::from_le_bytes(fixed[4..8].try_into().unwrap()) as usize;
            let flen = u32::from_le_bytes(fixed[12..16].try_into().unwrap()) as usize;
            let hlen = (16 + flen + 7) / 8 * 8;
            let mut rest = vec![0u8; hlen - 16 + blen];
            self.s.read_exact(&mut rest).map_err(|e| e.to_string())?;
            let mut all = fixed.to_vec();
            all.extend_from_slice(&rest);
            let mut r = R { b: &all, p: 16 };
            let mut reply = 0u32;
            while r.p < 16 + flen {
                r.align(8);
                let Some(&code) = all.get(r.p) else { break };
                r.p += 1;
                let ty = r.sig().unwrap_or_default();
                match ty.as_str() {
                    "u" => {
                        let v = r.u32().unwrap_or(0);
                        if code == 5 {
                            reply = v;
                        }
                    }
                    "g" => {
                        r.sig();
                    }
                    _ => {
                        r.str();
                    }
                }
            }
            let kind = fixed[1];
            if (kind == 2 || kind == 3) && reply == serial {
                if kind == 3 {
                    return Err("call failed".into());
                }
                return Ok(all[hlen..].to_vec());
            }
        }
    }
}

fn session_addr() -> String {
    std::env::var("DBUS_SESSION_BUS_ADDRESS").unwrap_or_else(|_| format!("unix:path={}/bus", std::env::var("XDG_RUNTIME_DIR").unwrap_or_else(|_| format!("/run/user/{}", unsafe { getuid() }))))
}

fn with_bus<T>(f: impl FnOnce(&mut Bus) -> Result<T, String>) -> Result<T, String> {
    let mut g = BUS.lock().unwrap_or_else(|e| e.into_inner());
    if g.is_none() {
        let mut session = Bus::open(&session_addr())?;
        let _ = session.call("org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties", "Set", &[A::S("org.a11y.Status"), A::S("IsEnabled"), A::VB(true)]);
        let reply = session.call("org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress", &[])?;
        let addr = R { b: &reply, p: 0 }.str().ok_or("no accessibility bus address")?;
        *g = Some(Bus::open(&addr)?);
    }
    let r = f(g.as_mut().unwrap());
    if r.is_err() {
        if let Some(b) = g.as_mut() {
            if b.s.take_error().ok().flatten().is_some() {
                *g = None;
            }
        }
    }
    r
}

#[derive(Clone, PartialEq)]
struct Acc {
    bus: String,
    path: String,
}

const ACC: &str = "org.a11y.atspi.Accessible";

fn kids(b: &mut Bus, a: &Acc) -> Vec<Acc> {
    b.call(&a.bus, &a.path, ACC, "GetChildren", &[]).map(|r| R { b: &r, p: 0 }.refs().into_iter().filter(|(_, p)| p != "/org/a11y/atspi/null").map(|(bus, path)| Acc { bus, path }).collect()).unwrap_or_default()
}

fn role(b: &mut Bus, a: &Acc) -> u32 {
    b.call(&a.bus, &a.path, ACC, "GetRole", &[]).ok().and_then(|r| R { b: &r, p: 0 }.u32()).unwrap_or(0)
}

fn name(b: &mut Bus, a: &Acc) -> String {
    b.call(&a.bus, &a.path, "org.freedesktop.DBus.Properties", "Get", &[A::S(ACC), A::S("Name")]).ok().and_then(|r| R { b: &r, p: 0 }.variant_str()).unwrap_or_default()
}

fn states(b: &mut Bus, a: &Acc) -> u64 {
    b.call(&a.bus, &a.path, ACC, "GetState", &[])
        .ok()
        .and_then(|r| {
            let mut rd = R { b: &r, p: 0 };
            rd.u32()?;
            let lo = rd.u32()? as u64;
            let hi = rd.u32().unwrap_or(0) as u64;
            Some(lo | (hi << 32))
        })
        .unwrap_or(0)
}

fn extents(b: &mut Bus, a: &Acc) -> Option<[i32; 4]> {
    let r = b.call(&a.bus, &a.path, "org.a11y.atspi.Component", "GetExtents", &[A::U(if wayland() { 1 } else { 0 })]).ok()?;
    let mut rd = R { b: &r, p: 0 };
    rd.align(8);
    let (x, y, w, h) = (rd.i32()?, rd.i32()?, rd.i32()?, rd.i32()?);
    Some([x, y, x + w, y + h])
}

const ROOT: (&str, &str) = ("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root");
const ACTIVE: u64 = 1 << 1;
const FOCUSABLE: u64 = 1 << 11;
const FOCUSED: u64 = 1 << 12;
const SHOWING: u64 = 1 << 25;
const VISIBLE: u64 = 1 << 30;

fn role_of(r: u32) -> Option<&'static str> {
    Some(match r {
        43 | 62 | 129 => "button",
        7 | 8 => "checkbox",
        11 => "combobox",
        61 | 79 | 40 => "field",
        88 => "link",
        26 | 27 => "image",
        32 => "item",
        33 | 35 | 45 => "menuitem",
        44 => "radio",
        51 => "slider",
        52 => "spinner",
        37 => "tab",
        29 | 116 | 73 | 83 => "text",
        56 => "cell",
        82 | 94 | 95 | 60 => "document",
        91 => "treeitem",
        6 | 18 => "pane",
        39 | 49 | 99 => "group",
        _ => return None,
    })
}

fn wayland() -> bool {
    static WL: OnceLock<bool> = OnceLock::new();
    *WL.get_or_init(|| std::env::var("XDG_SESSION_TYPE").map(|v| v == "wayland").unwrap_or(false) || (std::env::var("WAYLAND_DISPLAY").is_ok() && std::env::var("DISPLAY").is_err()))
}

static TARGET: Mutex<Option<Acc>> = Mutex::new(None);
static SEEN_ACTIVE: Mutex<Option<Acc>> = Mutex::new(None);

struct Frame {
    acc: Acc,
    name: String,
    app: String,
    st: u64,
}

impl Frame {
    fn title(&self) -> String {
        if self.name.is_empty() {
            self.app.clone()
        } else if self.name.contains(&self.app) || self.app.is_empty() {
            self.name.clone()
        } else {
            format!("{} - {}", self.name, self.app)
        }
    }
}

fn skip_app(app: &str) -> bool {
    matches!(app.to_ascii_lowercase().as_str(), "localmaxxer" | "electron" | "plasmashell")
}

fn permission_prompt(app: &str, win: &str) -> bool {
    app.starts_with("xdg-desktop-portal") && matches!(win, "Remote Desktop" | "Screen Share" | "Screen Sharing" | "Remote Interaction" | "Allow Remote Interaction")
}

fn list_frames(b: &mut Bus) -> Vec<Frame> {
    let root = Acc { bus: ROOT.0.into(), path: ROOT.1.into() };
    let mut out = Vec::new();
    for app in kids(b, &root) {
        let app_name = name(b, &app);
        if skip_app(&app_name) {
            continue;
        }
        for w in kids(b, &app).into_iter().take(12) {
            let nm = name(b, &w);
            if permission_prompt(&app_name, &nm) {
                continue;
            }
            let st = states(b, &w);
            if st & (SHOWING | VISIBLE) == 0 {
                continue;
            }
            out.push(Frame { acc: w, name: nm, app: app_name.clone(), st });
        }
    }
    out
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn current(frames: &[Frame]) -> Option<usize> {
    let act = frames.iter().position(|f| f.st & ACTIVE != 0);
    let act_acc = act.map(|i| frames[i].acc.clone());
    let mut seen = lock(&SEEN_ACTIVE);
    let mut tg = lock(&TARGET);
    if *seen != act_acc {
        *seen = act_acc.clone();
        if act_acc.is_some() {
            *tg = act_acc;
        }
    }
    let pick = tg.as_ref().and_then(|t| frames.iter().position(|f| &f.acc == t)).or(act);
    *tg = pick.map(|i| frames[i].acc.clone());
    pick
}

fn norm(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()
}

fn aliases(l: &str) -> Vec<&str> {
    match l {
        "notepad" | "text editor" | "editor" | "editeur" | "notes" => vec!["kate", "kwrite", "text editor"],
        "calc" | "calculator" | "calculatrice" => vec!["kcalc", "calculator"],
        "paint" | "mspaint" | "drawing" => vec!["kolourpaint", "gimp", "drawing"],
        "explorer" | "file explorer" | "files" | "file manager" | "fichiers" | "explorateur" => vec!["dolphin", "files"],
        "settings" | "control panel" | "parametres" | "reglages" => vec!["systemsettings", "settings"],
        "browser" | "web browser" | "edge" | "chrome" | "google chrome" | "navigateur" => vec!["brave", "brave-browser", "firefox", "google chrome", "chromium"],
        "terminal" | "console" => vec!["konsole", "alacritty", "kitty", "xterm"],
        "musique" | "youtube music" | "yt music" | "ytm" => vec!["youtube-music-desktop-app", "ytmdesktop"],
        _ => vec![l],
    }
}

fn best_match(frames: &[Frame], want: &str) -> Option<usize> {
    let l = want.trim().to_lowercase();
    let tg = lock(&TARGET).clone();
    let mut best: Option<(u32, usize)> = None;
    for w in aliases(&l) {
        let n = norm(w);
        if n.is_empty() {
            continue;
        }
        for (i, f) in frames.iter().enumerate() {
            let (fname, fapp) = (norm(&f.name), norm(&f.app));
            let mut rank = if fname == n {
                0
            } else if !fname.is_empty() && fname.contains(&n) {
                2
            } else if fapp.contains(&n) {
                4
            } else if fname.len() >= 3 && n.contains(&fname) {
                6
            } else {
                continue;
            };
            if f.st & ACTIVE == 0 && tg.as_ref() != Some(&f.acc) {
                rank += 1;
            }
            if best.map(|b| rank < b.0).unwrap_or(true) {
                best = Some((rank, i));
            }
        }
        if best.is_some() {
            break;
        }
    }
    best.map(|b| b.1)
}

fn raise_target() {
    let Some(t) = lock(&TARGET).clone() else { return };
    let _ = with_bus(|b| {
        let _ = b.call(&t.bus, &t.path, "org.a11y.atspi.Component", "GrabFocus", &[]);
        Ok(())
    });
    std::thread::sleep(Duration::from_millis(150));
}

pub fn input_ready(kind: &str) -> Result<(), String> {
    if !kde_wayland::active() {
        return Err("This fork requires a KDE Plasma 6 Wayland session.".into());
    }
    if kde_wayland::uinput_available() {
        return Ok(());
    }
    if kind == "text" && super::text_target().is_some() {
        return Ok(());
    }
    Err("KDE Wayland input control needs /dev/uinput access (add your user to the uinput group).".into())
}

pub fn real_foreground() -> isize {
    0
}

pub fn observe() -> Result<View, String> {
    with_bus(|b| {
        let frames = list_frames(b);
        let pick = current(&frames);
        let mut items: Vec<Item> = Vec::new();
        let (mut title, mut window) = (String::new(), [0, 0, 0, 0]);
        let mut behind = false;
        if let Some(i) = pick {
            let f = &frames[i];
            title = f.title();
            behind = f.st & ACTIVE == 0;
            window = extents(b, &f.acc).unwrap_or([0, 0, 0, 0]);
            let win_area = ((window[2] - window[0]) * (window[3] - window[1])).max(1);
            let wl = wayland();
            let mut stack: Vec<Acc> = vec![f.acc.clone()];
            let mut seen = 0usize;
            while let Some(a) = stack.pop() {
                seen += 1;
                if seen > 1500 || STOP.load(Ordering::Relaxed) {
                    break;
                }
                let st = states(b, &a);
                if seen > 1 && st & (SHOWING | VISIBLE) == 0 {
                    continue;
                }
                let r = role(b, &a);
                if let Some(rn) = role_of(r) {
                    if let Some(rect) = extents(b, &a) {
                        let (w, h) = (rect[2] - rect[0], rect[3] - rect[1]);
                        if w > 2 && h > 2 {
                            let nm = name(b, &a).replace(['\n', '\r'], " ").trim().to_string();
                            let big = w * h * 10 >= win_area;
                            let ok = match rn {
                                "text" => !nm.is_empty() && nm.chars().count() <= 80,
                                "image" => !nm.is_empty() || big,
                                "pane" | "group" => big && (!wl || !nm.is_empty()),
                                _ => true,
                            };
                            if ok && items.len() < 400 {
                                items.push(Item { role: rn, name: nm, rect, focused: st & FOCUSED != 0, password: r == 40, key: format!("{}\n{}", a.bus, a.path) });
                            }
                        }
                    }
                }
                if !matches!(r, 43 | 62 | 7 | 44 | 29 | 61 | 79 | 40 | 26 | 27 | 116) {
                    let mut ks = kids(b, &a);
                    ks.truncate(300);
                    ks.reverse();
                    stack.extend(ks);
                }
            }
        }
        let mut windows: Vec<String> = frames.iter().enumerate().filter(|(i, f)| Some(*i) != pick && !f.name.is_empty()).map(|(_, f)| f.name.clone()).take(12).collect();
        if kde_wayland::active() {
            if let Ok(kw) = kde_wayland::kwin_list_windows("") {
                for w in kw {
                    if !w.title.is_empty() && w.title != "LocalMaxxer" && w.title != title && !windows.contains(&w.title) && windows.len() < 12 {
                        windows.push(w.title);
                    }
                }
            }
        }
        let (sw, sh) = kde_wayland::screen_size();
        let mut note = if kde_wayland::active() && kde_wayland::uinput_available() {
            format!("KDE Plasma 6 Wayland (uinput {}, keymap {}): id actions and absolute x,y clicks/drags/scroll both work. Press Esc twice quickly to stop.", if wayland() { "active" } else { "ready" }, kde_wayland::keymap())
        } else {
            "KDE Plasma 6 Wayland session or /dev/uinput access is required for pointer/keyboard control; click controls by id and type into fields by id.".to_string()
        };
        if behind && pick.is_some() {
            if !note.is_empty() {
                note.push(' ');
            }
            note.push_str("This window is behind LocalMaxxer, so keys do not reach it: use click and type with ids.");
        }
        if pick.is_none() && frames.is_empty() {
            return Err("No apps are sharing their controls. Make sure accessibility is enabled in KDE Plasma, then open the app again.".into());
        }
        Ok(View { title, items, windows, screen: (sw, sh), origin: (0, 0), window, note })
    })
}

pub fn windows() -> Vec<(isize, String)> {
    if kde_wayland::active() {
        if let Ok(kw) = kde_wayland::kwin_list_windows("") {
            return kw
                .into_iter()
                .map(|w| {
                    let mut h = std::collections::hash_map::DefaultHasher::new();
                    std::hash::Hash::hash(w.id.as_str(), &mut h);
                    (std::hash::Hasher::finish(&h) as isize, w.title)
                })
                .collect();
        }
    }
    with_bus(|b| {
        Ok(list_frames(b)
            .into_iter()
            .map(|f| {
                let mut h = std::collections::hash_map::DefaultHasher::new();
                std::hash::Hash::hash(&(f.acc.bus.as_str(), f.acc.path.as_str()), &mut h);
                (std::hash::Hasher::finish(&h) as isize, f.name)
            })
            .collect())
    })
    .unwrap_or_default()
}

pub fn adopt_new(before: &[(isize, String)]) -> bool {
    let now = windows();
    let Some(pos) = now.iter().position(|w| !before.iter().any(|o| o.0 == w.0) && !w.1.is_empty()) else { return false };
    let found = with_bus(|b| Ok(list_frames(b).into_iter().filter(|f| !f.name.is_empty()).find(|f| f.name == now[pos].1).map(|f| f.acc))).ok().flatten();
    let Some(acc) = found else { return false };
    *lock(&TARGET) = Some(acc);
    raise_target();
    true
}

fn acc_of(it: &Item) -> Option<Acc> {
    let (bus, path) = it.key.split_once('\n')?;
    Some(Acc { bus: bus.to_string(), path: path.to_string() })
}

fn do_action(b: &mut Bus, a: &Acc, names: &[&str], any: bool) -> Result<bool, String> {
    let n = b
        .call(&a.bus, &a.path, "org.freedesktop.DBus.Properties", "Get", &[A::S("org.a11y.atspi.Action"), A::S("NActions")])
        .ok()
        .and_then(|r| R { b: &r, p: 0 }.variant_str())
        .and_then(|v| v.parse::<i32>().ok())
        .unwrap_or(0);
    let mut pick = None;
    for i in 0..n.min(8) {
        let r = b.call(&a.bus, &a.path, "org.a11y.atspi.Action", "GetName", &[A::I(i)])?;
        let nm = R { b: &r, p: 0 }.str().unwrap_or_default().to_lowercase();
        if names.contains(&nm.as_str()) {
            pick = Some(i);
            break;
        }
    }
    if pick.is_none() && any {
        for i in 0..n.min(8) {
            let r = b.call(&a.bus, &a.path, "org.a11y.atspi.Action", "GetName", &[A::I(i)])?;
            let nm = R { b: &r, p: 0 }.str().unwrap_or_default();
            if !nm.is_empty() && !nm.contains('.') {
                pick = Some(i);
                break;
            }
        }
    }
    let Some(i) = pick else {
        if any && states(b, a) & FOCUSABLE != 0 {
            let r = b.call(&a.bus, &a.path, "org.a11y.atspi.Component", "GrabFocus", &[])?;
            return Ok(R { b: &r, p: 0 }.u32().unwrap_or(0) != 0);
        }
        return Ok(false);
    };
    match b.call_wait(&a.bus, &a.path, "org.a11y.atspi.Action", "DoAction", &[A::I(i)], Duration::from_millis(1500))? {
        Some(r) => Ok(R { b: &r, p: 0 }.u32().unwrap_or(0) != 0),
        None => Ok(true),
    }
}

pub fn press(it: &Item) -> bool {
    let Some(a) = acc_of(it) else { return false };
    with_bus(|b| do_action(b, &a, &["click", "press", "activate", "jump", "toggle", "open"], true)).unwrap_or(false)
}

pub fn insert(it: &Item, text: &str) -> bool {
    let Some(a) = acc_of(it) else { return false };
    with_bus(|b| {
        let _ = b.call(&a.bus, &a.path, "org.a11y.atspi.Component", "GrabFocus", &[]);
        let caret = b
            .call(&a.bus, &a.path, "org.freedesktop.DBus.Properties", "Get", &[A::S("org.a11y.atspi.Text"), A::S("CaretOffset")])
            .ok()
            .and_then(|r| R { b: &r, p: 0 }.variant_str())
            .and_then(|v| v.parse::<i32>().ok())
            .unwrap_or(-1);
        let pos = if caret >= 0 {
            caret
        } else {
            b.call(&a.bus, &a.path, "org.freedesktop.DBus.Properties", "Get", &[A::S("org.a11y.atspi.Text"), A::S("CharacterCount")]).ok().and_then(|r| R { b: &r, p: 0 }.variant_str()).and_then(|v| v.parse::<i32>().ok()).unwrap_or(0)
        };
        let r = b.call(&a.bus, &a.path, "org.a11y.atspi.EditableText", "InsertText", &[A::I(pos), A::S(text), A::I(text.chars().count() as i32)])?;
        Ok(R { b: &r, p: 0 }.u32().unwrap_or(0) != 0)
    })
    .unwrap_or(false)
}

pub fn move_to(x: i32, y: i32) -> Result<(), String> {
    if kde_wayland::active() {
        kde_wayland::move_to(x, y)
    } else {
        Ok(())
    }
}

pub fn click(x: i32, y: i32, which: &str, count: u32) -> Result<(), String> {
    if kde_wayland::active() {
        kde_wayland::click(x, y, which, count)
    } else {
        Ok(())
    }
}

pub fn drag(a: (i32, i32), b: (i32, i32)) -> Result<(), String> {
    if kde_wayland::active() {
        kde_wayland::drag(a, b)
    } else {
        Ok(())
    }
}

pub fn wheel(x: i32, y: i32, amount: i32) -> Result<(), String> {
    if kde_wayland::active() {
        kde_wayland::wheel(x, y, amount)
    } else {
        Ok(())
    }
}

pub fn type_text(s: &str) -> Result<(), String> {
    if let Some(it) = super::text_target() {
        if insert(&it, s) {
            return Ok(());
        }
    }
    if kde_wayland::active() && kde_wayland::uinput_available() {
        return kde_wayland::type_text(s, super::in_terminal_pub());
    }
    if let Some(it) = super::focused_item() {
        if insert(&it, s) {
            return Ok(());
        }
    }
    Err("could not type text into the focused control".into())
}

pub fn adapt_keys(spec: &str) -> String {
    spec.to_string()
}

pub fn vk_of(name: &str) -> Option<Key> {
    let n = name.trim().to_ascii_lowercase();
    Some(match n.as_str() {
        "ctrl" | "control" => 0xffe3,
        "alt" | "option" => 0xffe9,
        "shift" => 0xffe1,
        "win" | "windows" | "super" | "meta" | "cmd" | "command" => 0xffeb,
        "enter" | "return" => 0xff0d,
        "esc" | "escape" => 0xff1b,
        "tab" => 0xff09,
        "space" => 0x20,
        "backspace" => 0xff08,
        "delete" | "del" => 0xffff,
        "insert" => 0xff63,
        "home" => 0xff50,
        "end" => 0xff57,
        "pageup" | "pgup" => 0xff55,
        "pagedown" | "pgdn" => 0xff56,
        "left" => 0xff51,
        "up" => 0xff52,
        "right" => 0xff53,
        "down" => 0xff54,
        "plus" => 0x2b,
        "minus" => 0x2d,
        _ => {
            if let Some(f) = n.strip_prefix('f').and_then(|d| d.parse::<u32>().ok()) {
                if (1..=24).contains(&f) {
                    return Some(0xffbe + f - 1);
                }
            }
            let mut cs = n.chars();
            let c = cs.next()?;
            if cs.next().is_some() {
                return None;
            }
            c as u32
        }
    })
}

pub fn chord(keys: &[Key]) -> Result<(), String> {
    if kde_wayland::active() && kde_wayland::uinput_available() {
        kde_wayland::chord(keys)
    } else {
        Ok(())
    }
}

fn which(cmd: &str) -> bool {
    std::env::var("PATH").unwrap_or_default().split(':').any(|d| std::path::Path::new(d).join(cmd).is_file())
}

fn desktop_dirs() -> Vec<std::path::PathBuf> {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut v: Vec<std::path::PathBuf> = vec![format!("{home}/.local/share/applications").into(), format!("{home}/.local/share/flatpak/exports/share/applications").into()];
    let data = std::env::var("XDG_DATA_DIRS").unwrap_or_else(|_| "/usr/local/share:/usr/share".into());
    for d in data.split(':') {
        v.push(std::path::Path::new(d).join("applications"));
    }
    v.push("/var/lib/flatpak/exports/share/applications".into());
    v
}

fn find_app(want: &str) -> Option<(std::path::PathBuf, String)> {
    let mut best: Option<(u32, std::path::PathBuf, String)> = None;
    for d in desktop_dirs() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().map(|x| x != "desktop").unwrap_or(true) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&p) else { continue };
            if text.lines().any(|l| l.trim() == "NoDisplay=true") {
                continue;
            }
            let nm = text.lines().find_map(|l| l.strip_prefix("Name=")).unwrap_or("").to_lowercase();
            let exec = text.lines().find_map(|l| l.strip_prefix("Exec=")).unwrap_or("").to_string();
            let stem = p.file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
            let rank = if nm == want || stem == want || stem.ends_with(&format!(".{want}")) { 0 } else if nm.starts_with(want) { 1 } else if nm.contains(want) || stem.contains(want) { 2 } else { continue };
            if best.as_ref().map(|b| rank < b.0).unwrap_or(true) {
                best = Some((rank, p, exec));
            }
        }
    }
    best.map(|b| (b.1, b.2))
}

fn spawn(cmd: &str, args: &[&str]) -> bool {
    std::process::Command::new(cmd).args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().is_ok()
}

pub fn open(target: &str) -> Result<(), String> {
    let t = target.trim();
    if t.contains('/') || t.contains(':') || t.contains('.') {
        return if spawn("xdg-open", &[t]) { Ok(()) } else { Err(format!("could not open {t}")) };
    }
    let l = t.to_lowercase();
    let wants: Vec<&str> = aliases(l.as_str());
    for w in wants {
        if let Some((path, exec)) = find_app(w) {
            let id = path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            if which("gtk-launch") && spawn("gtk-launch", &[&id]) {
                return Ok(());
            }
            if which("gio") && spawn("gio", &["launch", &path.to_string_lossy()]) {
                return Ok(());
            }
            let parts: Vec<&str> = exec.split_whitespace().filter(|p| !p.starts_with('%')).collect();
            if let Some((cmd, rest)) = parts.split_first() {
                if spawn(cmd, rest) {
                    return Ok(());
                }
            }
        }
        if which(w) && spawn(w, &[]) {
            return Ok(());
        }
    }
    Err(format!("could not open {t}"))
}

fn close_button(b: &mut Bus, w: &Acc) -> Option<Acc> {
    let mut stack: Vec<(Acc, Option<Acc>)> = vec![(w.clone(), None)];
    let mut seen = 0usize;
    let mut best: Option<((u8, i32), Acc)> = None;
    while let Some((a, parent)) = stack.pop() {
        seen += 1;
        if seen > 2500 {
            break;
        }
        let r = role(b, &a);
        if seen > 1 && states(b, &a) & (SHOWING | VISIBLE) == 0 {
            continue;
        }
        if r == 43 {
            let nm = name(b, &a).trim().to_lowercase();
            if nm == "close" || nm == "close window" {
                let y = extents(b, &a).map(|e| e[1]).unwrap_or(i32::MAX);
                let controls = parent.as_ref().map(|p| kids(b, p).iter().any(|k| *k != a && role(b, k) == 43 && matches!(name(b, k).trim().to_lowercase().as_str(), "minimize" | "maximize" | "restore" | "unmaximize"))).unwrap_or(false);
                let score = (if controls { 0 } else { 1 }, y);
                if best.as_ref().map(|bb| score <= bb.0).unwrap_or(true) {
                    best = Some((score, a.clone()));
                }
            }
            continue;
        }
        if matches!(r, 62 | 7 | 44 | 29 | 61 | 79 | 40 | 26 | 27 | 116) {
            continue;
        }
        let mut ks = kids(b, &a);
        ks.truncate(300);
        ks.reverse();
        stack.extend(ks.into_iter().map(|k| (k, Some(a.clone()))));
    }
    best.map(|bb| bb.1)
}

pub fn focus(title: &str) -> Result<String, String> {
    if kde_wayland::active() {
        if let Ok(label) = kde_wayland::kwin_focus(title) {
            return Ok(label);
        }
    }
    let (acc, label) = with_bus(|b| {
        let frames = list_frames(b);
        let i = best_match(&frames, title).ok_or_else(|| format!("no open window matches \"{title}\""))?;
        Ok((frames[i].acc.clone(), frames[i].title()))
    })?;
    *lock(&TARGET) = Some(acc);
    raise_target();
    Ok(label)
}

pub fn close(title: &str) -> Result<(String, bool), String> {
    if kde_wayland::active() {
        if let Ok(res) = kde_wayland::kwin_close(title) {
            return Ok(res);
        }
    }
    let (acc, label, active) = with_bus(|b| {
        let frames = list_frames(b);
        let i = if title.trim().is_empty() { current(&frames) } else { best_match(&frames, title) };
        let i = i.ok_or_else(|| if title.trim().is_empty() { "there is no window to close; say which one".to_string() } else { format!("no open window matches \"{title}\"") })?;
        Ok((frames[i].acc.clone(), frames[i].title(), frames[i].st & ACTIVE != 0))
    })?;
    let pressed = with_bus(|b| match close_button(b, &acc) {
        Some(btn) => do_action(b, &btn, &["click", "press", "activate"], true),
        None => Ok(false),
    })
    .unwrap_or(false);
    if !pressed {
        if !active || !kde_wayland::active() || !kde_wayland::uinput_available() {
            return Err(format!("\"{label}\" has no Close button PC Maxxer can press, and it is not the window in front, so Alt+F4 would close another app. Ask the user to close it."));
        }
        *lock(&TARGET) = Some(acc.clone());
        let keys: Vec<Key> = ["alt", "f4"].iter().filter_map(|k| vk_of(k)).collect();
        let _ = chord(&keys);
    }
    let mut gone = false;
    for _ in 0..16 {
        std::thread::sleep(Duration::from_millis(150));
        if STOP.load(Ordering::Relaxed) {
            break;
        }
        gone = with_bus(|b| Ok(!list_frames(b).iter().any(|f| f.acc == acc && f.st & (SHOWING | VISIBLE) != 0))).unwrap_or(false);
        if gone {
            break;
        }
    }
    if gone {
        let mut tg = lock(&TARGET);
        if tg.as_ref() == Some(&acc) {
            *tg = None;
        }
    } else {
        *lock(&TARGET) = Some(acc);
    }
    Ok((label, gone))
}

pub fn start_hook() {
    if kde_wayland::active() {
        let _ = kde_wayland::start_evdev_hook();
    }
}

pub fn post_hook(on: bool) {
    ARMED.store(on, Ordering::SeqCst);
}

pub fn ai_cursor(_: bool) {}
