# Host API

The Pi release an extension runs against is not the one this repo is tested against. `package-lock.json` pins the peer floor (`@earendil-works/pi-coding-agent` 1.5.0), so a local `npm run typecheck` or `npm test` checks the oldest supported Pi while users install newer releases. CI installs each version in the matrix, plus the floating `latest` tag, and runs both there (`.github/workflows/ci.yml`); `scripts/check-loaded-extensions.mjs` gates the loaded version and accepts `latest`.

## Read the host source of a release

Installed releases live at `~/.pi/agent/install/releases/<version>/node_modules/@earendil-works/pi-coding-agent/dist`:

- Declarations: `dist/index.d.ts` and `dist/**/*.d.ts`
- Implementation: `dist/**/*.js`

List matching files before reading them: `grep -rl <pattern> <dist>`. A `grep -rn <pattern> <dist> | head` returns whole bundle lines, because `dist/bundle/chunks/*.js` hold hundreds of kilobytes on one line. Add `--exclude-dir=bundle --exclude-dir=bun` when you need the matching lines.

## Run the suite against another release

`node scripts/with-pi.mjs <version> -- <command>` installs that version of `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` without touching the lockfile, runs the command, then restores the locked install with `npm ci`. Use it for any change that touches a host API which may differ between releases, so the mismatch surfaces before CI.
