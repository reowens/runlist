import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rootlessHostUid, grantContainerAccess, grantContainerRead, ownerRepair, otherCacheKeys } from '../scripts/check-linux-docker.mjs';

const subuid = '# subordinate ranges\nother:300000:65536\nbuilder:200000:65536\n';

describe('rootlessHostUid', () => {
  it('maps a container uid into the user\'s subordinate range', () => {
    assert.equal(rootlessHostUid({ uid: 1000, user: 'builder', hostUid: 1000, subuid }), 200999);
    assert.equal(rootlessHostUid({ uid: 1, user: 'builder', hostUid: 1000, subuid }), 200000);
  });

  it('matches an entry written as the numeric uid', () => {
    assert.equal(rootlessHostUid({ uid: 1500, user: 'builder', hostUid: 1500, subuid: '1500:400000:65536\n' }), 401499);
  });

  it('maps container root to the host user', () => {
    assert.equal(rootlessHostUid({ uid: 0, user: 'builder', hostUid: 1000, subuid: '' }), 1000);
  });

  it('refuses a user with no range', () => {
    assert.throws(() => rootlessHostUid({ uid: 1000, user: 'nobody-here', hostUid: 4242, subuid }),
      /no subordinate uid range for nobody-here/);
  });

  it('refuses a uid outside the range', () => {
    assert.throws(() => rootlessHostUid({ uid: 2000, user: 'builder', hostUid: 2000, subuid: 'builder:200000:1000\n' }),
      /outside builder's subordinate uid range/);
  });
});

describe('otherCacheKeys', () => {
  it('lists every other key folder, sorted, and leaves out files, links and other names', t => {
    const cache = mkdtempSync(path.join(os.tmpdir(), 'runlist-keys-'));
    t.after(() => rmSync(cache, { recursive: true, force: true }));
    const own = '6cc4f89a29f55a7f85d8', older = ['f15ec5458262304d8e31', 'a04ddc156d10ef72380b'];
    for (const name of [own, ...older, 'scratch', 'B15EED267E21F083491C']) mkdirSync(path.join(cache, name));
    writeFileSync(path.join(cache, '0123456789abcdef0123'), '');
    symlinkSync(path.join(cache, older[0]), path.join(cache, 'abcdefabcdefabcdefab'));
    assert.deepEqual(otherCacheKeys(cache, own), [...older].sort());
  });

  it('returns nothing when the cache folder does not exist yet', () => {
    assert.deepEqual(otherCacheKeys(path.join(os.tmpdir(), 'runlist-no-cache-' + process.pid), 'key'), []);
  });
});

const has = tool => {
  try { execFileSync(tool, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
};
const aclTools = process.platform === 'linux' && has('setfacl') && has('getfacl');

const acl = target => execFileSync('getfacl', ['-p', '-n', '--omit-header', target], { encoding: 'utf8' }).split('\n');
const aclRoot = t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'runlist-acl-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probe = path.join(root, 'probe');
  writeFileSync(probe, '');
  try { execFileSync('setfacl', ['-m', 'u:200999:r', probe], { stdio: 'ignore' }); } catch {
    t.skip('the temporary filesystem does not support ACLs');
    return null;
  }
  return root;
};

describe('grantContainerAccess', { skip: aclTools ? false : 'needs Linux with setfacl and getfacl' }, () => {
  it('grants the mapped uid and leaves default entries for new files', t => {
    const root = aclRoot(t);
    if (!root) return;
    const hostUid = process.getuid();
    const folders = ['artifacts', 'cargo'].map(name => path.join(root, name));
    for (const folder of folders) mkdirSync(folder);
    grantContainerAccess(folders, 200999, hostUid);
    for (const folder of folders) {
      const entries = acl(folder);
      for (const entry of ['user:200999:rwx', 'default:user:200999:rwx', `default:user:${hostUid}:rwx`, 'mask::rwx']) {
        assert.ok(entries.includes(entry), `${path.basename(folder)} lacks ${entry}:\n${entries.join('\n')}`);
      }
    }
    const created = path.join(folders[0], 'linux-packages.json');
    writeFileSync(created, '{}');
    const inherited = acl(created);
    assert.ok(inherited.some(entry => entry.startsWith('user:200999:rw')), inherited.join('\n'));
  });

  it('opens a new cache key folder and the source snapshot to the container under umask 077', t => {
    const root = aclRoot(t);
    if (!root) return;
    const hostUid = process.getuid();
    const previous = process.umask(0o077);
    let key, folders, source;
    try {
      key = path.join(root, 'cache', 'key');
      folders = ['cargo', 'npm', 'xdg', 'runtime', 'target'].map(name => path.join(key, name));
      for (const folder of folders) mkdirSync(folder, { recursive: true });
      source = path.join(root, 'source');
      mkdirSync(path.join(source, 'desktop'), { recursive: true });
      writeFileSync(path.join(source, 'desktop', 'package.json'), '{}', { mode: 0o600 });
    } finally {
      process.umask(previous);
    }
    grantContainerAccess([key, ...folders], 200999, hostUid);
    grantContainerRead(source, 200999);
    const keyEntries = acl(key);
    for (const entry of ['user:200999:rwx', 'default:user:200999:rwx', `default:user:${hostUid}:rwx`, 'mask::rwx', 'other::---']) {
      assert.ok(keyEntries.includes(entry), `the key folder lacks ${entry}:\n${keyEntries.join('\n')}`);
    }
    for (const folder of [source, path.join(source, 'desktop')]) assert.ok(acl(folder).includes('user:200999:r-x'), acl(folder).join('\n'));
    assert.ok(acl(path.join(source, 'desktop', 'package.json')).includes('user:200999:r--'));
  });
});

describe('ownerRepair', { skip: aclTools && has('python3') ? false : 'needs Linux with setfacl, getfacl and python3' }, () => {
  it('restores inherited entries and the mask on folders made with an explicit mode or copied without an ACL', t => {
    const root = aclRoot(t);
    if (!root) return;
    const hostUid = process.getuid();
    const cache = path.join(root, 'cache');
    mkdirSync(cache);
    grantContainerAccess([cache], 200999, hostUid);
    const narrowed = path.join(cache, 'runtime', 'node');
    mkdirSync(narrowed, { recursive: true, mode: 0o755 });
    execFileSync('chmod', ['755', path.join(cache, 'runtime'), narrowed]);
    const copied = path.join(cache, 'bundle', 'lib', 'gtk');
    mkdirSync(copied, { recursive: true });
    execFileSync('setfacl', ['-R', '-b', path.join(cache, 'bundle')]);
    execFileSync('chmod', ['-R', '755', path.join(cache, 'bundle')]);
    writeFileSync(path.join(copied, 'module.so'), '', { mode: 0o644 });
    assert.ok(acl(narrowed).includes('mask::r-x'));
    assert.ok(!acl(copied).some(entry => entry.startsWith('user:200999')));
    execFileSync('python3', ['-c', ownerRepair, cache]);
    for (const folder of [path.join(cache, 'runtime'), narrowed, path.join(cache, 'bundle'), path.join(cache, 'bundle', 'lib'), copied]) {
      const entries = acl(folder);
      for (const entry of [`user:${hostUid}:rwx`, 'user:200999:rwx', 'mask::rwx', `default:user:${hostUid}:rwx`, 'default:user:200999:rwx']) {
        assert.ok(entries.includes(entry), `${path.relative(cache, folder)} lacks ${entry}:\n${entries.join('\n')}`);
      }
      assert.ok(entries.includes('other::r-x'), entries.join('\n'));
    }
    assert.ok(!acl(path.join(copied, 'module.so')).some(entry => entry.startsWith('user:200999')), 'files are left as they are');
  });

  it('repairs every key folder it is given and skips one it cannot enter with 1 line', t => {
    if (process.getuid() === 0) return t.skip('root enters every folder');
    const root = aclRoot(t);
    if (!root) return;
    const hostUid = process.getuid();
    const [own, older, closed] = ['own', 'older', 'closed'].map(name => path.join(root, name));
    for (const key of [own, older, closed]) {
      mkdirSync(path.join(key, 'runtime'), { recursive: true });
      grantContainerAccess([key, path.join(key, 'runtime')], 200999, hostUid);
    }
    const narrowed = [own, older].map(key => path.join(key, 'runtime', 'node'));
    for (const folder of narrowed) {
      mkdirSync(folder);
      execFileSync('chmod', ['755', folder]);
      assert.ok(acl(folder).includes('mask::r-x'));
    }
    chmodSync(closed, 0o000);
    let log;
    try {
      log = execFileSync('python3', ['-c', ownerRepair, own, closed, older], { encoding: 'utf8' });
    } finally {
      chmodSync(closed, 0o755);
    }
    assert.deepEqual(log.trim().split('\n'), [`Skipped ${closed}: Permission denied`]);
    for (const folder of narrowed) assert.ok(acl(folder).includes('mask::rwx'), `${path.relative(root, folder)}:\n${acl(folder).join('\n')}`);
  });
});
