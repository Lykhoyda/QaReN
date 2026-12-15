// Issue 1484: the listen pin binds the Metro port on a real Node and leaves other listeners alone.
mod common;

use qaren::adapters::metro;
use qaren::metro_listen_pin::{self, APPLIED_MARKER};
use std::io::Read;
use std::net::TcpListener;
use std::path::Path;
use std::process::Command;

fn node() -> bool {
    Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
}

fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

fn run_node(script: &str, pin: &Path, args: &[&str], dir: &Path) -> serde_json::Value {
    let options = metro::node_options(None, &[pin]);
    let output = Command::new("node")
        .arg("-e")
        .arg(script)
        .args(args)
        .env("NODE_OPTIONS", &options)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|error| panic!("{error}: {}", String::from_utf8_lossy(&output.stdout)))
}

const FORMS: &str = r#"
'use strict';
const net = require('net');
const fs = require('fs');
const port = Number(process.argv[1]);
const other = Number(process.argv[2]);
const markerPath = process.argv[3];
function once(setup) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      server.close((error) => (error ? reject(error) : resolve(address)));
    });
    setup(server);
  });
}
function hostOf(address) {
  return address && typeof address === 'object' ? address.address : address;
}
(async () => {
  const forms = [];
  forms.push(hostOf(await once((server) => server.listen(port, 'localhost'))));
  forms.push(hostOf(await once((server) => server.listen(port))));
  forms.push(hostOf(await once((server) => server.listen(port, '::'))));
  forms.push(hostOf(await once((server) => server.listen(String(port)))));
  forms.push(hostOf(await once((server) => server.listen({ port, host: 'localhost' }))));
  forms.push(hostOf(await once((server) => server.listen({ port: String(port) }))));
  const zero = hostOf(await once((server) => server.listen(0)));
  const spared = hostOf(await once((server) => server.listen(other)));
  const pipe = await once((server) => server.listen('p.sock'));
  console.log(JSON.stringify({
    pid: process.pid,
    forms,
    zero,
    spared,
    pipe,
    marker: fs.readFileSync(markerPath, 'utf8'),
  }));
})().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
"#;

const ONE_LISTEN: &str = r#"
'use strict';
const net = require('net');
const port = Number(process.argv[1]);
const server = net.createServer();
server.once('error', (error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
server.listen(port, () => {
  console.log(JSON.stringify({ address: server.address().address }));
  server.close();
});
"#;

#[test]
fn the_listen_pin_binds_the_metro_port_and_spares_other_listeners() {
    if !node() {
        return;
    }
    let root = common::temp_dir("qaren-listen-pin");
    let port = free_port();
    let other = free_port();
    let pin = metro_listen_pin::write(&root, port).expect("pin written");
    let marker = root.join(APPLIED_MARKER);
    let seen = run_node(
        FORMS,
        &pin,
        &[
            &port.to_string(),
            &other.to_string(),
            marker.to_str().unwrap(),
        ],
        &root,
    );
    for address in seen["forms"].as_array().unwrap() {
        assert_eq!(address, "127.0.0.1");
    }
    for key in ["zero", "spared"] {
        let address = seen[key].as_str().unwrap();
        assert!(
            address == "::" || address == "0.0.0.0",
            "{key} bound {address}"
        );
        assert_ne!(address, "127.0.0.1");
    }
    let pipe = seen["pipe"].as_str().unwrap();
    assert!(pipe.contains("p.sock"), "{pipe}");
    let pid = seen["pid"].as_u64().unwrap();
    assert_eq!(seen["marker"], format!("{pid} localhost\n"));

    let planted = b"already-there\n";
    std::fs::write(&marker, planted).unwrap();
    let held = run_node(ONE_LISTEN, &pin, &[&port.to_string()], &root);
    assert_eq!(held["address"], "127.0.0.1");
    let mut kept = Vec::new();
    std::fs::File::open(&marker)
        .unwrap()
        .read_to_end(&mut kept)
        .unwrap();
    assert_eq!(kept, planted);
    let _ = std::fs::remove_file(root.join("p.sock"));
}

const OPTION_FORMS: &str = r#"
'use strict';
const net = require('net');
const port = Number(process.argv[1]);
function once(options) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const { address } = server.address();
      server.close((error) => (error ? reject(error) : resolve(address)));
    });
    server.listen(options);
  });
}
(async () => {
  const inherited = await once(Object.create({ port, host: 'localhost' }));
  const hidden = {};
  Object.defineProperty(hidden, 'port', { value: port, enumerable: false });
  const nonEnumerable = await once(hidden);
  const own = {
    get port() {
      if (this !== own) throw new Error('the port getter was read with another receiver');
      return port;
    },
  };
  const getter = await once(own);
  const frozen = await once(Object.freeze({ port, host: 'localhost' }));
  console.log(JSON.stringify({ inherited, nonEnumerable, getter, frozen }));
})().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
"#;

// Review of issue 1484: Node reads listen options by property lookup, so a port that is inherited, not
// enumerable or read through a getter on the caller's object is still the Metro port, and the
// rewritten call must keep it with the getter's own receiver; a frozen options object still gets
// 127.0.0.1 as its host.
#[test]
fn the_listen_pin_keeps_inherited_non_enumerable_getter_and_frozen_listen_options() {
    if !node() {
        return;
    }
    let root = common::temp_dir("qaren-listen-pin-options");
    let port = free_port();
    let pin = metro_listen_pin::write(&root, port).expect("pin written");
    let seen = run_node(OPTION_FORMS, &pin, &[&port.to_string()], &root);
    assert_eq!(seen["inherited"], "127.0.0.1");
    assert_eq!(seen["nonEnumerable"], "127.0.0.1");
    assert_eq!(seen["getter"], "127.0.0.1");
    assert_eq!(seen["frozen"], "127.0.0.1");
}
