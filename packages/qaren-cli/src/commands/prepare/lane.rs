use super::*;

// Nine 20 s limits, 3 minutes: three times the silence measured on a new simulator's first start at host load 222.
const LANE_MAX_UNANSWERED: usize = 9;

const HARDWARE_KEYBOARD_FIX: &str =
    "turn off I/O > Keyboard > Connect Hardware Keyboard in Simulator.app for this simulator, then re-run";

struct LaneBudget {
    deadline: u64,
    // Shared by every command of the lane, so the silence of a stuck simulator stays bounded in total.
    unanswered: usize,
}

// Pins the owned simulator's locale and keyboard before launch; the readback, not the write, decides.
pub(super) fn normalize_lane(ctx: &mut Ctx, udid: &str, deadline: u64) -> Result<(), Failure> {
    let started = ctx.runner.monotonic_ms();
    let mut budget = LaneBudget {
        deadline,
        unanswered: 0,
    };
    let unpinned = read_lane(ctx, udid, &mut budget)?;
    let pinned = ios::lane_defaults();
    for &entry in &unpinned {
        let action = format!("set {}", pinned[entry].1);
        lane_command(
            ctx,
            &ios::lane_write_spec(udid, entry),
            &mut budget,
            &action,
        )?;
    }
    let still = if unpinned.is_empty() {
        Vec::new()
    } else {
        read_lane(ctx, udid, &mut budget)?
    };
    if !still.is_empty() {
        let keys: Vec<&str> = still.iter().map(|&entry| pinned[entry].1).collect();
        return Err(lane_not_warm(
            format!(
                "the simulator did not keep the pinned value for {}",
                keys.join(", ")
            ),
            "check the simulator with `xcrun simctl spawn <udid> defaults read -g`, or erase it, then re-run",
        ));
    }
    let mut normalized: Vec<String> = unpinned
        .iter()
        .map(|&entry| pinned[entry].1.to_string())
        .collect();
    let hardware_keyboard = match ctx.runner.env_var("HOME") {
        Some(home) => {
            let output = lane_command(
                ctx,
                &ios::hardware_keyboard_spec(Path::new(&home), udid),
                &mut budget,
                "read ConnectHardwareKeyboard",
            )?;
            let initial = ios::parse_hardware_keyboard(&output);
            if initial == Some(false) {
                initial
            } else {
                lane_command(
                    ctx,
                    &ios::simulator_preferences_dir_spec(Path::new(&home)),
                    &mut budget,
                    "set ConnectHardwareKeyboard",
                )?;
                let set = lane_command(
                    ctx,
                    &ios::hardware_keyboard_write_spec(Path::new(&home), udid, false),
                    &mut budget,
                    "set ConnectHardwareKeyboard",
                )?;
                if !set.ok() {
                    lane_command(
                        ctx,
                        &ios::hardware_keyboard_write_spec(Path::new(&home), udid, true),
                        &mut budget,
                        "set ConnectHardwareKeyboard",
                    )?;
                }
                normalized.push("ConnectHardwareKeyboard".to_string());
                let readback = lane_command(
                    ctx,
                    &ios::hardware_keyboard_spec(Path::new(&home), udid),
                    &mut budget,
                    "read ConnectHardwareKeyboard",
                )?;
                ios::parse_hardware_keyboard(&readback)
            }
        }
        None => None,
    };
    if hardware_keyboard != Some(false) {
        return Err(lane_not_warm(
            "could not prove the hardware keyboard disconnected for this simulator after normalization",
            HARDWARE_KEYBOARD_FIX,
        ));
    }
    ctx.notes.push((
        "lane".to_string(),
        format!(
            "pinned {} keyboard, {} locale; {} value(s) normalized",
            ios::LANE_LAYOUT,
            ios::LANE_LOCALE,
            normalized.len()
        ),
    ));
    ctx.record.resources.lane = Some(crate::runrecord::LaneEvidence {
        device_id: udid.to_string(),
        build: ctx
            .record
            .build
            .as_ref()
            .map(|plan| plan.fingerprint.clone())
            .unwrap_or_default(),
        layout: ios::LANE_LAYOUT.to_string(),
        locale: ios::LANE_LOCALE.to_string(),
        normalized,
        hardware_keyboard,
        pinned_at: timefmt::iso8601_utc(ctx.runner.now_epoch_ms()),
        first_screen: None,
    });
    ctx.timings.push((
        "lane_normalize".to_string(),
        ctx.runner.monotonic_ms().saturating_sub(started),
    ));
    ctx.save()
}

fn read_lane(ctx: &mut Ctx, udid: &str, budget: &mut LaneBudget) -> Result<Vec<usize>, Failure> {
    let mut exports = Vec::new();
    for (domain, spec) in ios::lane_read_specs(udid).iter().enumerate() {
        let keys: Vec<&str> = ios::lane_defaults()
            .iter()
            .filter(|entry| entry.0 == domain)
            .map(|entry| entry.1)
            .collect();
        let output = lane_command(ctx, spec, budget, &format!("read {}", keys.join(", ")))?;
        exports.push(output.ok().then_some(output.stdout));
    }
    Ok(ios::lane_unpinned(&exports))
}

// Bounded by the launch budget; unlike run_budgeted_attempt it records no output, which holds device preferences.
// Repeats a command that ended at its limit, never one that answered. Each one reads or sets a fixed value, so a
// killed write that still lands is harmless.
fn lane_command(
    ctx: &mut Ctx,
    spec: &CmdSpec,
    budget: &mut LaneBudget,
    action: &str,
) -> Result<crate::exec::CmdOutput, Failure> {
    let mut tries = 0;
    loop {
        ensure_running(ctx.runner, "build")?;
        let remaining_s = budget.deadline.saturating_sub(ctx.runner.monotonic_ms()) / 1000;
        if tries > 0 && (remaining_s == 0 || budget.unanswered >= LANE_MAX_UNANSWERED) {
            let mut detail = format!(
                "could not {action}: no answer in up to {} s per try (tries: {tries}; unanswered settings commands in all: {})",
                spec.timeout_seconds, budget.unanswered
            );
            let next_action = if remaining_s == 0 {
                let build_seconds = ctx.record.scenario.deadlines.build_seconds;
                detail += &format!("; preparation budget of {build_seconds} s spent");
                "raise deadlines.build_seconds, then re-run"
            } else if spec.program == "xcrun" {
                "wait until the simulator shows its home screen, then re-run; if it refuses again, erase the simulator or choose another one"
            } else {
                // The keyboard switch is a preference file of this Mac, so nothing done to the simulator can help.
                HARDWARE_KEYBOARD_FIX
            };
            return Err(lane_not_warm(detail, next_action));
        }
        if remaining_s == 0 {
            return Err(launch_deadline_spent(&ctx.record.run_id));
        }
        let mut bounded = spec.clone();
        bounded.timeout_seconds = bounded.timeout_seconds.min(remaining_s);
        let output = ctx.runner.run(&bounded);
        ensure_running(ctx.runner, "build")?;
        if !output.timed_out {
            return Ok(output);
        }
        tries += 1;
        budget.unanswered += 1;
    }
}

pub(crate) fn lane_not_warm(detail: impl Into<String>, next_action: &str) -> Failure {
    Failure::new("lane", FailureCode::LaneNotWarm, detail, next_action)
}
