'use strict';

const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, dirname } = require('node:path');
const { pathToFileURL } = require('node:url');

const script = join(__dirname, 'check-shared-core-version.cjs');
const core = (version, body = '', runtime = version) =>
    `// ==UserScript==\n// @version ${version}\n// ==/UserScript==\nconst CORE_VERSION = '${runtime}';\n${body}\n`;

const gitAt = (cwd, ...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
}).trim();

function repository(t) {
    const root = mkdtempSync(join(tmpdir(), 'core-guard-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const git = (...args) => gitAt(repo, '-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.invalid', ...args);
    git('init', '-q', '--initial-branch=main');
    const commit = files => {
        for (const [file, content] of Object.entries(files)) {
            const path = join(repo, file);
            mkdirSync(dirname(path), { recursive: true });
            if (content === null) rmSync(path);
            else writeFileSync(path, content);
        }
        git('add', '.');
        git('commit', '--no-gpg-sign', '-qm', 'fixture');
        return git('rev-parse', 'HEAD');
    };
    const merge = branch => {
        git('merge', '--no-ff', '--no-gpg-sign', '-qm', 'merge fixture', branch);
        return git('rev-parse', 'HEAD');
    };
    const shallowClone = () => {
        const checkout = join(root, 'checkout');
        git('clone', '-q', '--depth=1', pathToFileURL(repo).href, checkout);
        return { checkout, runGit: (...args) => gitAt(checkout, ...args) };
    };
    return { repo, git, commit, merge, shallowClone };
}

module.exports = { script, core, repository };
