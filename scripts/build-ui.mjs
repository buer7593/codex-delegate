import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const uiDir = path.join(root, 'ui');
const pluginVersion = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version;

const cssCode = fs.readFileSync(path.join(uiDir, 'styles.css'), 'utf8');
const monitorPanel = fs.readFileSync(path.join(uiDir, 'run-monitor-panel.html'), 'utf8').trimEnd();
const defaultBanner = fs.readFileSync(path.join(root, 'assets', 'default-banner.svg'));
const defaultBannerDataUrl = 'data:image/svg+xml;base64,' + defaultBanner.toString('base64');

for (const [entry, template, output] of [
  ['main.js', 'template.html', 'model-settings.html'],
  ['run-monitor-entry.js', 'run-monitor-template.html', 'run-monitor.html'],
]) {
  const built = await esbuild.build({
    entryPoints: [path.join(uiDir, entry)],
    bundle: true,
    write: false,
    format: 'iife',
    target: ['es2022'],
    minify: true,
    define: {
      'process.env.NODE_ENV': '"production"',
      __PLUGIN_VERSION__: JSON.stringify(pluginVersion),
    },
  });
  const jsCode = built.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  const html = fs.readFileSync(path.join(uiDir, template), 'utf8')
    .replace('__DEFAULT_BANNER_DATA_URL__', defaultBannerDataUrl)
    .replace('<!-- __RUN_MONITOR_PANEL__ -->', () => monitorPanel)
    .replace('/* __INLINE_CSS__ */', () => cssCode)
    .replace('/* __INLINE_JS__ */', () => jsCode);
  const outPath = path.join(uiDir, output);
  fs.writeFileSync(outPath, html, 'utf8');
  console.log('Built ' + outPath + ' (' + (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1) + ' KB)');
}
