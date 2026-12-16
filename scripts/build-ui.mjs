import { copyFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const folder = new URL('../ui/vendor/', import.meta.url);
await mkdir(folder, { recursive: true });
const xterm = new URL('../node_modules/@xterm/xterm/', import.meta.url);
for (const [source, target] of [
  ['lib/xterm.js', 'xterm.js'],
  ['css/xterm.css', 'xterm.css'],
  ['LICENSE', 'xterm.LICENSE'],
]) {
  await copyFile(new URL(source, xterm), new URL(target, folder));
}

// dbx-plugin.toml 在所有平台都包含 browser-bin，只有 Windows x64 需要 WebView2 组件。
if (process.platform === 'win32' && process.arch === 'x64') {
  const script = fileURLToPath(new URL('./build-browser.ps1', import.meta.url));
  execFileSync('pwsh', ['-NoProfile', '-File', script], { stdio: 'inherit' });
} else {
  await mkdir(new URL('../browser-bin/', import.meta.url), { recursive: true });
}
