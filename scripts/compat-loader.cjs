// Generate the original example identity from the primary release. Both
// installations need their own stable name, namespace and update URL.
const fs = require('node:fs');
const path = require('node:path');
const primary = 'real-debrid-jdownloader-loader.user.js';
const compat = 'real-debrid-jdownloader-loader.example.user.js';
const render = source => source
  .replace('// @name         Real-Debrid OAuth + JDownloader\n', '// @name         Real-Debrid OAuth + JDownloader Loader\n')
  .replace('// @namespace    https://tampermonkey.net/', '// @namespace    local.real-debrid.jdownloader.loader')
  .replaceAll('/main/' + primary, '/main/' + compat);

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const source = fs.readFileSync(path.join(root, primary), 'utf8');
  const version = source.match(/^\/\/ @version\s+(\d+\.\d+\.\d+)$/m)?.[1];
  if (!version) throw new Error('Expected a stable loader version');
  fs.writeFileSync(path.join(root, compat), render(source));
  fs.writeFileSync(path.join(root, 'loader-version.txt'), version + '\n');
}
module.exports = render;
