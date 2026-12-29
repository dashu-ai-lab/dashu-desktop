fn main() {
    // Native icons are embedded by Tauri, independently of frontend assets.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build();
}
