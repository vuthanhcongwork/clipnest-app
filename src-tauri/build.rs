use std::{env, fs, path::PathBuf};

fn main() {
    // OAuth clients shipped inside the app, so users just press "sign in". The
    // file stays out of git; without it no cloud service is offered.
    let source = "clients.json";
    println!("cargo:rerun-if-changed={source}");
    let clients = fs::read_to_string(source).unwrap_or_else(|_| "{}".into());
    fs::write(PathBuf::from(env::var("OUT_DIR").unwrap()).join("clients.json"), clients).unwrap();
    tauri_build::build()
}
