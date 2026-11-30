import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { attachmentDisposition, createAttachmentStore, MAX_ATTACHMENT_BYTES } from '../src/attachments.mjs';

async function isolated(run) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'devhub-attachment-test-'));
  try {
    await run(root);
  } finally {
    const target = resolve(root);
    assert.equal(dirname(target), resolve(parent));
    assert.match(basename(target), /^devhub-attachment-test-/);
    await rm(target, { recursive: true, force: true });
  }
}

function upload(filename, contentType, bytes) {
  return { filename, contentType, base64: Buffer.from(bytes).toString('base64') };
}

function chunk(name, body = Buffer.alloc(0)) {
  const content = Buffer.concat([Buffer.from(name, 'ascii'), body]);
  const prefix = Buffer.alloc(4);
  const suffix = Buffer.alloc(4);
  prefix.writeUInt32BE(body.length);
  suffix.writeUInt32BE(crc32(content));
  return Buffer.concat([prefix, content, suffix]);
}

function png() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(4))), chunk('IEND'),
  ]);
}

test('stages a safe filename, reads verified bytes, archives and restores', async () => isolated(async (root) => {
  const main = createAttachmentStore(join(root, 'materials', 'primary'));
  const restore = createAttachmentStore(join(root, 'materials', 'restored'));
  const bytes = Buffer.from('人工验收通过\r\n', 'utf8');
  const stored = await main.stage(upload('../drive\\报告\r\n".exe', 'text/plain', bytes));
  assert.equal(stored.filename, '报告.exe.txt');
  assert.equal(stored.size, bytes.length);
  assert.equal(stored.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.match(attachmentDisposition(stored), /^attachment; filename="attachment\.txt"; filename\*=UTF-8''%E6/);
  assert.deepEqual(await main.read(stored), bytes);
  const encoded = await main.archive(stored);
  await restore.importArchive(stored, encoded);
  assert.deepEqual(await restore.read(stored), bytes);
  await assert.rejects(restore.importArchive(stored, encoded), { statusCode: 409 });
  assert.deepEqual(await readdir(join(root, 'materials', 'restored')), [`${stored.id}.blob`]);
  assert.equal(await main.discard(stored.id), true);
  assert.equal(await main.discard(stored.id), false);
  await assert.rejects(main.read(stored), { statusCode: 404 });
}));

test('rejects invalid Base64, unsupported data, and oversized input before writing', async () => isolated(async (root) => {
  const store = createAttachmentStore(join(root, 'missing-until-valid-upload'));
  await assert.rejects(store.stage(null), { statusCode: 400 });
  await assert.rejects(store.stage({ filename: 'a.txt', contentType: 'text/plain', base64: 'TR==' }), { statusCode: 400 });
  await assert.rejects(store.stage(upload('a.txt', 'text/plain', [0xff])), { statusCode: 415 });
  await assert.rejects(store.stage(upload('a.txt', 'text/plain', [0])), { statusCode: 415 });
  await assert.rejects(store.stage(upload('a.svg', 'image/svg+xml', '<svg>')), { statusCode: 400 });
  await assert.rejects(store.stage(upload('a.txt', 'text/plain', Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 65))), { statusCode: 413 });
  assert.deepEqual(await readdir(root), []);
}));

test('checks PNG chunks, removes unsafe filename semantics, and rejects tampering', async () => isolated(async (root) => {
  const store = createAttachmentStore(root);
  const bytes = png();
  const metadata = await store.stage(upload('COM1.PNG', 'image/png', bytes));
  assert.equal(metadata.filename, 'attachment.png');
  assert.deepEqual(await store.read(metadata), bytes);
  const damage = Buffer.from(bytes);
  damage[damage.length - 1] ^= 0xff;
  await assert.rejects(store.stage(upload('broken.png', 'image/png', damage)), { statusCode: 415 });
  await assert.rejects(store.importArchive(metadata, damage.toString('base64')), { statusCode: 409 });
  await writeFile(join(root, `${metadata.id}.blob`), damage);
  await assert.rejects(store.read(metadata), { statusCode: 409 });
  await assert.rejects(store.read({ ...metadata, id: '../../outside' }), { statusCode: 409 });
  await assert.rejects(store.discard('../../outside'), { statusCode: 400 });
}));

test('does not follow directory junctions or accept linked blob content', async () => isolated(async (root) => {
  const outside = join(root, 'outside');
  await mkdir(outside);
  const junction = join(root, 'junction');
  await symlink(outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
  const redirected = createAttachmentStore(join(junction, 'attachment-dir'));
  await assert.rejects(redirected.stage(upload('a.txt', 'text/plain', 'private')), { statusCode: 409 });
  assert.deepEqual(await readdir(outside), []);

  const main = createAttachmentStore(join(root, 'blobs'));
  const record = await main.stage(upload('a.txt', 'text/plain', 'private'));
  const staged = join(root, 'blobs', `${record.id}.blob`);
  const alias = join(outside, 'linked');
  await link(staged, alias);
  await assert.rejects(main.read(record), { statusCode: 409 });
  await assert.rejects(main.discard(record.id), { statusCode: 409 });
  await unlink(alias);
  assert.equal((await main.read(record)).toString(), 'private');
}));
