# metro-smoke-app for npm

The same Expo app as `../metro-smoke-app` (Expo 56.0.22, React 19.2.3, React Native 0.85.3), with the
package.json and lockfile npm writes for it. They live beside the app, not in it, so the pnpm app keeps
exactly one lockfile. The `metro-bind-npm` job in `.github/workflows/ci.yml` copies
`../metro-smoke-app/app.json` and the `npm` folder here into an empty directory.

| Folder | Package manager | Lockfile            | SHA-256 of the lockfile                                            |
| ------ | --------------- | ------------------- | ------------------------------------------------------------------ |
| `npm`  | npm 11.21.3     | `package-lock.json` | `9c79054f71009e5b7207e65fee1fe37c253e57d3c6de2bd1c99e2d6d5d6ecbe4` |

Every package resolves from the public npm registry (`registry.npmjs.org`).

## Regenerate

Run this from a copy of the folder with `../metro-smoke-app/app.json` beside it, on Node 24, then copy
back only the package.json and the lockfile:

```sh
npm install --package-lock-only --ignore-scripts --no-audit --no-fund
```

Update the digest above in the same change.
