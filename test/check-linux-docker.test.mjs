import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rootlessHostUid, grantContainerAccess } from '../scripts/check-linux-docker.mjs';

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

const has = tool => {
  try { execFileSync(tool, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
};
const aclTools = process.platform === 'linux' && has('setfacl') && has('getfacl');

describe('grantContainerAccess', { skip: aclTools ? false : 'needs Linux with setfacl and getfacl' }, () => {
  it('grants the mapped uid and leaves default entries for new files', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'runlist-acl-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const probe = path.join(root, 'probe');
    writeFileSync(probe, '');
    try { execFileSync('setfacl', ['-m', 'u:200999:r', probe], { stdio: 'ignore' }); } catch {
      t.skip('the temporary filesystem does not support ACLs');
      return;
    }
    const hostUid = process.getuid();
    const folders = ['artifacts', 'cargo'].map(name => path.join(root, name));
    for (const folder of folders) mkdirSync(folder);
    grantContainerAccess(folders, 200999, hostUid);
    for (const folder of folders) {
      const entries = execFileSync('getfacl', ['-p', '-n', '--omit-header', folder], { encoding: 'utf8' }).split('\n');
      for (const entry of ['user:200999:rwx', 'default:user:200999:rwx', `default:user:${hostUid}:rwx`, 'mask::rwx']) {
        assert.ok(entries.includes(entry), `${path.basename(folder)} lacks ${entry}:\n${entries.join('\n')}`);
      }
    }
    const created = path.join(folders[0], 'linux-packages.json');
    writeFileSync(created, '{}');
    const inherited = execFileSync('getfacl', ['-p', '-n', '--omit-header', created], { encoding: 'utf8' }).split('\n');
    assert.ok(inherited.some(entry => entry.startsWith('user:200999:rw')), inherited.join('\n'));
  });
});
