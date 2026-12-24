import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ownerGone } from '../support/mysql-container';

// The cleanup of the MySQL test containers only removes what a run that no longer exists left behind.
describe('test container owner', () => {
  it('keeps the containers of a live process', () => {
    expect(ownerGone(String(process.pid))).toBe(false);
    expect(ownerGone(String(process.ppid))).toBe(false);
  });

  it('removes the containers of a finished process', () => {
    const finished = spawnSync(process.execPath, ['-e', '']).pid;
    expect(ownerGone(String(finished))).toBe(true);
  });

  it('keeps a container whose owner cannot be read', () => {
    for (const owner of ['', 'abc', '0', '-1', '1.5']) expect(ownerGone(owner)).toBe(false);
  });
});
