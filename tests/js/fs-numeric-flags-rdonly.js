'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const c = fs.constants;
const FIXTURE_TEXT = 'hello numeric flags\n';
const FIXTURE_BYTES = Buffer.from(FIXTURE_TEXT);
// POSIX/Node returns EBADF for wrong-direction access on an open fd; WASIX
// checks WASI rights and returns EACCES.
const WRONG_MODE_RE = /^(EBADF|EACCES)$/;

function readAllFromFd(fd) {
  const buf = Buffer.alloc(64);
  const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
  return buf.subarray(0, bytesRead);
}

function captureWriteCode(fd) {
  try {
    fs.writeSync(fd, Buffer.from('x'));
    return null;
  } catch (err) {
    return err.code;
  }
}

function assertReadOnlyFd(fd, expectedText, expectedWriteCode) {
  assert.strictEqual(readAllFromFd(fd).toString('utf8'), expectedText);
  assert.throws(
    () => fs.writeSync(fd, Buffer.from('x')),
    { code: expectedWriteCode },
  );
}

function openCallback(filePath, flags) {
  return new Promise((resolve, reject) => {
    fs.open(filePath, flags, (err, fd) => {
      if (err) reject(err);
      else resolve(fd);
    });
  });
}

function readFileCallback(filePath, options) {
  return new Promise((resolve, reject) => {
    fs.readFile(filePath, options, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-fs-numeric-flags-'));
  try {
    const fixturePath = path.join(tmpDir, 'fixture.txt');
    const creatRefPath = path.join(tmpDir, 'created-ref.txt');
    const creatPath = path.join(tmpDir, 'created.txt');
    const wronlyNewPath = path.join(tmpDir, 'wronly-new.txt');
    const wronlyExistingPath = path.join(tmpDir, 'wronly-existing.txt');
    const rdwrNewPath = path.join(tmpDir, 'rdwr-new.txt');
    const rdwrExistingPath = path.join(tmpDir, 'rdwr-existing.txt');
    const missingPath = path.join(tmpDir, 'does-not-exist.txt');
    const subDir = path.join(tmpDir, 'subdir');

    fs.writeFileSync(fixturePath, FIXTURE_BYTES);
    fs.writeFileSync(wronlyExistingPath, 'old');
    fs.writeFileSync(rdwrExistingPath, 'init');
    fs.mkdirSync(subDir);

    // Measure the platform's exact write-rejection code for an explicit O_RDONLY fd.
    let readOnlyWriteCode;
    {
      const fd = fs.openSync(fixturePath, c.O_RDONLY);
      try {
        assert.strictEqual(readAllFromFd(fd).toString('utf8'), FIXTURE_TEXT);
        readOnlyWriteCode = captureWriteCode(fd);
      } finally {
        fs.closeSync(fd);
      }
      assert.match(readOnlyWriteCode, WRONG_MODE_RE);
    }

    // 1. fs.openSync(path, 0)
    {
      const fd = fs.openSync(fixturePath, 0);
      try {
        assertReadOnlyFd(fd, FIXTURE_TEXT, readOnlyWriteCode);
      } finally {
        fs.closeSync(fd);
      }
    }

    // 2. fs.open(path, 0, cb)
    {
      const fd = await openCallback(fixturePath, 0);
      try {
        assertReadOnlyFd(fd, FIXTURE_TEXT, readOnlyWriteCode);
      } finally {
        fs.closeSync(fd);
      }
    }

    // 3. fs.promises.open(path, 0)
    {
      const handle = await fs.promises.open(fixturePath, 0);
      try {
        const buf = Buffer.alloc(64);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        assert.strictEqual(buf.subarray(0, bytesRead).toString('utf8'), FIXTURE_TEXT);
        await assert.rejects(
          () => handle.write(Buffer.from('x')),
          { code: readOnlyWriteCode },
        );
      } finally {
        await handle.close();
      }
    }

    // 4. fs.readFileSync with numeric flag 0 (Buffer and utf8 paths)
    assert.deepStrictEqual(fs.readFileSync(fixturePath, { flag: 0 }), FIXTURE_BYTES);
    assert.strictEqual(
      fs.readFileSync(fixturePath, { flag: 0, encoding: 'utf8' }),
      FIXTURE_TEXT,
    );

    // 5. fs.readFile and fs.promises.readFile with numeric flag 0
    assert.deepStrictEqual(await readFileCallback(fixturePath, { flag: 0 }), FIXTURE_BYTES);
    assert.strictEqual(
      await fs.promises.readFile(fixturePath, { flag: 0, encoding: 'utf8' }),
      FIXTURE_TEXT,
    );

    // 6. fs.openSync(tmp, O_CREAT) behaves identically to O_CREAT | O_RDONLY
    {
      let refWriteCode;
      const refFd = fs.openSync(creatRefPath, c.O_CREAT | c.O_RDONLY);
      try {
        assert.ok(fs.existsSync(creatRefPath));
        assert.strictEqual(readAllFromFd(refFd).toString('utf8'), '');
        refWriteCode = captureWriteCode(refFd);
      } finally {
        fs.closeSync(refFd);
      }
      if (refWriteCode !== null) {
        assert.match(refWriteCode, WRONG_MODE_RE);
      }

      const fd = fs.openSync(creatPath, c.O_CREAT);
      try {
        assert.ok(fs.existsSync(creatPath));
        assert.strictEqual(readAllFromFd(fd).toString('utf8'), '');
        assert.strictEqual(captureWriteCode(fd), refWriteCode);
      } finally {
        fs.closeSync(fd);
      }
    }

    // 7. fs.openSync(dir, O_DIRECTORY) succeeds without EINVAL where supported
    if (typeof c.O_DIRECTORY === 'number') {
      const fd = fs.openSync(subDir, c.O_DIRECTORY);
      fs.closeSync(fd);
    }

    // 8. Missing file with numeric flag 0 yields ENOENT, not EINVAL
    assert.throws(
      () => fs.openSync(missingPath, 0),
      { code: 'ENOENT' },
    );

    // 9. Explicit O_RDONLY remains read-only
    {
      const fd = fs.openSync(fixturePath, c.O_RDONLY);
      try {
        assertReadOnlyFd(fd, FIXTURE_TEXT, readOnlyWriteCode);
      } finally {
        fs.closeSync(fd);
      }
    }

    // 10. Explicit O_WRONLY is untouched (writes succeed, reads fail)
    {
      const payload = 'written-new';
      const fd = fs.openSync(wronlyNewPath, c.O_WRONLY | c.O_CREAT | c.O_TRUNC);
      try {
        assert.strictEqual(fs.writeSync(fd, Buffer.from(payload)), payload.length);
        assert.throws(
          () => fs.readSync(fd, Buffer.alloc(16), 0, 16, 0),
          { code: WRONG_MODE_RE },
        );
      } finally {
        fs.closeSync(fd);
      }
      assert.strictEqual(fs.readFileSync(wronlyNewPath, 'utf8'), payload);
    }
    {
      const payload = 'over';
      const fd = fs.openSync(wronlyExistingPath, c.O_WRONLY);
      try {
        assert.strictEqual(
          fs.writeSync(fd, Buffer.from(payload), 0, payload.length, 0),
          payload.length,
        );
        assert.throws(
          () => fs.readSync(fd, Buffer.alloc(16), 0, 16, 0),
          { code: WRONG_MODE_RE },
        );
      } finally {
        fs.closeSync(fd);
      }
      assert.strictEqual(fs.readFileSync(wronlyExistingPath, 'utf8'), payload);
    }

    // 11. Explicit O_RDWR is untouched (both writes and reads succeed)
    {
      const payload = 'rdwr-new-data';
      const fd = fs.openSync(rdwrNewPath, c.O_RDWR | c.O_CREAT | c.O_TRUNC);
      try {
        assert.strictEqual(
          fs.writeSync(fd, Buffer.from(payload), 0, payload.length, 0),
          payload.length,
        );
        assert.strictEqual(readAllFromFd(fd).toString('utf8'), payload);
      } finally {
        fs.closeSync(fd);
      }
      assert.strictEqual(fs.readFileSync(rdwrNewPath, 'utf8'), payload);
    }
    {
      const payload = 'rdwr-existing';
      const fd = fs.openSync(rdwrExistingPath, c.O_RDWR);
      try {
        assert.strictEqual(
          fs.writeSync(fd, Buffer.from(payload), 0, payload.length, 0),
          payload.length,
        );
        assert.strictEqual(readAllFromFd(fd).toString('utf8'), payload);
      } finally {
        fs.closeSync(fd);
      }
      assert.strictEqual(fs.readFileSync(rdwrExistingPath, 'utf8'), payload);
    }

    // 12. Numeric validation preserved
    for (const badFlag of [1.5, NaN, 0x80000000]) {
      assert.throws(
        () => fs.openSync(fixturePath, badFlag),
        { code: 'ERR_OUT_OF_RANGE' },
      );
    }

    // 13. Invalid string flag validation preserved
    assert.throws(
      () => fs.openSync(fixturePath, 'invalid'),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );

    // 14. Default/nullish flags still open read-only
    for (const flags of [undefined, null]) {
      const fd = fs.openSync(fixturePath, flags);
      try {
        assertReadOnlyFd(fd, FIXTURE_TEXT, readOnlyWriteCode);
      } finally {
        fs.closeSync(fd);
      }
    }
    {
      const fd = fs.openSync(fixturePath);
      try {
        assertReadOnlyFd(fd, FIXTURE_TEXT, readOnlyWriteCode);
      } finally {
        fs.closeSync(fd);
      }
    }

    console.log('PASS: fs-numeric-flags-rdonly');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
