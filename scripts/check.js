'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const manifest = JSON.parse(read('package.json'));
const { contributes } = manifest;
const english = JSON.parse(read('package.nls.json'));
const keys = Object.keys(english).sort();
const placeholders = text => [...new Set(Array.from(text.matchAll(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g), match => match[1]))].sort();
for (const language of ['', '.zh-cn', '.zh-tw']) {
  const file = `package.nls${language}.json`;
  const catalog = JSON.parse(read(file));
  assert.deepEqual(Object.keys(catalog).sort(), keys, `${file} has different message keys`);
  for (const key of keys) {
    assert.ok(typeof catalog[key] === 'string' && catalog[key].trim(), `${file}: empty or invalid message ${key}`);
    assert.doesNotMatch(catalog[key], /\bGit Branch\b/, `${file}: old extension name in ${key}`);
    assert.deepEqual(placeholders(catalog[key]), placeholders(english[key]), `${file}: placeholder mismatch in ${key}`);
  }
  assert.equal(catalog['extension.name'], manifest.displayName);
}
const requiredMessages = [manifest.description, ...contributes.commands.flatMap(({ title, category }) => [title, category]),
  ...contributes.submenus.map(submenu => submenu.label),
  ...contributes.viewsContainers.panel.map(container => container.title),
  ...Object.values(contributes.views).flatMap(views => views.map(view => view.name))];
for (const message of requiredMessages) {
  const key = /^%([\w.]+)%$/.exec(message)?.[1];
  assert.ok(key && Object.hasOwn(english, key), `Manifest text must reference a message key: ${message}`);
  assert.deepEqual(placeholders(english[key]), [], `Manifest message cannot take arguments: ${key}`);
}
const contributedCommands = new Set(contributes.commands.map(item => item.command));
const contributedSubmenus = new Set(contributes.submenus.map(item => item.id));
const host = read('src/extension.js');
for (const menu of Object.values(contributes.menus)) {
  for (const item of menu) {
    if (item.submenu) assert.ok(contributedSubmenus.has(item.submenu) && contributes.menus[item.submenu]?.length, item.submenu);
    else assert.ok(contributedCommands.has(item.command), item.command);
  }
}
for (const command of contributedCommands) {
  const action = command.replace(/^git-branch\./, '');
  assert.ok(host.includes(`register('${action}',`), `No implementation for ${command}`);
}
assert.ok(fs.existsSync(path.join(root, manifest.main)));
const gitPanel = contributes.viewsContainers.panel.find(view => view.id === 'git-branch-history');
assert.equal(gitPanel?.title, '%view.gitPanel%');
assert.equal(english['view.gitPanel'], 'Git');
const gitViews = contributes.views[gitPanel.id];
assert.deepEqual(gitViews, [{ id: 'git-branch.log', name: '%view.gitPanel%', type: 'webview' }]);
assert.deepEqual(manifest.activationEvents, ['onView:git-branch.log']);
assert.deepEqual(contributes.keybindings, [
  { command: 'git-branch.editSource', key: 'f4',
    when: '(webview == git-branch.log || webviewId == git-branch.log) && gbArea == file && gbCanEditSource && isWorkspaceTrusted' },
  { command: 'git-branch.editDiffSource', key: 'f4',
    when: 'isInDiffEditor && editorTextFocus && resourceScheme == git-branch-history && isWorkspaceTrusted' }
]);
const { actions, favoriteActions } = require('../src/panel/branchView');
const branchScope = '(webview == git-branch.log || webviewId == git-branch.log) && gbArea == branch && gbBranchKind ';
const branchMenus = contributes.menus['webview/context'].filter(item => item.when.includes('gbArea == branch'));
assert.deepEqual(branchMenus.map(item => item.command), [...actions.keys()].map(action => `git-branch.${action}`));
for (const [index, [action, kinds]] of [...actions].entries()) {
  const condition = kinds.length === 1 ? `== ${kinds[0]}` : `=~ /^(${kinds.join('|')})$/`;
  const scope = favoriteActions.has(action) ? branchScope.replace('gbBranchKind', `gbBranchFavorite == ${!favoriteActions.get(action)} && gbBranchKind`) : branchScope;
  assert.equal(branchMenus[index].when, scope + condition);
}
for (const container of contributes.viewsContainers.panel) {
  assert.match(container.id, /^[0-9A-Za-z_-]+$/);
  assert.ok(/^\$\([a-z0-9-]+\)$/.test(container.icon) || fs.existsSync(path.join(root, container.icon)),
    `Invalid panel icon: ${container.icon}`);
}

const html = read('src/panel/graphController.js');
const graph = read('media/graph.js');
const toolbarIds = new Set(Array.from(html.matchAll(/\btoolbarButton\('([\w-]+)'/g), match => match[1]));
for (const [, id] of graph.matchAll(/\$\('([\w-]+)'\)/g)) {
  assert.ok(html.includes(`id="${id}"`) || toolbarIds.has(id), `Webview HTML is missing #${id}`);
}
for (const [, file] of html.matchAll(/\basset\('([^']+)'\)/g)) assert.ok(fs.existsSync(path.join(root, 'media', file)));
const css = read('media/graph.css');
assert.doesNotMatch(css, /\bGit Branch\b/, 'Old extension name in Webview CSS');
for (const [, file] of css.matchAll(/url\(['"]?([^'"\s)]+)['"]?\)/g)) {
  assert.ok(fs.existsSync(path.join(root, 'media', file)), `Missing Webview CSS asset: ${file}`);
}
const previewPath = 'docs/design/workbench-preview.png';
const markdownImages = name => Array.from(read(name).matchAll(/!\[[^\]]*\]\(([^)]+)\)/g), match => match[1]);
assert.deepEqual(markdownImages('README.md'), [], 'The Marketplace README must not contain images');
assert.deepEqual(markdownImages('docs/DESIGN.md'), [], 'The design document must not contain images');
assert.ok(!fs.existsSync(path.join(root, previewPath)), 'Remove the obsolete workbench preview image');

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const absolute = path.join(dir, entry.name);
    return entry.isDirectory() ? jsFiles(absolute) : entry.isFile() && entry.name.endsWith('.js') ? [absolute] : [];
  });
}
const runtimeModules = ['src', 'media'].flatMap(dir => jsFiles(path.join(root, dir)));
for (const file of runtimeModules) {
  const source = fs.readFileSync(file, 'utf8');
  const label = path.relative(root, file);
  assert.ok(!/\p{Script=Han}/u.test(source), `${label}: keep UI text in the message catalogs`);
  assert.doesNotMatch(source, /\bGit Branch\b/, `${label}: old extension name`);
  for (const [, helper, key] of source.matchAll(/(?:(\bcountText)\(\s*)?['"]((?:extension|view|command|repo|branch|action|git|history)\.[a-zA-Z][\w]*)['"]/g)) {
    for (const candidate of helper ? [`${key}One`, `${key}Other`] : [key]) {
      assert.ok(Object.hasOwn(english, candidate), `${label}: missing message ${candidate}`);
    }
  }
}
const modules = [path.join(root, 'package-vsix.js'), ...runtimeModules,
  ...['scripts', 'test', 'test-support'].flatMap(dir => jsFiles(path.join(root, dir)))];
for (const file of modules) execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
console.log(`Checked ${modules.length} JS files, ${keys.length} messages in three locales, VS Code commands/views, Webview resources, and no Markdown images.`);
