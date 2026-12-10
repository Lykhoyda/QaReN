use std::path::{Path, PathBuf};

pub const PIN_FILE: &str = "metro-listen-pin.cjs";
pub const APPLIED_MARKER: &str = "metro-listen-pin.applied";

// None when the marker path is not UTF-8 or the pin cannot be written.
pub fn write(run_dir: &Path, port: u16) -> Option<PathBuf> {
    let marker = run_dir.join(APPLIED_MARKER).to_str()?.to_string();
    let source = SCRIPT
        .replace("__QAREN_METRO_PORT__", &port.to_string())
        .replace(
            "__QAREN_MARKER__",
            &serde_json::Value::from(marker).to_string(),
        );
    let path = run_dir.join(PIN_FILE);
    std::fs::write(&path, source).ok()?;
    Some(path)
}

pub fn applied(run_dir: &Path) -> bool {
    run_dir.join(APPLIED_MARKER).is_file()
}

const SCRIPT: &str = r#"'use strict';
// Written by QaReN for one run; binds the dev server's listener on this run's Metro port to 127.0.0.1.
(() => {
  const port = __QAREN_METRO_PORT__;
  const marker = __QAREN_MARKER__;
  let net;
  try { net = require('net'); } catch { return; }
  const original = net.Server.prototype.listen;
  if (typeof original !== 'function') return;
  const form = (host) => (host === undefined || host === null ? 'none' : host === '127.0.0.1' || host === 'localhost' ? host : 'other');
  const isPort = (value) => (typeof value === 'number' || typeof value === 'string') && Number(value) === port;
  let noted = false;
  const note = (asked) => {
    if (noted) return;
    noted = true;
    try { require('fs').writeFileSync(marker, process.pid + ' ' + form(asked) + '\n', { flag: 'wx' }); } catch {}
  };
  net.Server.prototype.listen = function (...args) {
    try {
      const first = args[0];
      if (first !== null && typeof first === 'object') {
        if (!(typeof first.fd === 'number' && first.fd >= 0) && isPort(first.port)) {
          note(first.host);
          // A copy drops inherited and non-enumerable options, and a derived object hands option
          // getters the wrong receiver; Node reads listen options by property lookup, so a proxy
          // answers host and reads every other option from the caller's own object. Its target is
          // a fresh object: a proxy may not report a value for a frozen host of its own target.
          args[0] = new Proxy({}, {
            get: (_, key) => (key === 'host' ? '127.0.0.1' : Reflect.get(first, key, first)),
            has: (_, key) => key === 'host' || Reflect.has(first, key),
          });
        }
      } else if (isPort(first)) {
        if (typeof args[1] === 'string') { note(args[1]); args[1] = '127.0.0.1'; }
        else { note(undefined); args.splice(1, 0, '127.0.0.1'); }
      }
    } catch {}
    return original.apply(this, args);
  };
})();
"#;
