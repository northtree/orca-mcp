import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  parseOwnerRepo,
  buildCloneUrl,
  projectsDir,
  projectPath,
  ensureProjectRepo,
  listProjectRepos,
  buildOrcaProjectId,
  buildSetupExistingFolderArgv,
  parseOrcaJsonEnvelope,
  registerOrcaProject,
} from './project-repos.mjs';

describe('parseOwnerRepo', () => {
  it('accepts owner/repo, name:owner/repo, and GitHub HTTPS URLs', () => {
    assert.deepEqual(parseOwnerRepo('northtree/hanzi-app'), {
      owner: 'northtree',
      repo: 'hanzi-app',
    });
    assert.deepEqual(parseOwnerRepo('name:northtree/hanzi-app'), {
      owner: 'northtree',
      repo: 'hanzi-app',
    });
    assert.deepEqual(parseOwnerRepo('https://github.com/northtree/hanzi-app'), {
      owner: 'northtree',
      repo: 'hanzi-app',
    });
    assert.deepEqual(parseOwnerRepo('https://github.com/northtree/hanzi-app.git'), {
      owner: 'northtree',
      repo: 'hanzi-app',
    });
    assert.deepEqual(parseOwnerRepo('https://github.com/northtree/hanzi-app/'), {
      owner: 'northtree',
      repo: 'hanzi-app',
    });
    assert.deepEqual(parseOwnerRepo('https://github.com/northtree/hanzi-app.git/'), {
      owner: 'northtree',
      repo: 'hanzi-app',
    });
    assert.deepEqual(parseOwnerRepo('  my_org.1/my-repo_2.0  '), {
      owner: 'my_org.1',
      repo: 'my-repo_2.0',
    });
  });

  it('rejects empty, malformed, traversal, leading-dash, non-GitHub, and path/id selectors', () => {
    const invalid = [
      '',
      '   ',
      null,
      undefined,
      123,
      'owner/',
      '/repo',
      'onlyone',
      'a/b/c',
      '../repo',
      'owner/..',
      './repo',
      'owner/.',
      '-owner/repo',
      'owner/-repo',
      'path:/Users/me/code/hanzi-app',
      'id:wt_1234',
      'name:single',
      'name:path:/a/b',
      'http://github.com/owner/repo',
      'https://gitlab.com/owner/repo',
      'git@github.com:owner/repo.git',
      'https://token@github.com/owner/repo',
      'https://github.com/owner/repo?foo=bar',
      'https://github.com/owner/repo#main',
      'https://github.com/owner/.git',
      'https://github.com/owner/',
      'https://github.com/owner/repo/issues',
      'owner/repo with space',
    ];
    for (const s of invalid) {
      assert.equal(parseOwnerRepo(s), null, `expected null for ${JSON.stringify(s)}`);
    }
  });

  it('buildCloneUrl constructs canonical unauthenticated HTTPS URL', () => {
    assert.equal(
      buildCloneUrl('northtree', 'hanzi-app'),
      'https://github.com/northtree/hanzi-app.git',
    );
    assert.throws(() => buildCloneUrl('../evil', 'repo'));
    assert.throws(() => buildCloneUrl('owner', '-bad'));
  });
});

describe('projectsDir and projectPath', () => {
  it('uses absolute ORCA_BRIDGE_PROJECTS_DIR or falls back to ~/code', () => {
    assert.equal(projectsDir({}), path.join(os.homedir(), 'code'));
    assert.equal(
      projectsDir({ ORCA_BRIDGE_PROJECTS_DIR: '/srv/projects' }),
      path.resolve('/srv/projects'),
    );
    assert.equal(
      projectsDir({ ORCA_BRIDGE_PROJECTS_DIR: 'relative/code' }),
      path.join(os.homedir(), 'code'),
    );
  });

  it('projectPath joins cleanly and rejects directory escapes', () => {
    const base = '/tmp/projects-root';
    assert.equal(projectPath(base, 'hanzi-app'), path.resolve(base, 'hanzi-app'));
    assert.throws(() => projectPath(base, '..'));
    assert.throws(() => projectPath(base, '.'));
    assert.throws(() => projectPath(base, '../escape'));
    assert.throws(() => projectPath(base, 'nested/repo'));
    assert.throws(() => projectPath(base, '/etc/passwd'));
    assert.throws(() => projectPath(base, ''));
  });
});

describe('ensureProjectRepo', () => {
  const baseDir = '/tmp/fake-projects';
  const expectedPath = path.resolve(baseDir, 'hanzi-app');
  const expectedRemote = 'https://github.com/northtree/hanzi-app.git';

  it('clones when missing and reads branch/commit', async () => {
    const calls = [];
    const mkdirs = [];
    const fakeFs = {
      existsSync: (p) => p === baseDir,
      mkdirSync: (p, opts) => mkdirs.push({ p, opts }),
    };
    const runGit = async (argv) => {
      calls.push(argv);
      if (argv[0] === 'clone') return { code: 0, stdout: '', stderr: '' };
      if (argv.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' };
      if (argv.includes('HEAD')) return { code: 0, stdout: 'abc1234\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const res = await ensureProjectRepo({
      projectsDir: baseDir,
      owner: 'northtree',
      repo: 'hanzi-app',
      runGit,
      fs: fakeFs,
    });

    assert.equal(res.ok, true);
    assert.equal(res.cloned, true);
    assert.equal(res.pulled, false);
    assert.equal(res.path, expectedPath);
    assert.equal(res.remote, expectedRemote);
    assert.equal(res.branch, 'main');
    assert.equal(res.commit, 'abc1234');
    assert.deepEqual(calls[0], ['clone', expectedRemote, expectedPath]);
  });

  it('returns project_clone_failed with redacted stderr and private-repo hint on clone failure', async () => {
    const fakeFs = {
      existsSync: (p) => p === baseDir,
      mkdirSync: () => {},
    };
    const runGit = async () => ({
      code: 128,
      stdout: '',
      stderr: 'fatal: could not read Username for https://user:secretpass@github.com/northtree/hanzi-app.git',
    });

    const res = await ensureProjectRepo({
      projectsDir: baseDir,
      owner: 'northtree',
      repo: 'hanzi-app',
      runGit,
      fs: fakeFs,
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'project_clone_failed');
    assert.match(res.detail, /Private repos/i);
    assert.equal(res.detail.includes('secretpass'), false, 'must redact credentials');
  });

  it('pulls --ff-only when present, remote matches (normalizing .git), and tree is clean', async () => {
    const calls = [];
    let pulledYet = false;
    const fakeFs = {
      existsSync: (p) => p === path.join(expectedPath, '.git'),
      mkdirSync: () => {},
    };
    const runGit = async (argv) => {
      calls.push(argv);
      if (argv.includes('remote.origin.url')) {
        // Without trailing .git — must still match!
        return { code: 0, stdout: 'https://github.com/northtree/hanzi-app\n', stderr: '' };
      }
      if (argv.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' };
      if (argv.includes('--porcelain')) return { code: 0, stdout: '', stderr: '' };
      if (argv.includes('pull')) {
        pulledYet = true;
        return { code: 0, stdout: 'Updating 111..222\n', stderr: '' };
      }
      if (argv.includes('HEAD')) {
        return { code: 0, stdout: pulledYet ? '2222222\n' : '1111111\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const res = await ensureProjectRepo({
      projectsDir: baseDir,
      owner: 'northtree',
      repo: 'hanzi-app',
      runGit,
      fs: fakeFs,
    });

    assert.equal(res.ok, true);
    assert.equal(res.cloned, false);
    assert.equal(res.pulled, true);
    assert.equal(res.branch, 'main');
    assert.equal(res.commit, '2222222');
    assert.equal(res.pullError, undefined);
    assert.ok(calls.some((c) => c.includes('pull') && c.includes('--ff-only') && c.includes('main')));
  });

  it('succeeds with pulled:false and pullError when ff-only pull fails', async () => {
    const fakeFs = {
      existsSync: (p) => p === path.join(expectedPath, '.git'),
      mkdirSync: () => {},
    };
    const runGit = async (argv) => {
      if (argv.includes('remote.origin.url')) return { code: 0, stdout: `${expectedRemote}\n`, stderr: '' };
      if (argv.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' };
      if (argv.includes('--porcelain')) return { code: 0, stdout: '', stderr: '' };
      if (argv.includes('pull')) return { code: 128, stdout: '', stderr: 'fatal: Not possible to fast-forward' };
      if (argv.includes('HEAD')) return { code: 0, stdout: '1111111\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    };

    const res = await ensureProjectRepo({
      projectsDir: baseDir,
      owner: 'northtree',
      repo: 'hanzi-app',
      runGit,
      fs: fakeFs,
    });

    assert.equal(res.ok, true);
    assert.equal(res.cloned, false);
    assert.equal(res.pulled, false);
    assert.match(res.pullError, /fast-forward/i);
    assert.equal(res.commit, '1111111');
  });

  it('skips pull when working tree is dirty', async () => {
    const calls = [];
    const fakeFs = {
      existsSync: (p) => p === path.join(expectedPath, '.git'),
      mkdirSync: () => {},
    };
    const runGit = async (argv) => {
      calls.push(argv);
      if (argv.includes('remote.origin.url')) return { code: 0, stdout: `${expectedRemote}\n`, stderr: '' };
      if (argv.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' };
      if (argv.includes('--porcelain')) return { code: 0, stdout: ' M README.md\n', stderr: '' };
      if (argv.includes('HEAD')) return { code: 0, stdout: 'deadbeef\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    };

    const res = await ensureProjectRepo({
      projectsDir: baseDir,
      owner: 'northtree',
      repo: 'hanzi-app',
      runGit,
      fs: fakeFs,
    });

    assert.equal(res.ok, true);
    assert.equal(res.cloned, false);
    assert.equal(res.pulled, false);
    assert.equal(res.pullError, undefined);
    assert.equal(calls.some((c) => c.includes('pull')), false, 'must not pull dirty tree');
  });

  it('treats an SSH remote as matching the constructed HTTPS remote', async () => {
    const fakeFs = {
      existsSync: (p) => p === path.join(expectedPath, '.git'),
      mkdirSync: () => {},
    };
    const runGit = async (argv) => {
      if (argv.includes('remote.origin.url')) {
        return { code: 0, stdout: 'git@github.com:northtree/hanzi-app.git\n', stderr: '' };
      }
      if (argv.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' };
      if (argv.includes('--porcelain')) return { code: 0, stdout: '', stderr: '' };
      if (argv.includes('pull')) return { code: 0, stdout: 'Already up to date.\n', stderr: '' };
      if (argv.includes('HEAD')) return { code: 0, stdout: '1111111\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const res = await ensureProjectRepo({
      projectsDir: baseDir,
      owner: 'northtree',
      repo: 'hanzi-app',
      runGit,
      fs: fakeFs,
    });

    assert.equal(res.ok, true);
    assert.equal(res.cloned, false);
    assert.equal(res.pulled, true);
  });

  it('refuses remote mismatch and touches nothing', async () => {
    const calls = [];
    const fakeFs = {
      existsSync: (p) => p === path.join(expectedPath, '.git'),
      mkdirSync: () => {},
    };
    const runGit = async (argv) => {
      calls.push(argv);
      if (argv.includes('remote.origin.url')) {
        return { code: 0, stdout: 'https://github.com/other-org/hanzi-app.git\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const res = await ensureProjectRepo({
      projectsDir: baseDir,
      owner: 'northtree',
      repo: 'hanzi-app',
      runGit,
      fs: fakeFs,
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'project_remote_mismatch');
    assert.equal(calls.length, 1, 'must stop immediately after remote check');
  });
});

describe('listProjectRepos', () => {
  it('returns empty list when projects dir does not exist', async () => {
    const res = await listProjectRepos({
      projectsDir: '/tmp/does-not-exist-orca',
      runGit: async () => {
        throw new Error('should not call git');
      },
      fs: {
        existsSync: () => false,
        readdirSync: () => [],
      },
    });
    assert.deepEqual(res, { ok: true, projects: [] });
  });

  it('skips non-git dirs and tolerates per-repo git failure', async () => {
    const base = '/tmp/code';
    const dirent = (name, dir = true) => ({ name, isDirectory: () => dir });
    const fakeFs = {
      existsSync: (p) =>
        p === base ||
        p === path.join(base, 'hanzi-app', '.git') ||
        p === path.join(base, 'broken-repo', '.git') ||
        p === path.join(base, 'gitlab-repo', '.git'),
      readdirSync: () => [
        dirent('notes.txt', false),
        dirent('not-a-git-dir', true),
        dirent('hanzi-app', true),
        dirent('broken-repo', true),
        dirent('gitlab-repo', true),
      ],
    };

    const runGit = async (argv) => {
      const cwd = argv[1];
      if (cwd === path.join(base, 'broken-repo')) {
        return { code: 128, stdout: '', stderr: 'fatal: not a git repository' };
      }
      if (cwd === path.join(base, 'hanzi-app')) {
        if (argv.includes('remote.origin.url')) {
          return { code: 0, stdout: 'https://github.com/northtree/hanzi-app.git\n', stderr: '' };
        }
        if (argv.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' };
        if (argv.includes('HEAD')) return { code: 0, stdout: 'aaa111\n', stderr: '' };
      }
      if (cwd === path.join(base, 'gitlab-repo')) {
        if (argv.includes('remote.origin.url')) {
          return { code: 0, stdout: 'https://gitlab.com/acme/widget.git\n', stderr: '' };
        }
        if (argv.includes('--abbrev-ref')) return { code: 0, stdout: 'dev\n', stderr: '' };
        if (argv.includes('HEAD')) return { code: 0, stdout: 'bbb222\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unknown' };
    };

    const res = await listProjectRepos({ projectsDir: base, runGit, fs: fakeFs });
    assert.equal(res.ok, true);
    assert.equal(res.projects.length, 3);

    const broken = res.projects.find((p) => p.repo === 'broken-repo');
    assert.ok(broken);
    assert.ok(broken.error, 'broken repo must include error field');

    const hanzi = res.projects.find((p) => p.repo === 'hanzi-app');
    assert.deepEqual(hanzi, {
      repo: 'hanzi-app',
      owner: 'northtree',
      path: path.join(base, 'hanzi-app'),
      remote: 'https://github.com/northtree/hanzi-app.git',
      branch: 'main',
      commit: 'aaa111',
    });

    const gitlab = res.projects.find((p) => p.repo === 'gitlab-repo');
    assert.equal(gitlab.owner, null);
    assert.equal(gitlab.branch, 'dev');
    assert.equal(gitlab.commit, 'bbb222');
    assert.equal(gitlab.error, undefined);
  });
});

describe('registerOrcaProject', () => {
  const hanziEnvelope = (ok = true) => JSON.stringify({
    id: '110ef9f7-8908-4ccb-a9a8-99d7455f230b',
    ok,
    result: {
      result: {
        project: { id: 'github:northtree/hanzi-app', displayName: 'hanzi-app' },
        setup: {
          id: '75dd1821-4ce3-4552-bb44-1e6a189d8de2',
          projectId: 'github:northtree/hanzi-app',
          repoId: '75dd1821-4ce3-4552-bb44-1e6a189d8de2',
          setupState: 'ready',
        },
        repo: { id: '75dd1821-4ce3-4552-bb44-1e6a189d8de2' },
      },
    },
  });

  it('builds the setup-existing-folder argv from validated segments only', () => {
    assert.deepEqual(
      buildSetupExistingFolderArgv({ owner: 'northtree', repo: 'hanzi-app', path: '/Users/northtree/code/hanzi-app' }),
      ['project', 'setup-existing-folder', '--project', 'github:northtree/hanzi-app',
        '--host', 'local', '--path', '/Users/northtree/code/hanzi-app', '--kind', 'git', '--json'],
    );
    assert.equal(buildOrcaProjectId('northtree', 'hanzi-app'), 'github:northtree/hanzi-app');
    assert.throws(() => buildSetupExistingFolderArgv({ owner: '../evil', repo: 'x', path: '/tmp/x' }));
    assert.throws(() => buildSetupExistingFolderArgv({ owner: 'a', repo: 'b', path: '' }));
  });

  it('parses whole-output JSON and last-JSON-line envelopes', () => {
    assert.equal(parseOrcaJsonEnvelope(''), null);
    const env = parseOrcaJsonEnvelope(`some log line\n${hanziEnvelope()}\n`);
    assert.equal(env.ok, true);
    assert.equal(env.result.result.setup.id, '75dd1821-4ce3-4552-bb44-1e6a189d8de2');
    assert.equal(parseOrcaJsonEnvelope('not json at all'), null);
  });

  it('registers a new project and returns setup/repo ids (live 2026-12-07 shape)', async () => {
    let seenArgv;
    const runOrca = async (argv) => {
      seenArgv = argv;
      return { code: 0, stdout: hanziEnvelope(), stderr: '' };
    };
    const res = await registerOrcaProject({
      owner: 'northtree', repo: 'hanzi-app', path: '/Users/northtree/code/hanzi-app', runOrca,
    });
    assert.deepEqual(seenArgv, buildSetupExistingFolderArgv({
      owner: 'northtree', repo: 'hanzi-app', path: '/Users/northtree/code/hanzi-app',
    }));
    assert.equal(res.ok, true);
    assert.equal(res.registered, true);
    assert.equal(res.alreadyRegistered, false);
    assert.equal(res.projectId, 'github:northtree/hanzi-app');
    assert.equal(res.setupId, '75dd1821-4ce3-4552-bb44-1e6a189d8de2');
    assert.equal(res.repoId, '75dd1821-4ce3-4552-bb44-1e6a189d8de2');
  });

  it('treats already-registered as success, not failure', async () => {
    const runOrca = async () => ({
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        error: { code: 'already_exists', message: 'project already exists' },
      }),
      stderr: '',
    });
    const res = await registerOrcaProject({
      owner: 'northtree', repo: 'hanzi-app', path: '/Users/northtree/code/hanzi-app', runOrca,
    });
    assert.equal(res.ok, true);
    assert.equal(res.registered, true);
    assert.equal(res.alreadyRegistered, true);
    assert.equal(res.projectId, 'github:northtree/hanzi-app');
  });

  it('fails with project_register_failed (with manual command) on other errors', async () => {
    const runOrca = async () => ({
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        error: { code: 'agent_session_operation_unknown', message: 'Orca could not confirm the launch outcome' },
      }),
      stderr: '',
    });
    const res = await registerOrcaProject({
      owner: 'northtree', repo: 'hanzi-app', path: '/Users/northtree/code/hanzi-app', runOrca,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'project_register_failed');
    assert.match(res.detail, /setup-existing-folder --project github:northtree\/hanzi-app/);
  });

  it('rejects invalid owner/repo/path without invoking Orca', async () => {
    let called = 0;
    const runOrca = async () => { called += 1; return { code: 0, stdout: '{}', stderr: '' }; };
    const bad = await registerOrcaProject({ owner: '..', repo: 'x', path: '/tmp/x', runOrca });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'invalid_repo');
    const noPath = await registerOrcaProject({ owner: 'a', repo: 'b', path: '', runOrca });
    assert.equal(noPath.ok, false);
    assert.equal(noPath.code, 'invalid_project_path');
    assert.equal(called, 0);
  });
});
