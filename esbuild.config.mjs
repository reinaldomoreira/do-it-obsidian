// Bundles src/main.ts -> main.js for Obsidian.
//
//   doppler run -- npm run build -- --env prd
//
// `--env <name>` (default prd) reads SUPABASE_URL from ../../infra/environments/<name>.env. The publishable
// key comes from the SUPABASE_ANON_KEY variable that Doppler injects for the app (tooling/SECRETS.md,
// tooling/flutter.sh); the config must belong to the same environment as --env. It is baked into main.js
// (it is a public client key) and never printed.
//
// A `build-config.json` next to this file ({"supabaseUrl": "...", "publishableKey": "..."}) replaces both
// sources: the public mirror has no infra/ folder, and tooling/build_obsidian_public.mjs writes it there.
import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';

const configFile = new URL('./build-config.json', import.meta.url);
let supabaseUrl;
let key;
let source;
if (existsSync(configFile)) {
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  supabaseUrl = config.supabaseUrl?.trim();
  key = config.publishableKey?.trim();
  source = 'build-config.json';
} else {
  const args = process.argv.slice(2);
  const at = args.indexOf('--env');
  const envName = at >= 0 ? args[at + 1] : 'prd';
  if (!envName || !/^[a-z0-9_-]+$/i.test(envName)) fail('--env needs an environment name such as prd.');

  const descriptor = new URL(`../../infra/environments/${envName}.env`, import.meta.url);
  let text;
  try {
    text = readFileSync(descriptor, 'utf8');
  } catch {
    fail(`Unknown environment "${envName}": infra/environments/${envName}.env not found.`);
  }
  supabaseUrl = /^SUPABASE_URL=(.*)$/m.exec(text)?.[1]?.trim();
  key = process.env.SUPABASE_ANON_KEY?.trim();
  source = `infra/environments/${envName}.env`;
  if (!key || key.includes('stub')) {
    fail('SUPABASE_ANON_KEY is missing or a stub. Run the build through Doppler: doppler run -- npm run build -- --env ' + envName);
  }
}

if (!supabaseUrl || supabaseUrl.includes('stub')) fail(`supabaseUrl is missing or a stub in ${source}.`);
if (!key || key.includes('stub')) fail(`publishableKey is missing or a stub in ${source}.`);

await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  outfile: 'main.js',
  format: 'cjs',
  target: 'es2018',
  platform: 'browser',
  external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*'],
  logLevel: 'info',
  define: {
    __SUPABASE_URL__: JSON.stringify(supabaseUrl),
    __SUPABASE_PUBLISHABLE_KEY__: JSON.stringify(key),
  },
});

function fail(message) {
  console.error(message);
  process.exit(1);
}
