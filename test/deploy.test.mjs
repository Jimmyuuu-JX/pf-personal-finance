import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const deploy = resolve('ops/deploy-from-github.sh');
const volume = 'pf-personal-finance_ledger-data';
const oldImage = 'sha256:' + '1'.repeat(64);
const newImage = 'sha256:' + '2'.repeat(64);
const brokenImage = 'sha256:' + '3'.repeat(64);

function hostCommand() {
  const assert = require('node:assert/strict');
  const { readFileSync, existsSync, statSync, writeFileSync } = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const { basename, join } = require('node:path');
  const [binary, ...args] = process.argv.slice(1);
  const command = basename(binary);
  const config = JSON.parse(readFileSync(process.env.PF_TEST_CONFIG));
  const state = JSON.parse(readFileSync(config.state));

  if (command === 'git') {
    const forwarded = args.map(value => value === 'https://github.com/Jimmyuuu-JX/pf-personal-finance.git'
      ? config.remote : value);
    const result = spawnSync(config.git, forwarded, { stdio: 'inherit' });
    process.exit(result.status ?? 1);
  }
  if (command === 'sleep' || command === 'flock') return;
  if (command === 'curl') {
    assert(args.includes('finance.test:443:127.0.0.1'));
    const dashboard = args.at(-1).endsWith('/api/dashboard');
    process.stdout.write(dashboard ? '401' : '200');
    if (dashboard && state.image === state.timedOutImage) process.exitCode = 28;
    return;
  }
  assert.equal(command, 'docker');
  const [operation, detail, format] = args;
  if (operation === 'ps') {
    assert(args.includes('label=com.docker.compose.project=pf-personal-finance'));
    assert(args.includes('label=com.docker.compose.service=ledger'));
    console.log('a'.repeat(12));
  } else if (operation === 'inspect') {
    assert.equal(detail, '--format');
    if (format.includes('.Mounts')) console.log(state.volume);
    else if (format === '{{.Image}}') console.log(state.image);
    else if (format.includes('project.working_dir')) console.log(state.dir);
    else assert.fail('Unexpected Docker inspection');
  } else if (operation === 'tag') {
    assert.equal(detail, state.image);
    assert.equal(format, 'pf-personal-finance:rollback');
    state.previousImage = detail;
  } else if (operation === 'exec') {
    assert.deepEqual(args.slice(2), ['node', '/app/backup.mjs', '--stdout']);
    state.backups += 1;
    process.stdout.write('synthetic backup');
  } else if (operation === 'image') {
    assert.deepEqual(args.slice(1), ['inspect', '--format', '{{.Id}}', 'pf-personal-finance:production']);
    console.log(state.candidateImage);
  } else if (operation === 'compose') {
    const source = args[args.indexOf('--project-directory') + 1];
    const secrets = args[args.indexOf('--env-file') + 1];
    assert.equal(secrets, join(config.site, '.env'));
    assert.equal(args[args.indexOf('--project-name') + 1], 'pf-personal-finance');
    const override = args[args.lastIndexOf('-f') + 1];
    assert.match(readFileSync(override, 'utf8'), /external: true/);
    assert.equal(process.env.PF_LEDGER_VOLUME, config.volume);
    if (args.includes('build')) {
      assert(existsSync(join(source, 'compose.yaml')));
      assert(!existsSync(join(source, '.env')));
      assert.equal(statSync(source).mode & 0o077, 0);
      assert(statSync(join(source, 'server.mjs')).mode & 0o004, '容器用户需要读到服务端源码');
      assert(statSync(join(source, 'public', 'index.html')).mode & 0o004, '容器用户需要读到页面');
      assert.equal(readFileSync(join(source, 'release.txt'), 'utf8'), state.expectedContent);
      state.builds += 1;
    }
    if (args.includes('up')) {
      assert(args.includes('--no-build'));
      state.image = process.env.PF_RELEASE_IMAGE.endsWith(':rollback') ? state.previousImage : state.candidateImage;
      state.dir = source;
      state.switches += 1;
    }
  } else assert.fail('Unexpected Docker command: ' + operation);
  writeFileSync(config.state, JSON.stringify(state));
}

function git(dir, ...args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('发布校验 GitHub 版本，沿用原数据卷，失败回到上一版', { timeout: 30000 }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'ledger-deploy-test-'));
  const root = await realpath(temporary);
  const site = join(root, 'site');
  const upstream = join(root, 'upstream');
  const bin = join(root, 'bin');
  try {
    await Promise.all([site, upstream, bin].map(dir => mkdir(dir)));
    const compose = await readFile('compose.yaml');
    await writeFile(join(site, 'compose.yaml'), compose);
    await writeFile(join(site, '.env'), 'LEDGER_PUBLIC_URL=https://finance.test\n');
    await writeFile(join(upstream, 'compose.yaml'), compose);
    await writeFile(join(upstream, 'server.mjs'), 'export {};\n');
    await mkdir(join(upstream, 'public'));
    await writeFile(join(upstream, 'public', 'index.html'), '<title>发布验证</title>\n');
    git(upstream, 'init', '--quiet', '-b', 'main');
    const commit = async content => {
      await writeFile(join(upstream, 'release.txt'), content);
      git(upstream, 'add', '--', 'compose.yaml', 'release.txt', 'server.mjs', 'public/index.html');
      git(upstream, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
        '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', content);
      return git(upstream, 'rev-parse', 'HEAD');
    };

    const configFile = join(root, 'config.json');
    const stateFile = join(root, 'state.json');
    const gitPath = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    await writeFile(configFile, JSON.stringify({
      remote: pathToFileURL(upstream).href, git: gitPath, state: stateFile, site, volume,
    }));
    for (const cmd of ['git', 'docker', 'curl', 'sleep', 'flock']) {
      const source = '#!/usr/bin/env node\n(' + hostCommand.toString() + ')()\n';
      await writeFile(join(bin, cmd), source, { mode: 0o700 });
    }

    let state = {
      volume, image: oldImage, candidateImage: newImage, dir: site, expectedContent: 'release-one',
      switches: 0, backups: 0, builds: 0,
    };
    const save = () => writeFile(stateFile, JSON.stringify(state));
    const load = async () => { state = JSON.parse(await readFile(stateFile, 'utf8')); };
    const run = command => spawnSync('bash', [deploy, site, 'finance.test'], {
      encoding: 'utf8', env: {
        ...process.env,
        PATH: bin + delimiter + process.env.PATH,
        PF_TEST_CONFIG: configFile, SSH_ORIGINAL_COMMAND: command,
      },
    });

    const first = await commit('release-one');
    await save();
    assert.notEqual(run('backup ' + first).status, 0);
    assert.notEqual(run('deploy ' + 'f'.repeat(40)).status, 0);
    await load();
    assert.equal(state.switches, 0);
    assert.equal(state.builds, 0);

    state.volume = 'some-other-project_volume';
    await save();
    assert.match(run('deploy ' + first).stderr, /数据卷与预期不符/);
    await load();
    assert.equal(state.switches, 0);
    state.volume = volume;
    await save();

    const deployed = run('deploy ' + first);
    assert.equal(deployed.status, 0, deployed.stderr);
    assert.match(deployed.stdout, new RegExp(first));
    await load();
    assert.equal(state.switches, 1);
    assert.equal(state.image, newImage);
    assert.equal(state.backups, 1);
    const existingSource = state.dir;
    assert.equal(await readFile(join(site, '.deploy/pre-release.sqlite'), 'utf8'), 'synthetic backup');

    assert.equal(run('deploy ' + first).status, 0);
    await load();
    assert.equal(state.switches, 1);

    const second = await commit('release-two');
    state.expectedContent = 'release-two';
    state.timedOutImage = brokenImage;
    state.candidateImage = brokenImage;
    await save();
    const failed = run('deploy ' + second);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /上一版已恢复/);
    await load();
    assert.equal(state.switches, 3);
    assert.equal(state.image, newImage);
    assert.equal(state.dir, existingSource);
    assert.equal(state.volume, volume);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
