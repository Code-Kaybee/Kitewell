use std::env;

const COMMIT_VARIABLES: [&str; 3] = ["KITEWELL_BUILD_COMMIT", "GIT_COMMIT", "BUILD_COMMIT"];

fn main() {
    for name in COMMIT_VARIABLES {
        println!("cargo:rerun-if-env-changed={name}");
    }
    println!("cargo:rustc-check-cfg=cfg(has_build_commit)");
    let commit = COMMIT_VARIABLES
        .iter()
        .filter_map(|name| env::var(name).ok())
        .map(|value| value.trim().to_owned())
        .find(|value| !value.is_empty());
    if let Some(commit) = commit {
        println!("cargo:rustc-env=KITEWELL_BUILD_COMMIT_VALUE={commit}");
        println!("cargo:rustc-cfg=has_build_commit");
    }
}
