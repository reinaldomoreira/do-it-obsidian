# do-it for Obsidian

Two-way sync between your vault and your [do-it](https://github.com/reinaldomoreira/do-it-public) notes. A note written or edited in do-it shows up as a Markdown file in the vault, and a file written or edited in the vault shows up as a do-it note. Nothing syncs until you tick the notebooks and folders you want, and you see a preview before the first sync of a selection. Notes only: tasks are not synced.

Disjoint edits on both sides merge automatically (three-way merge); overlapping edits keep the remote text in the note and save your local version as a `⚠ <title>` conflict copy instead of adding conflict markers. Deletes are soft on both sides (moving notes to Trash).

## Requirements and privacy

- **A do-it account is required.** The plugin signs in to your account through do-it's own sign-in page (OAuth 2.1 with PKCE) and never sees your password. You can revoke the connection at any time under Connected apps in do-it.
- **Network use.** The plugin talks only to the do-it backend (a Supabase project: its sign-in service and its notes API), and only to sign in, refresh the session and sync the notebooks and notes you selected. It contacts no other server.
- **Vault access.** The plugin lists the vault's folders and Markdown file paths, to draw the folder picker and to find the files under the folders you ticked. Only notes under those folders are changed or sent to do-it. When a synced file goes missing, the plugin also reads the other notes on this device to look for its id, in case you moved it; nothing from them is sent or changed.
- **Sign-in token.** Stored in Obsidian's secret storage when your Obsidian version has it. Older versions keep it unencrypted in Obsidian's storage on that device, and the settings tab warns about it. The token never travels with the vault, so each device signs in once. Signing out revokes the token where the server supports it and deletes the stored copy.
- **One vault on several devices.** If the vault itself syncs between devices (Obsidian Sync, iCloud, Syncthing), the plugin can run on each. Every device keeps its own sync state, so sign in to the same do-it account on all of them.
  - A device signed in to another account does not sync until you start over with that account in its settings.
  - A new file synced to another device before do-it has stamped it can become two notes.
  - A vault sync that resolves a clash by keeping an older file can upload that text.
- **No telemetry, no ads, no payments.** The plugin collects and sends nothing beyond the sync described above.
- Works on Obsidian desktop and mobile, version 1.8.7 or later. The plugin's own text follows Obsidian's language (English or Brazilian Portuguese).

## Install

- **Community plugins:** Settings → Community plugins → Browse → search for "do-it", or open [its directory page](https://community.obsidian.md/plugins/do-it-sync).
- **By hand:** download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/reinaldomoreira/do-it-obsidian/releases/latest), copy them into `<vault>/.obsidian/plugins/do-it-sync/`, then enable **do-it** under Settings → Community plugins.

## Build from source

```bash
npm ci
npm run typecheck
npm run build
```

The build writes `main.js` next to `manifest.json`. It bakes in the do-it backend address and its public client key: from `build-config.json` when that file sits next to `esbuild.config.mjs` (the public repository ships one), otherwise from the private monorepo's environment descriptor and the `SUPABASE_ANON_KEY` variable. Without both, the build fails rather than produce a plugin that cannot sign in.

## Development (private monorepo)

The repository is mirrored from the do-it monorepo on every release. Behavior, limits and decisions are specified there, and the unit tests (which read shared fixtures from the monorepo) are not part of this mirror. Use `npm test` and `npm run lint` in the monorepo's `integrations/obsidian-plugin`.
