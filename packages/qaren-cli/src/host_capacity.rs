use crate::exec::{CmdOutput, CmdSpec, Runner};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;

const GIB: u64 = 1024 * 1024 * 1024;
pub const LANE_HEADROOM: u64 = 4 * GIB;
// Before a native build: how long a host short of memory may wait, and how often it is read.
pub const MEMORY_WAIT_MS: u64 = 600_000;
pub const MEMORY_POLL_MS: u64 = 5_000;

pub(crate) const BUILD_HOST_SAMPLE_MS: u64 = 5_000;
pub(crate) const BUILD_HOST_PEAK_PREFIX: &str = "build_host_peak:";

pub struct Memory {
    pub free: u64,
    pub available: u64,
    pub compressed: Option<u64>,
    pub pressure: Option<bool>,
}

impl Memory {
    pub fn lanes(&self) -> u64 {
        self.available / LANE_HEADROOM
    }

    pub fn constrained(&self) -> bool {
        self.pressure == Some(true) || self.lanes() == 0
    }
}

pub struct Cpu {
    pub load: [f64; 3],
    pub cores: usize,
    pub idle: f64,
}

impl Cpu {
    pub fn constrained(&self) -> bool {
        self.load[0] >= self.cores as f64 || self.idle < 10.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Pressure {
    Normal,
    Warning,
    Critical,
}

impl Pressure {
    fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Warning => "warning",
            Self::Critical => "critical",
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct HostReading {
    pub load_1m: Option<f64>,
    pub cores: Option<usize>,
    pub pressure: Option<Pressure>,
    pub swap_used_bytes: Option<u64>,
}

impl HostReading {
    fn has_measurements(self) -> bool {
        self.load_1m.is_some() || self.pressure.is_some() || self.swap_used_bytes.is_some()
    }
}

#[derive(Default)]
pub(crate) struct BuildHostPeak {
    load: Option<f64>,
    cores: Option<usize>,
    worst: Option<Pressure>,
    baseline_swap: Option<u64>,
    swap_growth: Option<u64>,
    pressure: Option<Pressure>,
    observed_at: u64,
    warning_ms: u64,
    critical_ms: u64,
}

impl BuildHostPeak {
    pub(crate) fn start(now_ms: u64, reading: Option<HostReading>) -> Self {
        let mut peak = Self {
            observed_at: now_ms,
            baseline_swap: reading.and_then(|sample| sample.swap_used_bytes),
            ..Self::default()
        };
        peak.observe(now_ms, reading);
        peak
    }

    pub(crate) fn observe(&mut self, now_ms: u64, reading: Option<HostReading>) {
        self.record_elapsed(now_ms);
        let reading = reading.unwrap_or_default();
        self.pressure = reading.pressure;
        if let Some(load) = reading.load_1m {
            self.load = Some(self.load.map_or(load, |previous| previous.max(load)));
        }
        self.cores = self.cores.or(reading.cores);
        self.worst = self.worst.max(reading.pressure);
        if let Some((swap, baseline)) = reading.swap_used_bytes.zip(self.baseline_swap) {
            self.swap_growth = self.swap_growth.max(Some(swap.saturating_sub(baseline)));
        }
    }

    fn record_elapsed(&mut self, now_ms: u64) {
        // Attribute each interval to its starting sample. A missed read leaves
        // the next interval unknown.
        let elapsed_ms = now_ms.saturating_sub(self.observed_at);
        self.observed_at = now_ms;
        match self.pressure {
            Some(Pressure::Warning) => self.warning_ms += elapsed_ms,
            Some(Pressure::Critical) => self.critical_ms += elapsed_ms,
            _ => {}
        }
    }

    pub(crate) fn finish(mut self, now_ms: u64) -> Option<String> {
        self.record_elapsed(now_ms);
        if self.load.is_none() && self.worst.is_none() && self.swap_growth.is_none() {
            return None;
        }
        let load = self
            .load
            .map_or("unavailable".into(), |load| format!("{load:.1}"));
        let cores = self
            .cores
            .map_or("unavailable".into(), |cores| cores.to_string());
        let pressure = self.worst.map_or("unavailable", Pressure::as_str);
        let swap = self.swap_growth.map_or("unavailable".into(), |swap| {
            format!("+{:.1} GiB", swap as f64 / GIB as f64)
        });
        Some(format!(
            "load {load} on {cores} cores, pressure {pressure} ({} s warning, {} s critical), swap {swap}",
            self.warning_ms / 1000,
            self.critical_ms / 1000
        ))
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Sample {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load_1m: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cores: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub free_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pressure: Option<Pressure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swap_used_bytes: Option<u64>,
    #[serde(skip)]
    load: Option<[f64; 3]>,
    #[serde(skip)]
    compressed: Option<u64>,
    #[serde(skip)]
    counters: Option<(u64, u64)>,
}

impl Sample {
    pub fn constrained(&self) -> bool {
        self.load_1m
            .zip(self.cores)
            .is_some_and(|(load, cores)| load >= cores as f64)
            || self.memory_constrained()
    }

    // Memory alone: load is recorded but never holds back a build.
    pub fn memory_constrained(&self) -> bool {
        matches!(self.pressure, Some(Pressure::Warning | Pressure::Critical))
            || self
                .available_bytes
                .is_some_and(|bytes| bytes < LANE_HEADROOM)
    }

    // Before a native build: explicit macOS kernel normal pressure waits only at 2 GiB or less known available.
    pub fn build_memory_constrained(&self, os: &str) -> bool {
        if os == "macos" && self.pressure == Some(Pressure::Normal) {
            return self.available_bytes.is_some_and(|bytes| bytes <= 2 * GIB);
        }
        self.memory_constrained()
    }

    pub fn memory_unread(&self) -> bool {
        self.pressure.is_none() && self.available_bytes.is_none()
    }

    pub fn summary(&self) -> String {
        let gib = |bytes: Option<u64>| {
            bytes.map_or("unavailable".into(), |b| {
                format!("{:.1} GiB", b as f64 / GIB as f64)
            })
        };
        if self.load_1m.is_none()
            && self.cores.is_none()
            && self.free_bytes.is_none()
            && self.available_bytes.is_none()
            && self.pressure.is_none()
            && self.swap_used_bytes.is_none()
        {
            return "unavailable".into();
        }
        let load = self
            .load_1m
            .map_or("unavailable".into(), |v| format!("{v:.1}"));
        let cores = self.cores.map_or("unavailable".into(), |v| v.to_string());
        let pressure = self.pressure.map_or("unavailable", Pressure::as_str);
        format!(
            "load {load} on {cores} cores, {} free, {} available, pressure {pressure}, swap {}",
            gib(self.free_bytes),
            gib(self.available_bytes),
            gib(self.swap_used_bytes)
        )
    }

    fn memory(&self) -> Option<Memory> {
        Some(Memory {
            free: self.free_bytes?,
            available: self.available_bytes?,
            compressed: self.compressed,
            pressure: self.pressure.map(|p| p != Pressure::Normal),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunSamples {
    pub start: Sample,
    pub end: Sample,
}

impl RunSamples {
    pub fn report_line(&self) -> String {
        format!(
            "Host at start: {}. At end: {}.",
            self.start.summary(),
            self.end.summary()
        )
    }
}

// A native build's worker cap: three quarters of the cores, and 2 GiB per worker beyond 8 GiB left to the rest of the machine.
pub fn build_jobs(cores: Option<usize>, total_bytes: Option<u64>) -> Option<std::num::NonZeroU32> {
    let by_cores = u64::try_from(cores?).ok()?.saturating_mul(3) / 4;
    let by_memory = (total_bytes? / GIB).saturating_sub(8) / 2;
    let jobs = by_cores.min(by_memory).max(2);
    std::num::NonZeroU32::new(u32::try_from(jobs).unwrap_or(u32::MAX))
}

// The machine's own answer, not the architecture this binary was built for: an x64 qaren can run on Apple silicon.
pub fn apple_silicon_answer(runner: &mut dyn Runner) -> Option<String> {
    let output = probe(runner, BUILD_PROBE, "sysctl", &["-n", "hw.optional.arm64"]);
    successful(&output).map(str::to_string)
}

// Build-time reads keep their own label: `host-sample` brackets the run only.
pub const BUILD_PROBE: &str = "build-host";

fn probe(runner: &mut dyn Runner, label: &str, program: &str, args: &[&str]) -> CmdOutput {
    runner.run(
        &CmdSpec::new(label, program, args, 3)
            .cwd(Path::new("/"))
            .env("LC_ALL", "C"),
    )
}

fn successful(output: &CmdOutput) -> Option<&str> {
    output.ok().then_some(output.stdout.as_str())
}

fn field(text: &str, key: &str) -> Option<u64> {
    text.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        (name == key)
            .then(|| {
                value
                    .split_whitespace()
                    .next()?
                    .trim_end_matches('.')
                    .parse()
                    .ok()
            })
            .flatten()
    })
}

fn loads(text: &str) -> Option<[f64; 3]> {
    let mut values = text.split_whitespace().filter(|s| *s != "{" && *s != "}");
    let mut load = [0.0; 3];
    for value in &mut load {
        *value = values
            .next()?
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0)?;
    }
    Some(load)
}

fn counters(text: &str) -> Option<(u64, u64)> {
    let values = text
        .lines()
        .find_map(|l| l.strip_prefix("cpu "))?
        .split_whitespace()
        .take(8)
        .map(str::parse::<u64>)
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    if values.len() < 4 {
        return None;
    }
    Some((
        values.iter().try_fold(0u64, |sum, v| sum.checked_add(*v))?,
        values[3],
    ))
}

fn cores(text: &str) -> Option<usize> {
    let count = text
        .lines()
        .filter(|l| {
            l.split_whitespace()
                .next()
                .and_then(|name| name.strip_prefix("cpu"))
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
        })
        .count();
    (count > 0).then_some(count)
}

fn swap_bytes(text: &str) -> Option<u64> {
    let value = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .windows(3)
        .find_map(|w| (w[0] == "used" && w[1] == "=").then_some(w[2]))?;
    let (number, factor) = [
        ("K", 1024.0),
        ("M", (1024 * 1024) as f64),
        ("G", GIB as f64),
        ("B", 1.0),
    ]
    .into_iter()
    .find_map(|(unit, factor)| value.strip_suffix(unit).map(|number| (number, factor)))?;
    let bytes = number.parse::<f64>().ok()? * factor;
    (bytes.is_finite() && bytes >= 0.0 && bytes < u64::MAX as f64).then_some(bytes as u64)
}

fn macos_pressure(level: u64) -> Option<Pressure> {
    match level {
        1 => Some(Pressure::Normal),
        2 => Some(Pressure::Warning),
        4 => Some(Pressure::Critical),
        _ => None,
    }
}

fn linux_mem_bytes(meminfo: &str, key: &str) -> Option<u64> {
    field(meminfo, key)?.checked_mul(1024)
}

fn linux_swap_used(meminfo: &str) -> Option<u64> {
    linux_mem_bytes(meminfo, "SwapTotal")?.checked_sub(linux_mem_bytes(meminfo, "SwapFree")?)
}

fn linux_pressure(available: Option<u64>, total: Option<u64>) -> Option<Pressure> {
    let (available, total) = available.zip(total)?;
    if total == 0 || available > total {
        return None;
    }
    Some(if available < total / 10 {
        Pressure::Warning
    } else {
        Pressure::Normal
    })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn online_cores() -> Option<usize> {
    // SAFETY: sysconf takes a selector and writes no caller memory.
    let count = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
    usize::try_from(count).ok().filter(|count| *count > 0)
}

/// Read host counters inside the build loop without spawning probe commands.
#[cfg(target_os = "macos")]
pub(crate) fn read_host() -> Option<HostReading> {
    use std::ffi::CStr;

    // SAFETY: callers supply the SDK type of the named sysctl, for which
    // kernel-written bytes are valid. The buffer is initialized for failure.
    unsafe fn read_sysctl<T>(name: &CStr, mut value: T) -> Option<T> {
        let mut size = std::mem::size_of::<T>();
        let result = unsafe {
            libc::sysctlbyname(
                name.as_ptr(),
                std::ptr::from_mut(&mut value).cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        (result == 0 && size == std::mem::size_of::<T>()).then_some(value)
    }

    let mut load = 0.0;
    // SAFETY: getloadavg writes at most one double into this buffer.
    let count = unsafe { libc::getloadavg(&mut load, 1) };
    // SAFETY: the named sysctls return an integer and the SDK swap-usage
    // structure respectively. The swap-usage fields are all integers.
    let (pressure, swap) = unsafe {
        (
            read_sysctl(c"kern.memorystatus_vm_pressure_level", 0 as libc::c_int),
            read_sysctl(c"vm.swapusage", std::mem::zeroed::<libc::xsw_usage>()),
        )
    };
    let reading = HostReading {
        load_1m: (count == 1 && load.is_finite() && load >= 0.0).then_some(load),
        cores: online_cores(),
        pressure: pressure
            .and_then(|level| u64::try_from(level).ok())
            .and_then(macos_pressure),
        swap_used_bytes: swap.map(|value| value.xsu_used),
    };
    reading.has_measurements().then_some(reading)
}

#[cfg(target_os = "linux")]
pub(crate) fn read_host() -> Option<HostReading> {
    let meminfo = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let reading = HostReading {
        load_1m: std::fs::read_to_string("/proc/loadavg")
            .ok()
            .and_then(|text| loads(&text))
            .map(|load| load[0]),
        cores: online_cores(),
        pressure: linux_pressure(
            linux_mem_bytes(&meminfo, "MemAvailable"),
            linux_mem_bytes(&meminfo, "MemTotal"),
        ),
        swap_used_bytes: linux_swap_used(&meminfo),
    };
    reading.has_measurements().then_some(reading)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn read_host() -> Option<HostReading> {
    None
}

pub fn sample(runner: &mut dyn Runner, os: &str) -> Sample {
    sample_as(runner, os, "host-sample")
}

// The machine's size read just before a build, for its worker cap.
pub fn build_sample(runner: &mut dyn Runner, os: &str) -> Sample {
    sample_as(runner, os, BUILD_PROBE)
}

fn sample_as(runner: &mut dyn Runner, os: &str, label: &str) -> Sample {
    let mut sample = Sample::default();
    match os {
        "macos" => {
            let vm = probe(runner, label, "vm_stat", &[]);
            let sys = probe(
                runner,
                label,
                "sysctl",
                &[
                    "hw.logicalcpu",
                    "vm.loadavg",
                    "kern.memorystatus_vm_pressure_level",
                    "hw.memsize",
                    "vm.swapusage",
                ],
            );
            if let Some(sys) = successful(&sys) {
                sample.load = sys
                    .lines()
                    .find_map(|l| l.strip_prefix("vm.loadavg:"))
                    .and_then(loads);
                sample.cores = field(sys, "hw.logicalcpu")
                    .and_then(|v| usize::try_from(v).ok())
                    .filter(|c| *c > 0);
                sample.total_bytes = field(sys, "hw.memsize").filter(|v| *v > 0);
                sample.pressure =
                    field(sys, "kern.memorystatus_vm_pressure_level").and_then(macos_pressure);
                sample.swap_used_bytes = sys
                    .lines()
                    .find_map(|l| l.strip_prefix("vm.swapusage:"))
                    .and_then(swap_bytes);
            }
            if let Some(vm) = successful(&vm) {
                let page = vm
                    .lines()
                    .next()
                    .and_then(|s| s.split("page size of ").nth(1))
                    .and_then(|s| s.split_whitespace().next())
                    .and_then(|s| s.parse::<u64>().ok())
                    .filter(|p| *p > 0);
                if let Some(page) = page {
                    sample.free_bytes = field(vm, "Pages free").and_then(|v| v.checked_mul(page));
                    sample.available_bytes = field(vm, "Pages speculative")
                        .zip(field(vm, "Pages inactive"))
                        .and_then(|(a, b)| a.checked_add(b))
                        .and_then(|v| v.checked_mul(page))
                        .zip(sample.free_bytes)
                        .and_then(|(a, b)| a.checked_add(b));
                    sample.compressed =
                        field(vm, "Pages occupied by compressor").and_then(|v| v.checked_mul(page));
                }
            }
        }
        "linux" => {
            let mem = probe(runner, label, "cat", &["/proc/meminfo"]);
            let cpu = probe(runner, label, "cat", &["/proc/loadavg", "/proc/stat"]);
            if let Some(mem) = successful(&mem) {
                sample.total_bytes = linux_mem_bytes(mem, "MemTotal").filter(|v| *v > 0);
                sample.free_bytes = linux_mem_bytes(mem, "MemFree")
                    .filter(|free| sample.total_bytes.is_none_or(|total| *free <= total));
                sample.available_bytes = linux_mem_bytes(mem, "MemAvailable")
                    .filter(|available| sample.total_bytes.is_none_or(|total| *available <= total));
                sample.pressure = linux_pressure(sample.available_bytes, sample.total_bytes);
                sample.swap_used_bytes = linux_swap_used(mem);
            }
            if let Some(cpu) = successful(&cpu) {
                sample.load = cpu.lines().next().and_then(loads);
                sample.cores = cores(cpu);
                sample.counters = counters(cpu);
            }
        }
        _ => {}
    }
    sample.load_1m = sample.load.map(|load| load[0]);
    sample
}

pub fn doctor_capacity(
    runner: &mut dyn Runner,
    os: &str,
    sample: &Sample,
) -> (Option<Memory>, Option<Cpu>) {
    let cpu = match os {
        "macos" => {
            let top = runner.run(
                &CmdSpec::new("doctor-host", "top", &["-l", "2", "-s", "1", "-n", "0"], 5)
                    .cwd(Path::new("/"))
                    .env("LC_ALL", "C"),
            );
            successful(&top).and_then(|top| {
                let line = top.lines().rfind(|l| l.starts_with("CPU usage:"))?;
                let idle = line
                    .split(',')
                    .find_map(|s| s.trim().strip_suffix("% idle"))?
                    .parse::<f64>()
                    .ok()
                    .filter(|i| i.is_finite() && (0.0..=100.0).contains(i))?;
                Some(Cpu {
                    load: sample.load?,
                    cores: sample.cores?,
                    idle,
                })
            })
        }
        "linux" => {
            runner.sleep(Duration::from_secs(1));
            let after = runner.run(
                &CmdSpec::new("doctor-host", "cat", &["/proc/stat"], 3)
                    .cwd(Path::new("/"))
                    .env("LC_ALL", "C"),
            );
            successful(&after).and_then(|after| {
                let (total1, idle1) = sample.counters?;
                let (total2, idle2) = counters(after)?;
                let total = total2.checked_sub(total1).filter(|t| *t > 0)?;
                let idle =
                    idle2.checked_sub(idle1).filter(|i| *i <= total)? as f64 * 100.0 / total as f64;
                Some(Cpu {
                    load: sample.load?,
                    cores: cores(after)?,
                    idle,
                })
            })
        }
        _ => None,
    };
    let memory = sample
        .memory()
        .filter(|_| os != "linux" || sample.total_bytes.is_some());
    (memory, cpu)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::MockRunner;

    const VM: &str = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 65536.\nPages speculative: 65536.\nPages inactive: 131072.\nPages occupied by compressor: 1.\n";
    const SYS: &str = "hw.logicalcpu: 8\nvm.loadavg: { 1.0 2.0 3.0 }\nhw.memsize: 25769803776\nkern.memorystatus_vm_pressure_level: 4\nvm.swapusage: total = 2048.00M used = 1024.00M free = 1024.00M (encrypted)\n";

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn finite_build_host_peak_uses_no_runner_commands() {
        let mut runner = crate::exec::RealRunner::new();
        let before = runner.commands_executed();
        let reading = runner.host_reading();
        assert_eq!(runner.commands_executed(), before);
        assert!(reading.and_then(|sample| sample.load_1m).is_some());
    }

    #[test]
    fn finite_build_closing_reading_adds_no_time_at_its_own_pressure() {
        let reading = |pressure| {
            Some(HostReading {
                load_1m: Some(1.0),
                cores: Some(8),
                pressure: Some(pressure),
                swap_used_bytes: Some(0),
            })
        };
        let mut peak = BuildHostPeak::start(0, reading(Pressure::Normal));
        peak.observe(4_000, reading(Pressure::Warning));
        assert_eq!(
            peak.finish(4_000).as_deref(),
            Some(
                "load 1.0 on 8 cores, pressure warning (0 s warning, 0 s critical), swap +0.0 GiB"
            )
        );
    }

    #[test]
    fn build_jobs_follow_cores_and_memory_and_never_drop_under_two() {
        // (cores, hw.memsize bytes) as macOS reports them.
        for (cores, bytes, jobs) in [
            (18, 25_769_803_776, 8),
            (10, 17_179_869_184, 4),
            (16, 68_719_476_736, 12),
            (8, 8_589_934_592, 2),
            (4, 4_294_967_296, 2),
        ] {
            assert_eq!(
                build_jobs(Some(cores), Some(bytes)),
                std::num::NonZeroU32::new(jobs),
                "{cores} cores, {bytes} bytes"
            );
        }
        assert_eq!(build_jobs(None, Some(25_769_803_776)), None);
        assert_eq!(build_jobs(Some(18), None), None);
    }

    #[test]
    fn mac_samples_preserve_pressure_levels_and_memory_size_without_idle_probe() {
        for (level, pressure) in [
            (1, Pressure::Normal),
            (2, Pressure::Warning),
            (4, Pressure::Critical),
        ] {
            let mut runner = MockRunner::new();
            runner.expect_run("vm_stat", CmdOutput::success(VM));
            runner.expect_run(
                "sysctl",
                CmdOutput::success(&SYS.replace("level: 4", &format!("level: {level}"))),
            );
            let before = runner.now_epoch_ms();
            let sample = sample(&mut runner, "macos");
            assert_eq!(sample.pressure, Some(pressure));
            assert_eq!(sample.free_bytes, Some(GIB));
            assert_eq!(sample.available_bytes, Some(4 * GIB));
            assert_eq!(sample.total_bytes, Some(24 * GIB));
            assert_eq!(sample.swap_used_bytes, Some(GIB));
            assert_eq!(sample.cores, Some(8));
            assert_eq!(sample.load_1m, Some(1.0));
            assert_eq!(sample.constrained(), pressure != Pressure::Normal);
            assert_eq!(runner.now_epoch_ms(), before);
            assert_eq!(runner.calls.len(), 2);
            assert!(runner.calls.iter().all(|c| c.timeout_seconds == 3
                && c.cwd.as_deref() == Some(Path::new("/"))
                && c.env == vec![("LC_ALL".into(), "C".into())]));
        }
    }

    #[test]
    fn linux_reads_swap_and_cpu_count_in_two_commands_without_sleep() {
        let mut runner = MockRunner::new();
        runner.expect_run("cat /proc/meminfo", CmdOutput::success("MemTotal: 8388608 kB\nMemFree: 1048576 kB\nMemAvailable: 4194304 kB\nSwapTotal: 2097152 kB\nSwapFree: 524288 kB\n"));
        runner.expect_run(
            "cat /proc/loadavg /proc/stat",
            CmdOutput::success("0.1 0.2 0.3 1/100 1\ncpu 100 0 0 100 0 0 0 0\ncpu0 1\ncpu1 1\n"),
        );
        let before = runner.now_epoch_ms();
        let sample = sample(&mut runner, "linux");
        assert_eq!(sample.swap_used_bytes, Some(GIB + GIB / 2));
        assert_eq!(sample.free_bytes, Some(GIB));
        assert_eq!(sample.available_bytes, Some(4 * GIB));
        assert_eq!(sample.total_bytes, Some(8 * GIB));
        assert_eq!(sample.cores, Some(2));
        assert_eq!(sample.pressure, Some(Pressure::Normal));
        assert_eq!(sample.load_1m, Some(0.1));
        assert_eq!(runner.calls.len(), 2);
        assert_eq!(runner.now_epoch_ms(), before);
    }

    #[test]
    fn one_failed_probe_does_not_erase_other_host_facts() {
        let mut runner = MockRunner::new();
        runner.expect_run("vm_stat", CmdOutput::failed(1, "private-path-canary"));
        runner.expect_run("sysctl", CmdOutput::success(SYS));
        let sample = sample(&mut runner, "macos");
        let json = serde_json::to_value(&sample).unwrap();
        assert!(json.get("free_bytes").is_none());
        assert!(json.get("available_bytes").is_none());
        assert_eq!(json["load_1m"], 1.0);
        assert_eq!(json["swap_used_bytes"], GIB);
        assert!(!json.to_string().contains("canary"));
        assert!(sample.summary().contains("unavailable free"));
    }

    #[test]
    fn malformed_fields_never_become_zero_and_valid_zero_swap_is_kept() {
        for text in [
            "used = -1M",
            "used = NaNM",
            "used = infM",
            "used = 1e99M",
            "used = 1X",
            "used = café",
        ] {
            assert_eq!(swap_bytes(text), None, "{text}");
        }
        assert_eq!(swap_bytes("used = 0.00M"), Some(0));
        assert_eq!(swap_bytes("used = 1.5G"), Some(GIB + GIB / 2));
        assert!(loads("NaN 0 0").is_none());
        assert!(loads("-1 0 0").is_none());
        let mut runner = MockRunner::new();
        runner.expect_run(
            "vm_stat",
            CmdOutput::success(&VM.replace("65536.", "18446744073709551615.")),
        );
        runner.expect_run(
            "sysctl",
            CmdOutput::success(
                &SYS.replace("hw.logicalcpu: 8", "hw.logicalcpu: 0")
                    .replace("level: 4", "level: 9")
                    .replace("used = 1024.00M", "used = NaNM"),
            ),
        );
        let json = serde_json::to_value(sample(&mut runner, "macos")).unwrap();
        for key in [
            "free_bytes",
            "available_bytes",
            "cores",
            "pressure",
            "swap_used_bytes",
        ] {
            assert!(json.get(key).is_none(), "{json}");
        }
    }

    #[test]
    fn linux_inconsistent_memory_and_swap_are_absent() {
        let mut runner = MockRunner::new();
        runner.expect_run("cat /proc/meminfo", CmdOutput::success("MemTotal: 1024 kB\nMemFree: 2048 kB\nMemAvailable: 2048 kB\nSwapTotal: 0 kB\nSwapFree: 1 kB\n"));
        runner.expect_run("cat /proc/loadavg", CmdOutput::failed(1, "unavailable"));
        let json = serde_json::to_value(sample(&mut runner, "linux")).unwrap();
        assert_eq!(json, serde_json::json!({ "total_bytes": 1024 * 1024 }));
    }

    #[test]
    fn sample_memory_and_load_thresholds_do_not_need_all_other_fields() {
        let mut sample = Sample::default();
        assert!(!sample.constrained());
        sample.available_bytes = Some(LANE_HEADROOM - 1);
        assert!(sample.constrained());
        sample.available_bytes = Some(LANE_HEADROOM);
        assert!(!sample.constrained());
        sample.load_1m = Some(8.0);
        assert!(!sample.constrained());
        sample.cores = Some(8);
        assert!(sample.constrained());
    }

    #[test]
    fn only_memory_decides_whether_a_build_waits() {
        let mut sample = Sample {
            load_1m: Some(54.0),
            cores: Some(18),
            ..Sample::default()
        };
        assert!(sample.constrained());
        assert!(!sample.memory_constrained());
        assert!(sample.memory_unread());
        sample.available_bytes = Some(LANE_HEADROOM);
        assert!(!sample.memory_constrained());
        assert!(!sample.memory_unread());
        sample.available_bytes = Some(LANE_HEADROOM - 1);
        assert!(sample.memory_constrained());
        sample.available_bytes = None;
        for (pressure, constrained) in [
            (Pressure::Normal, false),
            (Pressure::Warning, true),
            (Pressure::Critical, true),
        ] {
            sample.pressure = Some(pressure);
            assert_eq!(sample.memory_constrained(), constrained);
            assert!(!sample.memory_unread());
        }
    }

    #[test]
    fn a_build_waits_on_explicit_normal_macos_pressure_only_at_or_below_two_gib() {
        let (normal, warning, critical) = (
            Some(Pressure::Normal),
            Some(Pressure::Warning),
            Some(Pressure::Critical),
        );
        for (os, pressure, available, waits) in [
            ("macos", normal, Some(2 * GIB), true),
            ("macos", normal, Some(2 * GIB + 1), false),
            ("macos", normal, None, false),
            ("macos", warning, Some(8 * GIB), true),
            ("macos", critical, Some(8 * GIB), true),
            ("macos", None, Some(LANE_HEADROOM - 1), true),
            ("macos", None, Some(LANE_HEADROOM), false),
            ("macos", None, None, false),
            ("linux", normal, Some(3 * GIB), true),
            ("linux", normal, Some(LANE_HEADROOM), false),
            ("linux", warning, Some(8 * GIB), true),
        ] {
            let sample = Sample {
                pressure,
                available_bytes: available,
                ..Sample::default()
            };
            assert_eq!(
                sample.build_memory_constrained(os),
                waits,
                "{os} {pressure:?} {available:?}"
            );
        }
    }

    #[test]
    fn an_admitted_normal_macos_host_under_four_gib_still_reads_as_constrained() {
        let sample = Sample {
            load_1m: Some(1.0),
            cores: Some(8),
            pressure: Some(Pressure::Normal),
            available_bytes: Some(3 * GIB),
            ..Sample::default()
        };
        assert!(!sample.build_memory_constrained("macos"));
        assert!(sample.constrained());
    }

    #[test]
    fn unsupported_hosts_have_no_probes() {
        let mut runner = MockRunner::new();
        assert_eq!(
            serde_json::to_value(sample(&mut runner, "unsupported")).unwrap(),
            serde_json::json!({})
        );
        assert!(runner.calls.is_empty());
    }

    #[test]
    fn each_lane_needs_its_full_headroom() {
        let mut memory = Memory {
            free: 0,
            available: LANE_HEADROOM - 1,
            compressed: None,
            pressure: Some(false),
        };
        assert_eq!(memory.lanes(), 0);
        assert!(memory.constrained());
        memory.available = LANE_HEADROOM;
        assert_eq!(memory.lanes(), 1);
        assert!(!memory.constrained());
        memory.pressure = Some(true);
        assert!(memory.constrained());
    }

    #[test]
    fn load_or_low_idle_warns_at_the_documented_boundaries() {
        let mut cpu = Cpu {
            load: [7.99, 20.0, 20.0],
            cores: 8,
            idle: 10.0,
        };
        assert!(!cpu.constrained());
        cpu.load[0] = 8.0;
        assert!(cpu.constrained());
        cpu.load[0] = 0.0;
        cpu.idle = 9.99;
        assert!(cpu.constrained());
    }
}
