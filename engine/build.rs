use std::path::{Path, PathBuf};
use std::process::Command;

const SHARED: [&str; 5] = ["mm", "moe1_gux", "moe1_dnx", "moen_gu", "moen_down"];
const DEEP: [&str; 7] = ["e_dn", "e_gu", "pre8", "q8", "v4", "v4gu", "v8"];

fn main() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let shaders = manifest.join("shaders");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let glslang = std::env::var("LMX_GLSLANG").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("glslang"));
    println!("cargo:rerun-if-changed=shaders");
    println!("cargo:rerun-if-env-changed=LMX_GLSLANG");
    let mut list = String::new();
    let mut deep = String::new();
    let mut entries: Vec<PathBuf> = std::fs::read_dir(&shaders).map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.extension().map(|e| e == "comp").unwrap_or(false)).collect()).unwrap_or_default();
    entries.sort();
    let mut add = |src: &Path, name: &str, ds: bool, only: bool| {
        let dst = out.join(format!("{name}.spv"));
        compile(&glslang, src, &dst, ds);
        list.push_str(&format!("pub const {}: &[u8] = include_bytes!(r\"{}\");\n", name.to_uppercase(), dst.display()));
        if only {
            deep.push_str(&format!("(\"{name}\", {}), ", name.to_uppercase()));
        }
    };
    for src in entries {
        let name = src.file_stem().unwrap().to_string_lossy().to_string();
        let only = name.starts_with("ds_") || name.starts_with("at_") || DEEP.contains(&name.as_str());
        add(&src, &name, false, only);
        if SHARED.contains(&name.as_str()) {
            add(&src, &format!("ds_{name}"), true, true);
        }
    }
    list.push_str(&format!("pub const DEEP: &[(&str, &[u8])] = &[{deep}];\n"));
    std::fs::write(out.join("shaders.rs"), list).unwrap();
}

fn compile(glslang: &Path, src: &Path, dst: &Path, ds: bool) {
    let mut cmd = Command::new(glslang);
    cmd.args(["-V", "--target-env", "vulkan1.3"]);
    if ds {
        cmd.arg("-DDS=1");
    }
    match cmd.arg("-o").arg(dst).arg(src).status() {
        Ok(s) if s.success() => {}
        Ok(s) => panic!("shader compile failed ({s}) for {}", src.display()),
        Err(e) => panic!("cannot run glslang at {}: {e}", glslang.display()),
    }
}
