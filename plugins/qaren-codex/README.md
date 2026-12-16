# QaReN

Desktop-only skills for ChatGPT and Codex. The skills teach the agent to run the local `qaren` CLI on this computer: an iOS simulator on an Apple silicon Mac, a booted Android emulator, or one USB-connected Android phone.

Install the matching `qaren` release yourself before setup. This package is skills, a manifest, and an icon. It has no MCP server, no hooks, and no installer.

The CLI sends captured screen evidence and plan phrases to `https://api.typesafe.ai/v1/systemone` with your `TYPESAFE_API_KEY` when a plan uses phrase steps. When that key is set, step recovery may send screen evidence to the same endpoint even on a quoted, literal plan. Known test values are masked first; other on-screen text can still be included. Keep the key in your own shell. Do not paste it into chat, a plan, or this package.

Screenshots and the run log are stored on the machine.
