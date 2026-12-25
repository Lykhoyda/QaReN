mod common;

use qaren::redact::MachineIdentity;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;

// Intent: a machine name that is malformed or is this computer's own is refused before Node, GitHub
// or a device tool is started.
#[test]
fn a_refused_machine_name_ends_the_run_before_any_device_tool() {
    let own = MachineIdentity::current();
    let home = common::temp_dir("machine-name");
    let tools = home.join("tools");
    std::fs::create_dir(&tools).unwrap();
    let calls = home.join("calls");
    for name in ["gh", "git", "xcrun", "adb", "node"] {
        let path = tools.join(name);
        std::fs::write(&path, "#!/bin/sh\necho \"$0 $*\" >> \"$CALLS\"\nexit 1\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    std::fs::write(
        home.join("app.yaml"),
        "appId: com.rndevagent.testapp\ndevClientScheme: testapp\n",
    )
    .unwrap();
    std::fs::write(home.join("plan.md"), "# Home\n\n- See \"Home\"\n").unwrap();
    let path = format!("{}:{}", tools.display(), std::env::var("PATH").unwrap());
    let run = |verb: &[&str], name: &str| {
        let _ = std::fs::remove_file(&calls);
        let output = Command::new(env!("CARGO_BIN_EXE_qaren"))
            .args(verb)
            .args(["--plan-file", "plan.md", "--config", "app.yaml", "--json"])
            .current_dir(&*home)
            .env("QAREN_HOME", home.join("home"))
            .env("QAREN_MACHINE_NAME", name)
            .env("PATH", &path)
            .env("CALLS", &calls)
            .output()
            .unwrap();
        let receipt: serde_json::Value = serde_json::from_slice(&output.stdout)
            .unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&output.stderr)));
        (output.status.code(), receipt)
    };
    for name in [
        own.hostname.unwrap(),
        own.username.unwrap(),
        "a".repeat(33),
        "team/mac".into(),
    ] {
        for verb in [&["check"][..], &["pr", "12"]] {
            let (code, receipt) = run(verb, &name);
            assert_eq!(code, Some(4), "{receipt}");
            assert_eq!(receipt["failure"]["code"], "MACHINE_NAME_INVALID");
            assert_eq!(receipt["run_id"], "none");
            assert!(!receipt["failure"].to_string().contains(&name), "{receipt}");
            assert!(!calls.exists(), "{:?}", std::fs::read_to_string(&calls));
        }
    }
    // The same command with a good name gets past this check and starts the first of these tools.
    let (_, receipt) = run(&["pr", "12"], "mac-1");
    assert_ne!(receipt["failure"]["code"], "MACHINE_NAME_INVALID");
    assert!(calls.exists(), "{receipt}");
}
