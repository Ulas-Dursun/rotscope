import fs from 'node:fs';

const check = process.argv.includes('--check');
const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw new Error('Invalid package version');

function update(file, transform) {
  const source = fs.readFileSync(file, 'utf8');
  const next = transform(source);
  if (source === next) return;
  if (check) {
    console.error(`Version mismatch in ${file}. Run npm run sync-version.`);
    process.exitCode = 1;
  } else {
    fs.writeFileSync(file, next);
  }
}

for (const file of ['.mcp.json', 'mcp_config.json', 'README.md', 'README.tr.md',
  'skills/rotscope/SKILL.md', '.github/ISSUE_TEMPLATE/bug_report.md']) {
  update(file, text => {
    const next = text
      .replace(/(\bnpx\s+(?:-y\s+)?rotscope|["']rotscope(?=@))(?:@[^\s"'`]+)?(?=[\s"'`]|$)/g, `$1@${version}`)
      .replace(/rotscope v\d+\.\d+\.\d+(?:-[\w.-]+)?/g, `rotscope v${version}`);
    if (!next.includes(`rotscope@${version}`)) throw new Error(`Missing pin in ${file}`);
    return next;
  });
}
for (const file of ['plugin.json', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json']) {
  update(file, text => text.replace(/("version"\s*:\s*")[^"]+"/g, `$1${version}"`));
}
update('src/core/model.mjs', text => text.replace(/export const VERSION = '[^']+'/, `export const VERSION = '${version}'`));
update('src/mcp/ui/dashboard.html', text => text
  .replace(/(id="brandVersion">v)[^<]+/, `$1${version}`)
  .replace(/(name: 'rotscope', version: ')[^']+/, `$1${version}`));
