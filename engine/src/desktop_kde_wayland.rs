use super::{session_addr, which, Bus, A, ARMED, INJECTING, R, STOP};
use std::collections::HashSet;
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::MetadataExt;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// Linux x86_64 <linux/uinput.h> and <linux/input.h> ABI constants (verified via cc)
const UI_SET_EVBIT: usize = 0x4004_5564;
const UI_SET_KEYBIT: usize = 0x4004_5565;
const UI_SET_RELBIT: usize = 0x4004_5566;
const UI_SET_ABSBIT: usize = 0x4004_5567;
const UI_ABS_SETUP: usize = 0x401c_5504;
const UI_DEV_SETUP: usize = 0x405c_5503;
const UI_DEV_CREATE: usize = 0x5501;
const UI_DEV_DESTROY: usize = 0x5502;

const EVIOCSCLOCKID: usize = 0x4004_45a0;
const EVIOCGNAME_256: usize = 0x8100_4506;
const EVIOCGBIT_EVKEY_96: usize = 0x8060_4521;

const EV_SYN: u16 = 0x00;
const EV_KEY: u16 = 0x01;
const EV_REL: u16 = 0x02;
const EV_ABS: u16 = 0x03;

const SYN_REPORT: u16 = 0x00;
const REL_HWHEEL: u16 = 0x06;
const REL_WHEEL: u16 = 0x08;
const ABS_X: u16 = 0x00;
const ABS_Y: u16 = 0x01;

const BTN_LEFT: u16 = 0x110;
const BTN_RIGHT: u16 = 0x111;
const BTN_MIDDLE: u16 = 0x112;

const BUS_USB: u16 = 0x03;
const CLOCK_MONOTONIC: i32 = 1;
const O_NONBLOCK: i32 = 0x800;
const POLLIN: i16 = 0x0001;
const MAX_CLIPBOARD_BYTES: usize = 5 * 1024 * 1024;

// Linux evdev KEY_* codes
const KEY_ESC: u16 = 1;
const KEY_1: u16 = 2;
const KEY_2: u16 = 3;
const KEY_3: u16 = 4;
const KEY_4: u16 = 5;
const KEY_5: u16 = 6;
const KEY_6: u16 = 7;
const KEY_7: u16 = 8;
const KEY_8: u16 = 9;
const KEY_9: u16 = 10;
const KEY_0: u16 = 11;
const KEY_MINUS: u16 = 12;
const KEY_EQUAL: u16 = 13;
const KEY_BACKSPACE: u16 = 14;
const KEY_TAB: u16 = 15;
const KEY_Q: u16 = 16;
const KEY_W: u16 = 17;
const KEY_E: u16 = 18;
const KEY_R: u16 = 19;
const KEY_T: u16 = 20;
const KEY_Y: u16 = 21;
const KEY_U: u16 = 22;
const KEY_I: u16 = 23;
const KEY_O: u16 = 24;
const KEY_P: u16 = 25;
const KEY_LEFTBRACE: u16 = 26;
const KEY_RIGHTBRACE: u16 = 27;
const KEY_ENTER: u16 = 28;
const KEY_LEFTCTRL: u16 = 29;
const KEY_A: u16 = 30;
const KEY_S: u16 = 31;
const KEY_D: u16 = 32;
const KEY_F: u16 = 33;
const KEY_G: u16 = 34;
const KEY_H: u16 = 35;
const KEY_J: u16 = 36;
const KEY_K: u16 = 37;
const KEY_L: u16 = 38;
const KEY_SEMICOLON: u16 = 39;
const KEY_APOSTROPHE: u16 = 40;
const KEY_GRAVE: u16 = 41;
const KEY_LEFTSHIFT: u16 = 42;
const KEY_BACKSLASH: u16 = 43;
const KEY_Z: u16 = 44;
const KEY_X: u16 = 45;
const KEY_C: u16 = 46;
const KEY_V: u16 = 47;
const KEY_B: u16 = 48;
const KEY_N: u16 = 49;
const KEY_M: u16 = 50;
const KEY_COMMA: u16 = 51;
const KEY_DOT: u16 = 52;
const KEY_SLASH: u16 = 53;
const KEY_RIGHTSHIFT: u16 = 54;
const KEY_KPASTERISK: u16 = 55;
const KEY_LEFTALT: u16 = 56;
const KEY_SPACE: u16 = 57;
const KEY_F1: u16 = 59;
const KEY_F11: u16 = 87;
const KEY_F12: u16 = 88;
const KEY_F13: u16 = 183;
const KEY_F24: u16 = 194;
const KEY_KPMINUS: u16 = 74;
const KEY_KPPLUS: u16 = 78;
const KEY_KPDOT: u16 = 83;
const KEY_102ND: u16 = 86;
const KEY_RIGHTCTRL: u16 = 97;
const KEY_KPSLASH: u16 = 98;
const KEY_RIGHTALT: u16 = 100;
const KEY_HOME: u16 = 102;
const KEY_UP: u16 = 103;
const KEY_PAGEUP: u16 = 104;
const KEY_LEFT: u16 = 105;
const KEY_RIGHT: u16 = 106;
const KEY_END: u16 = 107;
const KEY_DOWN: u16 = 108;
const KEY_PAGEDOWN: u16 = 109;
const KEY_INSERT: u16 = 110;
const KEY_DELETE: u16 = 111;
const KEY_LEFTMETA: u16 = 125;
const KEY_RIGHTMETA: u16 = 126;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Timeval {
    tv_sec: i64,
    tv_usec: i64,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct InputEvent {
    time: Timeval,
    ev_type: u16,
    code: u16,
    value: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct InputId {
    bustype: u16,
    vendor: u16,
    product: u16,
    version: u16,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct UInputSetup {
    id: InputId,
    name: [u8; 80],
    ff_effects_max: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct InputAbsInfo {
    value: i32,
    minimum: i32,
    maximum: i32,
    fuzz: i32,
    flat: i32,
    resolution: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct UInputAbsSetup {
    code: u16,
    absinfo: InputAbsInfo,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

extern "C" {
    fn ioctl(fd: i32, request: usize, ...) -> i32;
    fn access(path: *const i8, mode: i32) -> i32;
    fn poll(fds: *mut PollFd, nfds: usize, timeout: i32) -> i32;
}

const VIRTUAL_POINTER_NAME: &str = "LocalMaxxer Virtual Pointer";
const VIRTUAL_KEYBOARD_NAME: &str = "LocalMaxxer Virtual Keyboard";

static HOOK_STARTED: AtomicBool = AtomicBool::new(false);
static CONTROLLER: Mutex<Option<UInputController>> = Mutex::new(None);
static SCREEN_CACHE: OnceLock<Mutex<Option<(Instant, (i32, i32))>>> = OnceLock::new();

pub fn active() -> bool {
    if std::env::var("LMX_KDE_WAYLAND").map(|v| v == "0").unwrap_or(false) {
        return false;
    }
    let is_wl = std::env::var("XDG_SESSION_TYPE").map(|v| v == "wayland").unwrap_or(false)
        || std::env::var("WAYLAND_DISPLAY").map(|v| !v.is_empty()).unwrap_or(false);
    if !is_wl {
        return false;
    }
    if std::env::var("LMX_KDE_WAYLAND").map(|v| v == "1").unwrap_or(false) {
        return true;
    }
    let desk = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default().to_ascii_lowercase();
    desk.contains("kde") || std::env::var("KDE_FULL_SESSION").map(|v| v == "true").unwrap_or(false)
}

fn parse_keymap_token(raw: &str) -> Option<&'static str> {
    let tok = raw.split(',').next().unwrap_or("").trim().to_ascii_lowercase();
    if tok.is_empty() {
        return None;
    }
    if tok == "fr" || tok.starts_with("fr_") || tok.starts_with("fr-") || tok == "azerty" {
        return Some("fr");
    }
    if tok == "us" || tok == "en" || tok.starts_with("en_") || tok.starts_with("en-") || tok == "qwerty" {
        return Some("us");
    }
    None
}

fn parse_kxkbrc_layout(content: &str) -> Option<&'static str> {
    let mut in_layout = false;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_layout = trimmed == "[Layout]";
            continue;
        }
        if in_layout {
            if let Some(rest) = trimmed.strip_prefix("LayoutList=") {
                if let Some(found) = parse_keymap_token(rest) {
                    return Some(found);
                }
            }
        }
    }
    None
}

fn detect_keymap_from_system() -> &'static str {
    let config_root = std::env::var("XDG_CONFIG_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("HOME").ok().map(|h| format!("{h}/.config")));
    if let Some(root) = config_root {
        let kxkb = Path::new(&root).join("kxkbrc");
        if let Ok(content) = fs::read_to_string(kxkb) {
            if let Some(found) = parse_kxkbrc_layout(&content) {
                return found;
            }
        }
    }
    for var in ["XKB_DEFAULT_LAYOUT", "LC_ALL", "LANG"] {
        if let Ok(val) = std::env::var(var) {
            if let Some(found) = parse_keymap_token(&val) {
                return found;
            }
        }
    }
    "us"
}

pub fn keymap() -> String {
    let explicit = std::env::var("LMX_KEYMAP").unwrap_or_default();
    let trimmed = explicit.trim().to_ascii_lowercase();
    if !trimmed.is_empty() && trimmed != "auto" {
        if let Some(found) = parse_keymap_token(&trimmed) {
            return found.to_string();
        }
    }
    detect_keymap_from_system().to_string()
}

pub fn uinput_available() -> bool {
    let p = CString::new("/dev/uinput").unwrap();
    // R_OK (4) | W_OK (2) = 6
    unsafe { access(p.as_ptr(), 6) == 0 }
}

pub fn parse_screen_size(output: &str) -> Option<(i32, i32)> {
    let mut clean = String::with_capacity(output.len());
    let mut chars = output.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for n in chars.by_ref() {
                if n.is_ascii_alphabetic() {
                    break;
                }
            }
            continue;
        }
        clean.push(c);
    }

    let mut preferred: Option<(i32, i32)> = None;
    let mut fallback: Option<(i32, i32)> = None;
    let mut cur_geom: Option<(i32, i32)> = None;
    let mut cur_primary = false;

    let flush = |geom: &mut Option<(i32, i32)>, prim: &mut bool, pref: &mut Option<(i32, i32)>, fb: &mut Option<(i32, i32)>| {
        if let Some(g) = geom.take() {
            if fb.is_none() {
                *fb = Some(g);
            }
            if *prim && pref.is_none() {
                *pref = Some(g);
            }
        }
        *prim = false;
    };

    for line in clean.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("Output:") {
            flush(&mut cur_geom, &mut cur_primary, &mut preferred, &mut fallback);
            continue;
        }
        let low = trimmed.to_ascii_lowercase();
        if low.contains("primary") || low.contains("priority 1") {
            cur_primary = true;
        }
        if let Some(pos) = trimmed.find("Geometry:") {
            let rest = trimmed[pos + "Geometry:".len()..].trim();
            if let Some(size_tok) = rest.split_whitespace().nth(1) {
                if let Some((ws, hs)) = size_tok.split_once('x') {
                    if let (Ok(w), Ok(h)) = (ws.parse::<i32>(), hs.parse::<i32>()) {
                        if w > 0 && h > 0 {
                            cur_geom = Some((w, h));
                        }
                    }
                }
            }
        }
    }
    flush(&mut cur_geom, &mut cur_primary, &mut preferred, &mut fallback);
    preferred.or(fallback)
}

pub fn screen_size() -> (i32, i32) {
    let cache = SCREEN_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(g) = cache.lock() {
        if let Some((at, sz)) = *g {
            if at.elapsed() < Duration::from_secs(10) {
                return sz;
            }
        }
    }
    let sz = Command::new("kscreen-doctor")
        .arg("-o")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .and_then(|o| {
            if o.status.success() {
                parse_screen_size(&String::from_utf8_lossy(&o.stdout))
            } else {
                None
            }
        })
        .unwrap_or((1920, 1080));
    if let Ok(mut g) = cache.lock() {
        *g = Some((Instant::now(), sz));
    }
    sz
}

fn setup_name(name: &str) -> [u8; 80] {
    let mut buf = [0u8; 80];
    let bytes = name.as_bytes();
    let n = bytes.len().min(79);
    buf[..n].copy_from_slice(&bytes[..n]);
    buf
}

fn emit_event(file: &mut File, ev_type: u16, code: u16, value: i32) -> Result<(), String> {
    let ev = InputEvent {
        time: Timeval::default(),
        ev_type,
        code,
        value,
    };
    let raw: [u8; std::mem::size_of::<InputEvent>()] = unsafe { std::mem::transmute(ev) };
    file.write_all(&raw).map_err(|e| format!("uinput write failed: {e}"))
}

fn emit_syn(file: &mut File) -> Result<(), String> {
    emit_event(file, EV_SYN, SYN_REPORT, 0)
}

fn all_keyboard_keys() -> Vec<u16> {
    let mut keys: Vec<u16> = vec![
        KEY_ESC, KEY_1, KEY_2, KEY_3, KEY_4, KEY_5, KEY_6, KEY_7, KEY_8, KEY_9, KEY_0,
        KEY_MINUS, KEY_EQUAL, KEY_BACKSPACE, KEY_TAB,
        KEY_Q, KEY_W, KEY_E, KEY_R, KEY_T, KEY_Y, KEY_U, KEY_I, KEY_O, KEY_P,
        KEY_LEFTBRACE, KEY_RIGHTBRACE, KEY_ENTER, KEY_LEFTCTRL,
        KEY_A, KEY_S, KEY_D, KEY_F, KEY_G, KEY_H, KEY_J, KEY_K, KEY_L,
        KEY_SEMICOLON, KEY_APOSTROPHE, KEY_GRAVE, KEY_LEFTSHIFT, KEY_BACKSLASH,
        KEY_Z, KEY_X, KEY_C, KEY_V, KEY_B, KEY_N, KEY_M,
        KEY_COMMA, KEY_DOT, KEY_SLASH, KEY_RIGHTSHIFT, KEY_KPASTERISK,
        KEY_LEFTALT, KEY_SPACE, KEY_KPMINUS, KEY_KPPLUS, KEY_KPDOT, KEY_102ND,
        KEY_RIGHTCTRL, KEY_KPSLASH, KEY_RIGHTALT,
        KEY_HOME, KEY_UP, KEY_PAGEUP, KEY_LEFT, KEY_RIGHT, KEY_END, KEY_DOWN,
        KEY_PAGEDOWN, KEY_INSERT, KEY_DELETE, KEY_LEFTMETA, KEY_RIGHTMETA,
    ];
    for c in KEY_F1..=68 {
        keys.push(c);
    }
    keys.push(KEY_F11);
    keys.push(KEY_F12);
    for c in KEY_F13..=KEY_F24 {
        keys.push(c);
    }
    keys.sort_unstable();
    keys.dedup();
    keys
}

struct UInputController {
    width: i32,
    height: i32,
    ptr: Option<File>,
    kbd: Option<File>,
    last_pos: Option<(i32, i32)>,
}

impl UInputController {
    fn new(width: i32, height: i32) -> Self {
        Self {
            width: width.max(2),
            height: height.max(2),
            ptr: None,
            kbd: None,
            last_pos: None,
        }
    }

    fn ensure_pointer(&mut self) -> Result<&mut File, String> {
        if self.ptr.is_none() {
            let sz = screen_size();
            self.width = sz.0.max(2);
            self.height = sz.1.max(2);
            let f = OpenOptions::new()
                .read(true)
                .write(true)
                .open("/dev/uinput")
                .map_err(|e| format!("cannot open /dev/uinput (is user in uinput group?): {e}"))?;
            let fd = f.as_raw_fd();
            unsafe {
                if ioctl(fd, UI_SET_EVBIT, EV_KEY as i32) < 0
                    || ioctl(fd, UI_SET_EVBIT, EV_REL as i32) < 0
                    || ioctl(fd, UI_SET_EVBIT, EV_ABS as i32) < 0
                    || ioctl(fd, UI_SET_KEYBIT, BTN_LEFT as i32) < 0
                    || ioctl(fd, UI_SET_KEYBIT, BTN_RIGHT as i32) < 0
                    || ioctl(fd, UI_SET_KEYBIT, BTN_MIDDLE as i32) < 0
                    || ioctl(fd, UI_SET_RELBIT, REL_WHEEL as i32) < 0
                    || ioctl(fd, UI_SET_RELBIT, REL_HWHEEL as i32) < 0
                    || ioctl(fd, UI_SET_ABSBIT, ABS_X as i32) < 0
                    || ioctl(fd, UI_SET_ABSBIT, ABS_Y as i32) < 0
                {
                    return Err("uinput pointer ioctl setup failed".into());
                }
                let abs_x = UInputAbsSetup {
                    code: ABS_X,
                    absinfo: InputAbsInfo { value: 0, minimum: 0, maximum: self.width - 1, ..Default::default() },
                };
                let abs_y = UInputAbsSetup {
                    code: ABS_Y,
                    absinfo: InputAbsInfo { value: 0, minimum: 0, maximum: self.height - 1, ..Default::default() },
                };
                let setup = UInputSetup {
                    id: InputId { bustype: BUS_USB, vendor: 0x1234, product: 0x5678, version: 1 },
                    name: setup_name(VIRTUAL_POINTER_NAME),
                    ff_effects_max: 0,
                };
                if ioctl(fd, UI_ABS_SETUP, &abs_x as *const _) < 0
                    || ioctl(fd, UI_ABS_SETUP, &abs_y as *const _) < 0
                    || ioctl(fd, UI_DEV_SETUP, &setup as *const _) < 0
                    || ioctl(fd, UI_DEV_CREATE) < 0
                {
                    return Err("uinput pointer device creation failed".into());
                }
            }
            std::thread::sleep(Duration::from_millis(150));
            self.ptr = Some(f);
        }
        Ok(self.ptr.as_mut().unwrap())
    }

    fn ensure_keyboard(&mut self) -> Result<&mut File, String> {
        if self.kbd.is_none() {
            let f = OpenOptions::new()
                .read(true)
                .write(true)
                .open("/dev/uinput")
                .map_err(|e| format!("cannot open /dev/uinput (is user in uinput group?): {e}"))?;
            let fd = f.as_raw_fd();
            unsafe {
                if ioctl(fd, UI_SET_EVBIT, EV_KEY as i32) < 0 {
                    return Err("uinput keyboard EV_KEY setup failed".into());
                }
                for key in all_keyboard_keys() {
                    if ioctl(fd, UI_SET_KEYBIT, key as i32) < 0 {
                        return Err(format!("uinput keyboard keybit {key} setup failed"));
                    }
                }
                let setup = UInputSetup {
                    id: InputId { bustype: BUS_USB, vendor: 0x1234, product: 0x5679, version: 1 },
                    name: setup_name(VIRTUAL_KEYBOARD_NAME),
                    ff_effects_max: 0,
                };
                if ioctl(fd, UI_DEV_SETUP, &setup as *const _) < 0 || ioctl(fd, UI_DEV_CREATE) < 0 {
                    return Err("uinput keyboard device creation failed".into());
                }
            }
            std::thread::sleep(Duration::from_millis(150));
            self.kbd = Some(f);
        }
        Ok(self.kbd.as_mut().unwrap())
    }

    fn move_abs(&mut self, x: i32, y: i32) -> Result<(), String> {
        let xc = x.clamp(0, self.width - 1);
        let yc = y.clamp(0, self.height - 1);
        let need_nudge = self.last_pos.is_none() || self.last_pos == Some((xc, yc));
        let w = self.width;
        let ptr = self.ensure_pointer()?;
        if need_nudge {
            let nx = if xc > 0 { xc - 1 } else { (xc + 1).min(w - 1) };
            emit_event(ptr, EV_ABS, ABS_X, nx)?;
            emit_event(ptr, EV_ABS, ABS_Y, yc)?;
            emit_syn(ptr)?;
            std::thread::sleep(Duration::from_millis(10));
        }
        emit_event(ptr, EV_ABS, ABS_X, xc)?;
        emit_event(ptr, EV_ABS, ABS_Y, yc)?;
        emit_syn(ptr)?;
        self.last_pos = Some((xc, yc));
        Ok(())
    }

    fn click(&mut self, x: i32, y: i32, which: &str, count: u32) -> Result<(), String> {
        let code = match which {
            "right" => BTN_RIGHT,
            "middle" => BTN_MIDDLE,
            _ => BTN_LEFT,
        };
        self.move_abs(x, y)?;
        std::thread::sleep(Duration::from_millis(40));
        let ptr = self.ensure_pointer()?;
        let clicks = count.clamp(1, 3);
        for i in 0..clicks {
            emit_event(ptr, EV_KEY, code, 1)?;
            emit_syn(ptr)?;
            std::thread::sleep(Duration::from_millis(30));
            emit_event(ptr, EV_KEY, code, 0)?;
            emit_syn(ptr)?;
            if i + 1 < clicks {
                std::thread::sleep(Duration::from_millis(60));
            }
        }
        Ok(())
    }

    fn drag(&mut self, a: (i32, i32), b: (i32, i32)) -> Result<(), String> {
        let (sx, sy) = (a.0.clamp(0, self.width - 1), a.1.clamp(0, self.height - 1));
        let (ex, ey) = (b.0.clamp(0, self.width - 1), b.1.clamp(0, self.height - 1));
        if (sx, sy) == (ex, ey) {
            return Ok(());
        }
        self.move_abs(sx, sy)?;
        std::thread::sleep(Duration::from_millis(40));
        let dist = (((ex - sx).pow(2) + (ey - sy).pow(2)) as f32).sqrt();
        let steps = ((dist / 16.0) as i32).clamp(8, 40);
        let ptr = self.ensure_pointer()?;
        emit_event(ptr, EV_KEY, BTN_LEFT, 1)?;
        emit_syn(ptr)?;
        std::thread::sleep(Duration::from_millis(30));
        let mut step_err = None;
        let mut final_pos = None;
        for i in 1..=steps {
            if STOP.load(Ordering::Relaxed) {
                break;
            }
            let t = i as f32 / steps as f32;
            let cx = (sx as f32 + (ex - sx) as f32 * t).round() as i32;
            let cy = (sy as f32 + (ey - sy) as f32 * t).round() as i32;
            if let Err(e) = emit_event(ptr, EV_ABS, ABS_X, cx).and_then(|_| emit_event(ptr, EV_ABS, ABS_Y, cy)).and_then(|_| emit_syn(ptr)) {
                step_err = Some(e);
                break;
            }
            final_pos = Some((cx, cy));
            std::thread::sleep(Duration::from_millis(12));
        }
        let _ = emit_event(ptr, EV_KEY, BTN_LEFT, 0).and_then(|_| emit_syn(ptr));
        if let Some(p) = final_pos {
            self.last_pos = Some(p);
        }
        if let Some(e) = step_err {
            return Err(e);
        }
        Ok(())
    }

    fn wheel(&mut self, x: i32, y: i32, amount: i32) -> Result<(), String> {
        let steps = amount.clamp(-30, 30);
        if steps == 0 {
            return Ok(());
        }
        self.move_abs(x, y)?;
        std::thread::sleep(Duration::from_millis(30));
        let ptr = self.ensure_pointer()?;
        // LocalMaxxer convention: amount > 0 is scroll down; Linux REL_WHEEL < 0 is scroll down.
        let dir = if steps > 0 { -1 } else { 1 };
        for _ in 0..steps.unsigned_abs() {
            if STOP.load(Ordering::Relaxed) {
                break;
            }
            emit_event(ptr, EV_REL, REL_WHEEL, dir)?;
            emit_syn(ptr)?;
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(())
    }

    fn chord_evdev(&mut self, mods: &[u16], mains: &[u16]) -> Result<(), String> {
        let kbd = self.ensure_keyboard()?;
        let mut pressed_mods = Vec::with_capacity(mods.len());
        let mut res = Ok(());
        for &m in mods {
            if let Err(e) = emit_event(kbd, EV_KEY, m, 1).and_then(|_| emit_syn(kbd)) {
                res = Err(e);
                break;
            }
            pressed_mods.push(m);
            std::thread::sleep(Duration::from_millis(15));
        }
        if res.is_ok() {
            for &k in mains {
                if let Err(e) = emit_event(kbd, EV_KEY, k, 1).and_then(|_| emit_syn(kbd)) {
                    res = Err(e);
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
                if let Err(e) = emit_event(kbd, EV_KEY, k, 0).and_then(|_| emit_syn(kbd)) {
                    res = Err(e);
                    break;
                }
                std::thread::sleep(Duration::from_millis(12));
            }
        }
        for m in pressed_mods.into_iter().rev() {
            let _ = emit_event(kbd, EV_KEY, m, 0).and_then(|_| emit_syn(kbd));
            std::thread::sleep(Duration::from_millis(10));
        }
        res
    }
}

impl Drop for UInputController {
    fn drop(&mut self) {
        if let Some(f) = self.ptr.take() {
            unsafe { ioctl(f.as_raw_fd(), UI_DEV_DESTROY); }
        }
        if let Some(f) = self.kbd.take() {
            unsafe { ioctl(f.as_raw_fd(), UI_DEV_DESTROY); }
        }
    }
}

fn with_ctrl<T>(f: impl FnOnce(&mut UInputController) -> Result<T, String>) -> Result<T, String> {
    let mut g = CONTROLLER.lock().unwrap_or_else(|e| e.into_inner());
    if g.is_none() {
        let (w, h) = screen_size();
        *g = Some(UInputController::new(w, h));
    }
    f(g.as_mut().unwrap())
}

// --- AZERTY FR & US keymap translation ---

fn char_to_evdev(ch: char, layout: &str) -> Option<(Vec<u16>, u16)> {
    let is_fr = !layout.eq_ignore_ascii_case("us");
    if ch == '\n' {
        return Some((vec![], KEY_ENTER));
    }
    if ch == '\t' {
        return Some((vec![], KEY_TAB));
    }
    if ch == ' ' {
        return Some((vec![], KEY_SPACE));
    }
    if ch.is_ascii_uppercase() {
        let (mut mods, code) = char_to_evdev(ch.to_ascii_lowercase(), layout)?;
        if !mods.contains(&KEY_LEFTSHIFT) {
            mods.push(KEY_LEFTSHIFT);
        }
        return Some((mods, code));
    }
    if ch.is_ascii_lowercase() {
        let code = if is_fr {
            match ch {
                'a' => KEY_Q,
                'q' => KEY_A,
                'z' => KEY_W,
                'w' => KEY_Z,
                'm' => KEY_SEMICOLON,
                'b' => KEY_B,
                'c' => KEY_C,
                'd' => KEY_D,
                'e' => KEY_E,
                'f' => KEY_F,
                'g' => KEY_G,
                'h' => KEY_H,
                'i' => KEY_I,
                'j' => KEY_J,
                'k' => KEY_K,
                'l' => KEY_L,
                'n' => KEY_N,
                'o' => KEY_O,
                'p' => KEY_P,
                'r' => KEY_R,
                's' => KEY_S,
                't' => KEY_T,
                'u' => KEY_U,
                'v' => KEY_V,
                'x' => KEY_X,
                'y' => KEY_Y,
                _ => return None,
            }
        } else {
            match ch {
                'a' => KEY_A, 'b' => KEY_B, 'c' => KEY_C, 'd' => KEY_D, 'e' => KEY_E,
                'f' => KEY_F, 'g' => KEY_G, 'h' => KEY_H, 'i' => KEY_I, 'j' => KEY_J,
                'k' => KEY_K, 'l' => KEY_L, 'm' => KEY_M, 'n' => KEY_N, 'o' => KEY_O,
                'p' => KEY_P, 'q' => KEY_Q, 'r' => KEY_R, 's' => KEY_S, 't' => KEY_T,
                'u' => KEY_U, 'v' => KEY_V, 'w' => KEY_W, 'x' => KEY_X, 'y' => KEY_Y,
                'z' => KEY_Z,
                _ => return None,
            }
        };
        return Some((vec![], code));
    }
    if ch.is_ascii_digit() {
        let code = match ch {
            '1' => KEY_1, '2' => KEY_2, '3' => KEY_3, '4' => KEY_4, '5' => KEY_5,
            '6' => KEY_6, '7' => KEY_7, '8' => KEY_8, '9' => KEY_9, '0' => KEY_0,
            _ => return None,
        };
        let mods = if is_fr { vec![KEY_LEFTSHIFT] } else { vec![] };
        return Some((mods, code));
    }
    if is_fr {
        let (mods, code): (&[u16], u16) = match ch {
            ',' => (&[], KEY_M),
            '?' => (&[KEY_LEFTSHIFT], KEY_M),
            ';' => (&[], KEY_COMMA),
            '.' => (&[KEY_LEFTSHIFT], KEY_COMMA),
            ':' => (&[], KEY_DOT),
            '/' => (&[KEY_LEFTSHIFT], KEY_DOT),
            '!' => (&[], KEY_SLASH),
            '&' => (&[], KEY_1),
            'é' => (&[], KEY_2),
            '~' => (&[KEY_RIGHTALT], KEY_2),
            '"' => (&[], KEY_3),
            '#' => (&[KEY_RIGHTALT], KEY_3),
            '\'' => (&[], KEY_4),
            '{' => (&[KEY_RIGHTALT], KEY_4),
            '(' => (&[], KEY_5),
            '[' => (&[KEY_RIGHTALT], KEY_5),
            '-' => (&[], KEY_6),
            '|' => (&[KEY_RIGHTALT], KEY_6),
            'è' => (&[], KEY_7),
            '`' => (&[KEY_RIGHTALT], KEY_7),
            '_' => (&[], KEY_8),
            '\\' => (&[KEY_RIGHTALT], KEY_8),
            'ç' => (&[], KEY_9),
            '^' => (&[KEY_RIGHTALT], KEY_9),
            'à' => (&[], KEY_0),
            '@' => (&[KEY_RIGHTALT], KEY_0),
            ')' => (&[], KEY_MINUS),
            ']' => (&[KEY_RIGHTALT], KEY_MINUS),
            '=' => (&[], KEY_EQUAL),
            '+' => (&[], KEY_KPPLUS),
            '}' => (&[KEY_RIGHTALT], KEY_EQUAL),
            '$' => (&[], KEY_RIGHTBRACE),
            'ù' => (&[], KEY_APOSTROPHE),
            '%' => (&[KEY_LEFTSHIFT], KEY_APOSTROPHE),
            '*' => (&[], KEY_BACKSLASH),
            '<' => (&[], KEY_102ND),
            '>' => (&[KEY_LEFTSHIFT], KEY_102ND),
            _ => return None,
        };
        Some((mods.to_vec(), code))
    } else {
        let (mods, code): (&[u16], u16) = match ch {
            '-' => (&[], KEY_MINUS),
            '_' => (&[KEY_LEFTSHIFT], KEY_MINUS),
            '=' => (&[], KEY_EQUAL),
            '+' => (&[], KEY_KPPLUS),
            '[' => (&[], KEY_LEFTBRACE),
            '{' => (&[KEY_LEFTSHIFT], KEY_LEFTBRACE),
            ']' => (&[], KEY_RIGHTBRACE),
            '}' => (&[KEY_LEFTSHIFT], KEY_RIGHTBRACE),
            '\\' => (&[], KEY_BACKSLASH),
            '|' => (&[KEY_LEFTSHIFT], KEY_BACKSLASH),
            ';' => (&[], KEY_SEMICOLON),
            ':' => (&[KEY_LEFTSHIFT], KEY_SEMICOLON),
            '\'' => (&[], KEY_APOSTROPHE),
            '"' => (&[KEY_LEFTSHIFT], KEY_APOSTROPHE),
            ',' => (&[], KEY_COMMA),
            '<' => (&[KEY_LEFTSHIFT], KEY_COMMA),
            '.' => (&[], KEY_DOT),
            '>' => (&[KEY_LEFTSHIFT], KEY_DOT),
            '/' => (&[], KEY_SLASH),
            '?' => (&[KEY_LEFTSHIFT], KEY_SLASH),
            '`' => (&[], KEY_GRAVE),
            '~' => (&[KEY_LEFTSHIFT], KEY_GRAVE),
            '!' => (&[KEY_LEFTSHIFT], KEY_1),
            '@' => (&[KEY_LEFTSHIFT], KEY_2),
            '#' => (&[KEY_LEFTSHIFT], KEY_3),
            '$' => (&[KEY_LEFTSHIFT], KEY_4),
            '%' => (&[KEY_LEFTSHIFT], KEY_5),
            '^' => (&[KEY_LEFTSHIFT], KEY_6),
            '&' => (&[KEY_LEFTSHIFT], KEY_7),
            '*' => (&[KEY_LEFTSHIFT], KEY_8),
            '(' => (&[KEY_LEFTSHIFT], KEY_9),
            ')' => (&[KEY_LEFTSHIFT], KEY_0),
            _ => return None,
        };
        Some((mods.to_vec(), code))
    }
}

pub fn keysyms_to_evdev(keys: &[u32], layout: &str) -> Result<(Vec<u16>, Vec<u16>), String> {
    let mut mods: Vec<u16> = Vec::new();
    let mut mains: Vec<u16> = Vec::new();
    let push_mod = |mods: &mut Vec<u16>, m: u16| {
        if !mods.contains(&m) {
            mods.push(m);
        }
    };
    let is_fr = !layout.eq_ignore_ascii_case("us");
    for &k in keys {
        match k {
            0xffe3 | 0xffe4 => push_mod(&mut mods, KEY_LEFTCTRL),
            0xffe9 | 0xffea => push_mod(&mut mods, KEY_LEFTALT),
            0xffe1 | 0xffe2 => push_mod(&mut mods, KEY_LEFTSHIFT),
            0xffeb | 0xffec => push_mod(&mut mods, KEY_LEFTMETA),
            0xff0d => mains.push(KEY_ENTER),
            0xff1b => mains.push(KEY_ESC),
            0xff09 => mains.push(KEY_TAB),
            0x20 => mains.push(KEY_SPACE),
            0xff08 => mains.push(KEY_BACKSPACE),
            0xffff => mains.push(KEY_DELETE),
            0xff63 => mains.push(KEY_INSERT),
            0xff50 => mains.push(KEY_HOME),
            0xff57 => mains.push(KEY_END),
            0xff55 => mains.push(KEY_PAGEUP),
            0xff56 => mains.push(KEY_PAGEDOWN),
            0xff51 => mains.push(KEY_LEFT),
            0xff52 => mains.push(KEY_UP),
            0xff53 => mains.push(KEY_RIGHT),
            0xff54 => mains.push(KEY_DOWN),
            0x2b => mains.push(KEY_KPPLUS),
            0x2d => mains.push(KEY_KPMINUS),
            0xffbe..=0xffc7 => mains.push(KEY_F1 + (k - 0xffbe) as u16), // F1..F10
            0xffc8 => mains.push(KEY_F11),
            0xffc9 => mains.push(KEY_F12),
            0xffca..=0xffd5 => mains.push(KEY_F13 + (k - 0xffca) as u16), // F13..F24
            c if c < 0x110000 => {
                let ch = char::from_u32(c).ok_or_else(|| format!("invalid keysym 0x{k:x}"))?;
                let (mut emods, code) = char_to_evdev(ch, layout).ok_or_else(|| format!("unsupported key '{ch}' for layout {layout}"))?;
                // On AZERTY FR, command shortcuts like Ctrl+1 or Alt+2 use unshifted physical digit key
                let has_cmd_mod = mods.iter().any(|m| matches!(*m, KEY_LEFTCTRL | KEY_LEFTALT | KEY_LEFTMETA));
                if is_fr && ch.is_ascii_digit() && has_cmd_mod {
                    emods.retain(|m| *m != KEY_LEFTSHIFT);
                }
                for m in emods {
                    push_mod(&mut mods, m);
                }
                mains.push(code);
            }
            other => return Err(format!("unsupported keysym 0x{other:x}")),
        }
    }
    Ok((mods, mains))
}

pub fn is_risky_evdev_combo(mods: &[u16], mains: &[u16]) -> bool {
    let has = |c: u16| mods.contains(&c);
    let ctrl = has(KEY_LEFTCTRL) || has(KEY_RIGHTCTRL);
    let alt = has(KEY_LEFTALT) || has(KEY_RIGHTALT);
    let meta = has(KEY_LEFTMETA) || has(KEY_RIGHTMETA);
    let l_key = char_to_evdev('l', &keymap()).map(|(_, c)| c).unwrap_or(KEY_L);

    if meta && mains.contains(&l_key) {
        return true; // super+l (lock screen)
    }
    if ctrl && alt && mains.contains(&l_key) {
        return true; // ctrl+alt+l
    }
    if ctrl && alt {
        for &k in mains {
            if matches!(k, KEY_DELETE | KEY_BACKSPACE | KEY_ESC | KEY_F11 | KEY_F12) || (KEY_F1..=68).contains(&k) {
                return true; // ctrl+alt+del / backspace / esc / tty switch
            }
        }
    }
    false
}

// --- Public input operations ---

pub fn move_to(x: i32, y: i32) -> Result<(), String> {
    with_ctrl(|c| c.move_abs(x, y))
}

pub fn click(x: i32, y: i32, which: &str, count: u32) -> Result<(), String> {
    with_ctrl(|c| c.click(x, y, which, count))
}

pub fn drag(a: (i32, i32), b: (i32, i32)) -> Result<(), String> {
    with_ctrl(|c| c.drag(a, b))
}

pub fn wheel(x: i32, y: i32, amount: i32) -> Result<(), String> {
    with_ctrl(|c| c.wheel(x, y, amount))
}

pub fn chord(keys: &[u32]) -> Result<(), String> {
    let (mods, mains) = keysyms_to_evdev(keys, &keymap())?;
    if is_risky_evdev_combo(&mods, &mains) {
        return Err("blocked dangerous keyboard shortcut on KDE Wayland".into());
    }
    let esc = mains.contains(&KEY_ESC);
    if esc {
        INJECTING.store(true, Ordering::SeqCst);
    }
    let r = with_ctrl(|c| c.chord_evdev(&mods, &mains));
    if esc {
        std::thread::sleep(Duration::from_millis(120));
        INJECTING.store(false, Ordering::SeqCst);
    }
    r
}

fn pick_backup_mime(mimes: &[String]) -> Option<(String, bool)> {
    let find = |pred: fn(&str) -> bool| mimes.iter().find(|m| pred(&m.to_ascii_lowercase())).cloned();
    if let Some(m) = find(|l| l == "image/png") {
        return Some((m, true));
    }
    if let Some(m) = find(|l| l.starts_with("image/")) {
        return Some((m, true));
    }
    if let Some(m) = find(|l| l == "text/uri-list") {
        return Some((m, false));
    }
    if let Some(m) = find(|l| l == "text/plain;charset=utf-8") {
        return Some((m, false));
    }
    if let Some(m) = find(|l| l.starts_with("text/plain")) {
        return Some((m, false));
    }
    if let Some(m) = find(|l| l == "text/html") {
        return Some((m, false));
    }
    mimes.first().cloned().map(|m| {
        let is_text = m.to_ascii_lowercase().starts_with("text/");
        (m, !is_text)
    })
}

fn snapshot_clipboard() -> Result<Option<(String, Vec<u8>)>, String> {
    let out = Command::new("wl-paste")
        .arg("--list-types")
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("wl-paste --list-types failed: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
        if err.contains("nothing is copied") || err.contains("no selection") || err.trim().is_empty() {
            return Ok(None);
        }
        return Err(format!("wl-paste --list-types failed: {}", err.trim()));
    }
    let mimes: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let Some((mime, non_text)) = pick_backup_mime(&mimes) else {
        return Ok(None);
    };
    let mut cmd = Command::new("wl-paste");
    cmd.args(["--type", &mime]);
    if !non_text {
        cmd.arg("--no-newline");
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("wl-paste backup spawn failed: {e}"))?;
    let mut buf = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        stdout
            .take((MAX_CLIPBOARD_BYTES + 1) as u64)
            .read_to_end(&mut buf)
            .map_err(|e| format!("wl-paste backup read failed: {e}"))?;
    }
    if buf.len() > MAX_CLIPBOARD_BYTES {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("clipboard payload > 5 MB ({mime}); aborting paste to protect data"));
    }
    let status = child.wait().map_err(|e| format!("wl-paste backup wait failed: {e}"))?;
    if !status.success() {
        return Err(format!("wl-paste backup failed for {mime}"));
    }
    Ok(Some((mime, buf)))
}

fn wl_copy_text(text: &str) -> Result<(), String> {
    let mut child = Command::new("wl-copy")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("wl-copy spawn failed: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(text.as_bytes()).map_err(|e| format!("wl-copy write failed: {e}"))?;
    }
    let status = child.wait().map_err(|e| format!("wl-copy wait failed: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("wl-copy exited with {status}"))
    }
}

fn wl_copy_bytes(mime: &str, data: &[u8]) -> Result<(), String> {
    let mut child = Command::new("wl-copy")
        .args(["--type", mime])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("wl-copy restore spawn failed: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(data).map_err(|e| format!("wl-copy restore write failed: {e}"))?;
    }
    let status = child.wait().map_err(|e| format!("wl-copy restore wait failed: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("wl-copy restore exited with {status}"))
    }
}

fn wl_clear() {
    let _ = Command::new("wl-copy")
        .arg("--clear")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn wait_clipboard_ready(expected: &str) -> bool {
    let want = expected.as_bytes();
    let deadline = Instant::now() + Duration::from_millis(400);
    while Instant::now() < deadline {
        if let Ok(mut child) = Command::new("wl-paste")
            .arg("--no-newline")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            let mut got = Vec::new();
            if let Some(stdout) = child.stdout.take() {
                let _ = stdout.take(want.len() as u64 + 64).read_to_end(&mut got);
            }
            let ok = child.wait().map(|s| s.success()).unwrap_or(false);
            if ok && got == want {
                return true;
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn type_direct(s: &str) -> Result<(), String> {
    let lay = keymap();
    let mut seq = Vec::new();
    for ch in s.chars() {
        if ch == '\r' {
            continue;
        }
        seq.push(char_to_evdev(ch, &lay).ok_or_else(|| format!("cannot type '{ch}' directly on layout {lay}"))?);
    }
    with_ctrl(|c| {
        for (mods, code) in seq {
            if STOP.load(Ordering::Relaxed) {
                return Ok(());
            }
            c.chord_evdev(&mods, &[code])?;
            std::thread::sleep(Duration::from_millis(8));
        }
        Ok(())
    })
}

pub fn type_text(s: &str, in_terminal: bool) -> Result<(), String> {
    if s.is_empty() {
        return Ok(());
    }
    if which("wl-copy") && which("wl-paste") {
        match snapshot_clipboard() {
            Ok(prev) => {
                if wl_copy_text(s).is_ok() {
                    if !wait_clipboard_ready(s) {
                        match prev {
                            Some((mime, data)) => {
                                let _ = wl_copy_bytes(&mime, &data);
                            }
                            None => wl_clear(),
                        }
                        return type_direct(s);
                    }
                    let v_key = char_to_evdev('v', &keymap()).map(|(_, c)| c).unwrap_or(KEY_V);
                    let mods: &[u16] = if in_terminal { &[KEY_LEFTCTRL, KEY_LEFTSHIFT] } else { &[KEY_LEFTCTRL] };
                    let paste_res = with_ctrl(|c| c.chord_evdev(mods, &[v_key]));
                    let wait_ms = (160 + s.len() / 15).clamp(200, 450) as u64;
                    std::thread::sleep(Duration::from_millis(wait_ms));
                    match prev {
                        Some((mime, data)) => {
                            let _ = wl_copy_bytes(&mime, &data);
                        }
                        None => wl_clear(),
                    }
                    return paste_res;
                }
                if let Some((mime, data)) = prev {
                    let _ = wl_copy_bytes(&mime, &data);
                }
            }
            Err(_) => {
                return type_direct(s);
            }
        }
    }
    type_direct(s)
}

// --- Physical Esc×2 (< 0.8s) kill-switch via /dev/input/event* ---

pub struct EscDoubleTapTracker {
    pub window_ms: u64,
    pub min_interval_ms: u64,
    last_esc_ms: Option<u64>,
}

impl EscDoubleTapTracker {
    pub fn new(window_ms: u64, min_interval_ms: u64) -> Self {
        Self { window_ms, min_interval_ms, last_esc_ms: None }
    }

    pub fn handle_press(&mut self, now_ms: u64) -> bool {
        match self.last_esc_ms {
            None => {
                self.last_esc_ms = Some(now_ms);
                false
            }
            Some(prev) => {
                let delta = now_ms.saturating_sub(prev);
                if delta < self.min_interval_ms {
                    return false;
                }
                if delta <= self.window_ms {
                    self.last_esc_ms = None;
                    true
                } else {
                    self.last_esc_ms = Some(now_ms);
                    false
                }
            }
        }
    }
}

pub fn is_ignored_device_name(name: &str) -> bool {
    name.starts_with("LocalMaxxer") || name.starts_with("SkyKDE")
}

fn bit_is_set(bits: &[u8], bit: u16) -> bool {
    let idx = (bit / 8) as usize;
    let mask = 1u8 << (bit % 8);
    bits.get(idx).map(|b| b & mask != 0).unwrap_or(false)
}

fn open_keyboard_devices() -> Vec<File> {
    let mut out = Vec::new();
    let mut seen: HashSet<(u64, u64)> = HashSet::new();
    let Ok(rd) = fs::read_dir("/dev/input") else { return out };
    let mut paths: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.file_name().and_then(|n| n.to_str()).map(|n| n.starts_with("event")).unwrap_or(false))
        .collect();
    paths.sort();

    for path in paths {
        let mut opts = OpenOptions::new();
        opts.read(true);
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(O_NONBLOCK);
        }
        let Ok(file) = opts.open(&path) else { continue };
        let Ok(meta) = file.metadata() else { continue };
        let id = (meta.dev(), meta.ino());
        if !seen.insert(id) {
            continue;
        }
        let fd = file.as_raw_fd();
        let mut name_buf = [0u8; 256];
        let nlen = unsafe { ioctl(fd, EVIOCGNAME_256, name_buf.as_mut_ptr()) };
        if nlen > 0 {
            let end = name_buf.iter().position(|&b| b == 0).unwrap_or((nlen as usize).min(name_buf.len()));
            let name = String::from_utf8_lossy(&name_buf[..end]);
            if is_ignored_device_name(&name) {
                continue;
            }
        }
        let mut key_bits = [0u8; 96];
        if unsafe { ioctl(fd, EVIOCGBIT_EVKEY_96, key_bits.as_mut_ptr()) } < 0 {
            continue;
        }
        if bit_is_set(&key_bits, KEY_ESC) && bit_is_set(&key_bits, KEY_A) {
            let clk = CLOCK_MONOTONIC;
            unsafe { ioctl(fd, EVIOCSCLOCKID, &clk as *const i32); }
            out.push(file);
        }
    }
    out
}

pub fn start_evdev_hook() -> bool {
    if HOOK_STARTED.swap(true, Ordering::SeqCst) {
        return true;
    }
    let initial = open_keyboard_devices();
    let available = !initial.is_empty();
    if !available {
        eprintln!("[warn] evdev Esc×2 kill-switch: no readable keyboard in /dev/input/event* (is user in input group?)");
    }
    std::thread::spawn(move || {
        let mut devs = initial;
        let mut tracker = EscDoubleTapTracker::new(800, 50);
        let hook_start = Instant::now();
        let mut raw = [0u8; std::mem::size_of::<InputEvent>() * 8];
        loop {
            if devs.is_empty() {
                std::thread::sleep(Duration::from_secs(2));
                devs = open_keyboard_devices();
                continue;
            }
            let mut pfds: Vec<PollFd> = devs.iter().map(|f| PollFd { fd: f.as_raw_fd(), events: POLLIN, revents: 0 }).collect();
            let rc = unsafe { poll(pfds.as_mut_ptr(), pfds.len(), 100) };
            if rc <= 0 {
                continue;
            }
            let mut drop_idx = Vec::new();
            for (i, pfd) in pfds.iter().enumerate() {
                if pfd.revents == 0 {
                    continue;
                }
                loop {
                    match devs[i].read(&mut raw) {
                        Ok(0) => {
                            drop_idx.push(i);
                            break;
                        }
                        Ok(n) => {
                            let ev_sz = std::mem::size_of::<InputEvent>();
                            for chunk in raw[..n].chunks_exact(ev_sz) {
                                let ev: InputEvent = unsafe { std::ptr::read_unaligned(chunk.as_ptr() as *const InputEvent) };
                                if ev.ev_type == EV_KEY && ev.code == KEY_ESC && ev.value == 1 {
                                    if ARMED.load(Ordering::Relaxed) && !INJECTING.load(Ordering::Relaxed) {
                                        if tracker.handle_press(hook_start.elapsed().as_millis() as u64) {
                                            STOP.store(true, Ordering::SeqCst);
                                        }
                                    }
                                }
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => {
                            drop_idx.push(i);
                            break;
                        }
                    }
                }
            }
            for i in drop_idx.into_iter().rev() {
                devs.remove(i);
            }
        }
    });
    available
}

// --- KWin /WindowsRunner & kglobalaccel D-Bus integration ---

#[derive(Clone, Debug, PartialEq)]
pub struct KWinWin {
    pub id: String,
    pub title: String,
    pub icon: String,
    pub relevance: f64,
}

impl<'a> R<'a> {
    fn f64_val(&mut self) -> Option<f64> {
        self.align(8);
        let v = f64::from_le_bytes(self.b.get(self.p..self.p + 8)?.try_into().ok()?);
        self.p += 8;
        Some(v)
    }

    fn skip_variant(&mut self) -> Option<()> {
        let sig = self.sig()?;
        match sig.as_str() {
            "s" | "o" => { self.str()?; }
            "g" => { self.sig()?; }
            "i" | "u" | "b" => { self.u32()?; }
            "y" => { self.p = self.p.checked_add(1)?; }
            "n" | "q" => { self.align(2); self.p = self.p.checked_add(2)?; }
            "x" | "t" | "d" => { self.align(8); self.p = self.p.checked_add(8)?; }
            "as" => {
                let len = self.u32()? as usize;
                let end = self.p.checked_add(len)?;
                while self.p < end {
                    self.str()?;
                }
            }
            _ => return None,
        }
        Some(())
    }

    pub(crate) fn krunner_matches(&mut self) -> Vec<KWinWin> {
        let mut out = Vec::new();
        let Some(arr_len) = self.u32() else { return out };
        self.align(8);
        let end = (self.p + arr_len as usize).min(self.b.len());
        while self.p < end {
            self.align(8);
            let Some(id) = self.str() else { break };
            let Some(title) = self.str() else { break };
            let Some(icon) = self.str() else { break };
            let Some(_kind) = self.i32() else { break };
            let Some(relevance) = self.f64_val() else { break };
            let Some(dict_len) = self.u32() else { break };
            self.align(8);
            let dict_end = (self.p + dict_len as usize).min(self.b.len());
            while self.p < dict_end {
                self.align(8);
                if self.str().is_none() || self.skip_variant().is_none() {
                    self.p = dict_end;
                    break;
                }
            }
            self.p = dict_end;
            out.push(KWinWin { id, title, icon, relevance });
        }
        out
    }
}

pub fn kwin_list_windows(query: &str) -> Result<Vec<KWinWin>, String> {
    let mut bus = Bus::open(&session_addr())?;
    let reply = bus.call(
        "org.kde.KWin",
        "/WindowsRunner",
        "org.kde.krunner1",
        "Match",
        &[A::S(query)],
    )?;
    let mut list = R { b: &reply, p: 0 }.krunner_matches();
    list.sort_by(|a, b| b.relevance.partial_cmp(&a.relevance).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase())));
    Ok(list)
}

fn kwin_run_match(id: &str) -> Result<(), String> {
    let mut bus = Bus::open(&session_addr())?;
    let _ = bus.call(
        "org.kde.KWin",
        "/WindowsRunner",
        "org.kde.krunner1",
        "Run",
        &[A::S(id), A::S("")],
    )?;
    Ok(())
}

pub fn kwin_invoke_shortcut(name: &str) -> Result<(), String> {
    let mut bus = Bus::open(&session_addr())?;
    let _ = bus.call(
        "org.kde.kglobalaccel",
        "/component/kwin",
        "org.kde.kglobalaccel.Component",
        "invokeShortcut",
        &[A::S(name)],
    )?;
    Ok(())
}

fn norm(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_alphanumeric() || *c == ' ' || *c == '-' || *c == '_').collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ")
}

fn kde_alias(q: &str) -> &str {
    match q {
        "navigateur" | "browser" => "brave",
        "fichiers" | "explorateur" | "files" | "file manager" | "explorer" => "dolphin",
        "terminal" | "console" => "konsole",
        "calculatrice" | "calculator" | "calc" => "kcalc",
        "parametres" | "reglages" | "settings" | "control panel" => "systemsettings",
        "editeur" | "text editor" | "notepad" | "editor" => "kate",
        "musique" | "youtube music" | "yt music" | "ytm" => "youtube-music-desktop-app",
        "vscode" | "vs code" => "code",
        other => other,
    }
}

fn score_segment(seg: &str, q_alias: &str, q: &str) -> u32 {
    if seg.is_empty() {
        return 0;
    }
    if seg == q_alias || seg == q {
        100
    } else if seg.starts_with(&format!("{q_alias} ")) {
        92
    } else if seg.contains(q_alias) && q_alias.len() >= 3 {
        80
    } else if q != q_alias && seg.contains(q) && q.len() >= 3 {
        76
    } else {
        0
    }
}

pub fn score_windows<'a>(query: &str, wins: &'a [KWinWin]) -> Option<&'a KWinWin> {
    let q = norm(query);
    if q.len() < 2 {
        return None;
    }
    let qa = kde_alias(&q);
    let mut best: Option<(u32, &'a KWinWin)> = None;
    for w in wins {
        let title_n = norm(&w.title);
        if title_n == "localmaxxer" {
            continue;
        }
        let icon_n = norm(&w.icon);
        let icon_tail = icon_n.rsplit('.').next().unwrap_or(&icon_n);
        let segs: Vec<&str> = w.title.split(" — ").flat_map(|s| s.split(" - ")).map(str::trim).filter(|s| !s.is_empty()).collect();
        let mut score = if title_n == q || title_n == qa {
            120
        } else {
            let ic = score_segment(&icon_n, qa, &q).max(score_segment(icon_tail, qa, &q));
            if ic >= 80 { ic + 10 } else { 0 }
        };
        if score == 0 {
            if let Some(tail) = segs.last() {
                score = score_segment(&norm(tail), qa, &q);
            }
        }
        if score == 0 {
            score = score_segment(&title_n, qa, &q);
        }
        if score > 0 && best.map(|(bs, _)| score > bs).unwrap_or(true) {
            best = Some((score, w));
        }
    }
    best.map(|(_, w)| w)
}

pub fn kwin_focus(title: &str) -> Result<String, String> {
    let wins = kwin_list_windows("")?;
    let hit = score_windows(title, &wins).ok_or_else(|| format!("no open KWin window matches \"{title}\""))?;
    kwin_run_match(&hit.id)?;
    std::thread::sleep(Duration::from_millis(150));
    Ok(hit.title.clone())
}

pub fn kwin_close(title: &str) -> Result<(String, bool), String> {
    if title.trim().is_empty() {
        return Err("empty title for kwin_close".into());
    }
    let wins = kwin_list_windows("")?;
    let hit = score_windows(title, &wins).ok_or_else(|| format!("no open KWin window matches \"{title}\""))?.clone();
    kwin_run_match(&hit.id)?;
    std::thread::sleep(Duration::from_millis(150));
    kwin_invoke_shortcut("Window Close")?;
    let mut gone = false;
    for _ in 0..8 {
        std::thread::sleep(Duration::from_millis(150));
        if STOP.load(Ordering::Relaxed) {
            break;
        }
        if let Ok(cur) = kwin_list_windows("") {
            if !cur.iter().any(|w| w.id == hit.id) {
                gone = true;
                break;
            }
        }
    }
    Ok((hit.title, gone))
}

// --- Screen Capture (PipeWire portal helper + Spectacle fallback) ---

pub struct CapturedScreen {
    pub orig_w: i32,
    pub orig_h: i32,
    pub mime: String,
    pub data_b64: String,
    pub backend: String,
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };
        out.push(TABLE[b0 >> 2] as char);
        out.push(TABLE[((b0 & 3) << 4) | (b1 >> 4)] as char);
        out.push(if chunk.len() > 1 { TABLE[((b1 & 0xf) << 2) | (b2 >> 6)] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[b2 & 0x3f] as char } else { '=' });
    }
    out
}

fn portal_token_path() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("LMX_PORTAL_TOKEN") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() && fs::metadata(&p).map(|m| m.len() > 0).unwrap_or(false) {
            return Some(p);
        }
    }
    let state_root = std::env::var("XDG_STATE_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("HOME").ok().map(|h| format!("{h}/.local/state")))?;
    let p = PathBuf::from(state_root).join("localmaxxer/portal-restore-token");
    if p.is_file() && fs::metadata(&p).map(|m| m.len() > 0).unwrap_or(false) {
        return Some(p);
    }
    None
}

fn screencast_helper_path() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        for anc in exe.ancestors().skip(1).take(5) {
            let p = anc.join("scripts").join("kde-screencast-helper.py");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    let cwd = Path::new("scripts/kde-screencast-helper.py");
    cwd.is_file().then(|| cwd.to_path_buf())
}

const MAX_SCREENSHOT_BYTES: usize = 11 * 1024 * 1024;

fn create_private_tmp(path: &Path) -> Result<(), String> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path).map(|_| ()).map_err(|e| format!("failed to create temp screenshot: {e}"))
}

fn try_pipewire_capture(max_width: u32) -> Option<CapturedScreen> {
    let token = portal_token_path()?;
    let helper = screencast_helper_path()?;
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let out_file = PathBuf::from(format!("/dev/shm/lmx-pw-{}-{ts}.png", std::process::id()));
    create_private_tmp(&out_file).ok()?;
    let res = Command::new("/usr/bin/python3")
        .args([
            helper.to_string_lossy().as_ref(),
            "--once",
            "--token-file",
            token.to_string_lossy().as_ref(),
            "--width",
            &max_width.to_string(),
            "--out",
            out_file.to_string_lossy().as_ref(),
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !res.status.success() || !out_file.is_file() {
        let _ = fs::remove_file(&out_file);
        return None;
    }
    let bytes = fs::read(&out_file).ok();
    let _ = fs::remove_file(&out_file);
    let bytes = bytes.filter(|b| !b.is_empty() && b.len() <= MAX_SCREENSHOT_BYTES)?;
    let line = String::from_utf8_lossy(&res.stdout);
    let (ow, oh) = screen_size();
    let (w, h) = line
        .split_whitespace()
        .collect::<Vec<_>>()
        .windows(3)
        .find(|ws| ws[0] == "OK")
        .and_then(|ws| Some((ws[1].parse::<i32>().ok()?, ws[2].parse::<i32>().ok()?)))
        .unwrap_or((ow, oh));
    let mime = if bytes.starts_with(&[0xff, 0xd8]) { "image/jpeg" } else { "image/png" }.to_string();
    Some(CapturedScreen { orig_w: w, orig_h: h, mime, data_b64: base64_encode(&bytes), backend: "pipewire".into() })
}

pub fn capture_screen(max_width: u32) -> Result<CapturedScreen, String> {
    if let Some(shot) = try_pipewire_capture(max_width) {
        return Ok(shot);
    }
    if !which("spectacle") {
        return Err("spectacle not found on PATH".into());
    }
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp = PathBuf::from(format!("/tmp/lmx-shot-{}-{ts}.png", std::process::id()));
    create_private_tmp(&tmp)?;
    let out = Command::new("spectacle")
        .args(["-b", "-n", "-f", "-o", tmp.to_string_lossy().as_ref()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("failed to run spectacle: {e}"))?;
    if !out.status.success() || !tmp.is_file() {
        let _ = fs::remove_file(&tmp);
        return Err(format!("spectacle failed ({}): {}", out.status, String::from_utf8_lossy(&out.stderr).trim()));
    }
    let bytes = fs::read(&tmp).map_err(|e| format!("failed to read spectacle output: {e}"));
    let _ = fs::remove_file(&tmp);
    let bytes = bytes?;
    if bytes.is_empty() {
        return Err("spectacle produced an empty screenshot".into());
    }
    if bytes.len() > MAX_SCREENSHOT_BYTES {
        return Err(format!("screenshot too large ({} bytes, limit {} bytes)", bytes.len(), MAX_SCREENSHOT_BYTES));
    }
    let (w, h) = screen_size();
    Ok(CapturedScreen {
        orig_w: w,
        orig_h: h,
        mime: "image/png".into(),
        data_b64: base64_encode(&bytes),
        backend: "spectacle".into(),
    })
}

pub fn doctor_report() -> String {
    let mut lines = Vec::new();
    let wl = active();
    lines.push(format!("KDE Wayland mode : {}", if wl { "ACTIVE" } else { "INACTIVE" }));
    lines.push(format!("Keymap           : {}", keymap()));
    let (sw, sh) = screen_size();
    lines.push(format!("Screen           : {sw}x{sh}"));
    lines.push(format!("/dev/uinput      : {}", if uinput_available() { "OK (rw)" } else { "MISSING/NO PERM (add user to uinput group)" }));
    let kbs = open_keyboard_devices().len();
    lines.push(format!("evdev Escx2      : {} ({kbs} keyboard(s))", if kbs > 0 { "OK" } else { "NO READABLE KEYBOARD (add user to input group)" }));
    match kwin_list_windows("") {
        Ok(wins) => lines.push(format!("KWin Runner      : OK ({} windows)", wins.len())),
        Err(e) => lines.push(format!("KWin Runner      : WARN ({e})")),
    }
    for bin in ["wl-copy", "wl-paste", "spectacle", "kscreen-doctor", "qdbus6"] {
        lines.push(format!("{bin:16} : {}", if which(bin) { "OK" } else { "MISSING" }));
    }
    lines.push(format!(
        "PipeWire token   : {}",
        portal_token_path().map(|p| format!("OK ({})", p.display())).unwrap_or_else(|| "absent (spectacle fallback active)".into())
    ));
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_struct_sizes_match_linux_x86_64() {
        assert_eq!(std::mem::size_of::<InputEvent>(), 24);
        assert_eq!(std::mem::size_of::<UInputSetup>(), 92);
        assert_eq!(std::mem::size_of::<UInputAbsSetup>(), 28);
        assert_eq!(std::mem::size_of::<InputAbsInfo>(), 24);
        assert_eq!(std::mem::size_of::<InputId>(), 8);
    }

    #[test]
    fn azerty_and_us_keymap_translation() {
        assert_eq!(char_to_evdev('a', "fr"), Some((vec![], KEY_Q)));
        assert_eq!(char_to_evdev('q', "fr"), Some((vec![], KEY_A)));
        assert_eq!(char_to_evdev('z', "fr"), Some((vec![], KEY_W)));
        assert_eq!(char_to_evdev('w', "fr"), Some((vec![], KEY_Z)));
        assert_eq!(char_to_evdev('m', "fr"), Some((vec![], KEY_SEMICOLON)));
        assert_eq!(char_to_evdev(',', "fr"), Some((vec![], KEY_M)));
        assert_eq!(char_to_evdev('é', "fr"), Some((vec![], KEY_2)));
        assert_eq!(char_to_evdev('{', "fr"), Some((vec![KEY_RIGHTALT], KEY_4)));
        assert_eq!(char_to_evdev('1', "fr"), Some((vec![KEY_LEFTSHIFT], KEY_1)));
        assert_eq!(char_to_evdev('a', "us"), Some((vec![], KEY_A)));
        assert_eq!(char_to_evdev('1', "us"), Some((vec![], KEY_1)));

        // Ctrl+1 on AZERTY FR drops Shift so tab switching works
        let (mods, mains) = keysyms_to_evdev(&[0xffe3, '1' as u32], "fr").unwrap();
        assert_eq!(mods, vec![KEY_LEFTCTRL]);
        assert_eq!(mains, vec![KEY_1]);

        assert!(is_risky_evdev_combo(&[KEY_LEFTCTRL, KEY_LEFTALT], &[KEY_DELETE]));
        assert!(is_risky_evdev_combo(&[KEY_LEFTCTRL, KEY_LEFTALT], &[KEY_F1]));
        assert!(is_risky_evdev_combo(&[KEY_LEFTMETA], &[KEY_L]));
        assert!(!is_risky_evdev_combo(&[KEY_LEFTCTRL], &[KEY_C]));
    }

    #[test]
    fn esc_double_tap_tracker_debounce_and_window() {
        let mut t = EscDoubleTapTracker::new(800, 50);
        assert!(!t.handle_press(1000));
        // Duplicate HID event within 50ms ignored
        assert!(!t.handle_press(1020));
        // Real second press within 800ms triggers stop
        assert!(t.handle_press(1400));
        // Resets after triggering
        assert!(!t.handle_press(1500));
        // Too late (>800ms) starts a new window
        assert!(!t.handle_press(2400));
        assert!(t.handle_press(3199));

        assert!(is_ignored_device_name("LocalMaxxer Virtual Keyboard"));
        assert!(is_ignored_device_name("LocalMaxxer Virtual Pointer"));
        assert!(!is_ignored_device_name("Generic USB Keyboard"));
    }

    #[test]
    fn keymap_autodetection_parses_kxkbrc_and_tokens() {
        assert_eq!(parse_kxkbrc_layout("[Layout]\nLayoutList=fr,us\nUse=true\n"), Some("fr"));
        assert_eq!(parse_kxkbrc_layout("[Layout]\nLayoutList=us\n"), Some("us"));
        assert_eq!(parse_kxkbrc_layout("[General]\nLayoutList=fr\n"), None);
        assert_eq!(parse_keymap_token("fr_FR.UTF-8"), Some("fr"));
        assert_eq!(parse_keymap_token("en_US.UTF-8"), Some("us"));
        assert_eq!(parse_keymap_token("azerty"), Some("fr"));
        assert_eq!(parse_keymap_token("qwerty"), Some("us"));
        assert_eq!(parse_keymap_token(""), None);
    }

    #[test]
    fn parse_kscreen_doctor_output_with_ansi() {
        let sample = "\x1b[01;32mOutput: 1 HDMI-A-1\x1b[00m\n\tpriority 2\n\tGeometry: 0,0 1280x720\nOutput: 2 DP-1\n\tpriority 1\n\tGeometry: 1280,0 1920x1080\n";
        assert_eq!(parse_screen_size(sample), Some((1920, 1080)));
        assert_eq!(parse_screen_size("garbage"), None);
    }

    #[test]
    fn score_windows_prefers_exact_and_aliases() {
        let wins = vec![
            KWinWin { id: "1".into(), title: "LocalMaxxer".into(), icon: "localmaxxer".into(), relevance: 1.0 },
            KWinWin { id: "2".into(), title: "Home — Dolphin".into(), icon: "system-file-manager".into(), relevance: 0.9 },
            KWinWin { id: "3".into(), title: "konsole — Konsole".into(), icon: "utilities-terminal".into(), relevance: 0.8 },
            KWinWin { id: "4".into(), title: "GitHub - Brave".into(), icon: "brave-browser".into(), relevance: 0.7 },
        ];
        assert_eq!(score_windows("fichiers", &wins).map(|w| w.id.as_str()), Some("2"));
        assert_eq!(score_windows("terminal", &wins).map(|w| w.id.as_str()), Some("3"));
        assert_eq!(score_windows("navigateur", &wins).map(|w| w.id.as_str()), Some("4"));
        assert_eq!(score_windows("localmaxxer", &wins), None);
    }

    #[test]
    fn krunner_dbus_wire_decoding() {
        use super::super::W;
        let mut inner = W { b: Vec::new() };
        inner.pad(8);
        inner.str("win-42");
        inner.str("Notes — Kate");
        inner.str("kate");
        inner.i32(100);
        inner.pad(8);
        inner.b.extend_from_slice(&0.95f64.to_le_bytes());
        inner.u32(0); // empty a{sv}

        let mut outer = W { b: Vec::new() };
        outer.u32(inner.b.len() as u32);
        outer.pad(8);
        outer.b.extend_from_slice(&inner.b);

        let decoded = R { b: &outer.b, p: 0 }.krunner_matches();
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded[0].id, "win-42");
        assert_eq!(decoded[0].title, "Notes — Kate");
        assert_eq!(decoded[0].icon, "kate");
        assert!((decoded[0].relevance - 0.95).abs() < 1e-6);
    }

    #[test]
    fn ignored_device_names_include_skykde() {
        assert!(is_ignored_device_name("LocalMaxxer virtual keyboard"));
        assert!(is_ignored_device_name("SkyKDE virtual keyboard"));
        assert!(!is_ignored_device_name("Razer BlackWidow"));
    }
}
