import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const root = new URL('./', import.meta.url);
const read = async name => (await readFile(new URL(name, root), 'utf8')).replaceAll('\r\n', '\n');
const imports = /(['"])(\.\/[\w-]+\.mjs)\1/g;
const modules = new Map();

async function bundle(name, chain = []) {
  if (chain.includes(name)) throw new Error(`循环模块引用 ${[...chain, name].join(' → ')}`);
  if (modules.has(name)) return modules.get(name);
  const source = await read(name);
  const dependencies = new Map();
  for (const [, , path] of source.matchAll(imports)) {
    if (!dependencies.has(path)) dependencies.set(path, await bundle(path, [...chain, name]));
  }
  const body = source.replace(imports, (_, quote, path) => `${quote}${dependencies.get(path)}${quote}`);
  const url = `data:text/javascript;base64,${Buffer.from(body).toString('base64')}`;
  modules.set(name, url);
  return url;
}

const [html, css, entry, directory] = await Promise.all([
  read('index.html'), read('styles.css'), bundle('./app.mjs'), readdir(root, { withFileTypes: true }),
]);
const stylesheet = /<link\b(?=[^>]*\brel=["']stylesheet["'])(?=[^>]*\bhref=["'](?:\.\/)?styles\.css["'])[^>]*>/u;
const application = /<script\b(?=[^>]*\btype=["']module["'])(?=[^>]*\bsrc=["'](?:\.\/)?app\.mjs["'])[^>]*>\s*<\/script>/u;
if (!stylesheet.test(html) || !application.test(html)) throw new Error('找不到游戏样式或脚本入口。');
const policy = "default-src 'none'; style-src 'unsafe-inline'; script-src data:; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
const page = html.replace('<head>', `<head>\n  <meta http-equiv="Content-Security-Policy" content="${policy}">`)
  .replace(stylesheet, () => `<style>\n${css}\n</style>`)
  .replace(application, () => `<script type="module" src="${entry}"></script>`);
const destination = resolve(process.argv[2] ?? 'dist/index.html');
await mkdir(dirname(destination), { recursive: true });
if (directory.some(item => item.name === 'media' && item.isDirectory())) {
  await cp(new URL('media/', root), resolve(dirname(destination), 'media'), { recursive: true });
}
await writeFile(destination, page, 'utf8');
console.log(`已生成 ${destination}`);
