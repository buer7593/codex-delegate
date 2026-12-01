import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const uiDir = path.join(root, 'ui');

const built = await esbuild.build({
  entryPoints: [path.join(uiDir, 'main.js')],
  bundle: true,
  write: false,
  format: 'iife',
  target: ['es2022'],
  minify: true,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

const jsCode = built.outputFiles[0].text;
const cssCode = fs.readFileSync(path.join(uiDir, 'styles.css'), 'utf8');
const template = fs.readFileSync(path.join(uiDir, 'template.html'), 'utf8');
const defaultBanner = fs.readFileSync(path.join(root, 'assets', 'default-banner.svg'));
const defaultBannerDataUrl = `data:image/svg+xml;base64,${defaultBanner.toString('base64')}`;

const finalHtml = template
  .replace('__DEFAULT_BANNER_DATA_URL__', defaultBannerDataUrl)
  .replace('/* __INLINE_CSS__ */', () => cssCode)
  .replace('/* __INLINE_JS__ */', () => jsCode.replace(/<\/script>/gi, '<\\/script>'));

const outPath = path.join(uiDir, 'model-settings.html');
fs.writeFileSync(outPath, finalHtml, 'utf8');
const kb = (Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1);
console.log(`Built ${outPath} (${kb} KB)`);
