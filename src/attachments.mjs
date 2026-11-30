import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_BASE64_BYTES = 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3);
export const MAX_ATTACHMENT_BODY_BYTES = MAX_BASE64_BYTES + 8192;

const extensions = new Map([['image/png', '.png'], ['text/plain', '.txt']]);
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const utf8 = new TextDecoder('utf-8', { fatal: true });
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const shaPattern = /^[0-9a-f]{64}$/;
const reservedWindowsName = /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i;

function problem(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function filenameFor(filename, contentType) {
  const extension = extensions.get(contentType);
  if (!extension || typeof filename !== 'string' || !filename.trim() || filename.length > 1024) {
    problem(400, '请选择 PNG 或 UTF-8 文本附件并提供文件名。');
  }
  let basename = filename.split(/[/\\]/).at(-1).toWellFormed().normalize('NFC');
  basename = basename.replace(/[<>:"|?*\p{Cc}\p{Cf}]/gu, '').replace(/^[.\s]+|[.\s]+$/g, '');
  if (basename.toLowerCase().endsWith(extension)) basename = basename.slice(0, -extension.length);
  basename = Array.from(basename).slice(0, 96 - extension.length).join('').replace(/[.\s]+$/g, '');
  if (!basename || reservedWindowsName.test(basename)) basename = 'attachment';
  return basename + extension;
}

export function attachmentDisposition({ filename, contentType }) {
  const safeName = filenameFor(filename, contentType);
  const encoded = encodeURIComponent(safeName).replace(/['()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="attachment${extensions.get(contentType)}"; filename*=UTF-8''${encoded}`;
}

function decodeBase64(base64) {
  if (typeof base64 !== 'string' || !base64.length) problem(400, '附件内容不能为空。');
  if (base64.length > MAX_BASE64_BYTES) problem(413, '附件不能超过 5 MiB。');
  if (base64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    problem(400, '附件编码无效。');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > MAX_ATTACHMENT_BYTES) problem(413, '附件不能超过 5 MiB。');
  if (!bytes.length || bytes.toString('base64') !== base64) problem(400, '附件编码无效。');
  return bytes;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc;
});

function crc32(buffer, start, end) {
  let crc = 0xffffffff;
  for (let offset = start; offset < end; offset++) crc = crcTable[(crc ^ buffer[offset]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const pngDepths = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);

function isPng(bytes) {
  if (!bytes.subarray(0, pngSignature.length).equals(pngSignature)) return false;
  let position = pngSignature.length;
  let idatBytes = 0;
  while (position + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(position);
    const typeStart = position + 4;
    const start = position + 8;
    const end = start + length;
    if (end + 4 > bytes.length) return false;
    const type = bytes.toString('latin1', typeStart, start);
    if (!/^[A-Za-z]{4}$/.test(type) || bytes.readUInt32BE(end) !== crc32(bytes, typeStart, end)) return false;
    if (position === pngSignature.length) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = bytes.readUInt32BE(start);
      const height = bytes.readUInt32BE(start + 4);
      if (!width || width > 0x7fffffff || !height || height > 0x7fffffff ||
        !pngDepths.get(bytes[start + 9])?.includes(bytes[start + 8]) ||
        bytes[start + 10] || bytes[start + 11] || bytes[start + 12] > 1) return false;
    } else if (type === 'IHDR') {
      return false;
    }
    if (type === 'IDAT') idatBytes += length;
    if (type === 'IEND') return idatBytes > 0 && length === 0 && end + 4 === bytes.length;
    position = end + 4;
  }
  return false;
}

function matchesType(bytes, contentType) {
  if (contentType === 'image/png') return isPng(bytes);
  if (contentType !== 'text/plain') return false;
  try {
    return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(utf8.decode(bytes));
  } catch {
    return false;
  }
}

function sameObject(first, second) {
  return first.dev === second.dev && first.ino === second.ino;
}

function samePath(first, second) {
  return process.platform === 'win32' ? first.toLowerCase() === second.toLowerCase() : first === second;
}

async function directoryDetails(path) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(path, await realpath(path))) {
    problem(409, '附件目录路径已变动或指向链接。');
  }
  return stat;
}

async function createDirectory(path) {
  try {
    return await directoryDetails(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const parent = dirname(path);
  if (parent === path) problem(409, '附件目录不可用。');
  await createDirectory(parent);
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return directoryDetails(path);
}

async function fileDetails(path) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
    problem(409, '附件文件已变动或不是独立文件。');
  }
  return stat;
}

async function removeIfPresent(path) {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function checkMetadata(metadata) {
  if (!metadata || typeof metadata.id !== 'string' || !idPattern.test(metadata.id) || !extensions.has(metadata.contentType) ||
    typeof metadata.filename !== 'string' || !metadata.filename.endsWith(extensions.get(metadata.contentType)) ||
    !Number.isInteger(metadata.size) || metadata.size < 1 || metadata.size > MAX_ATTACHMENT_BYTES ||
    typeof metadata.sha256 !== 'string' || !shaPattern.test(metadata.sha256) ||
    filenameFor(metadata.filename, metadata.contentType) !== metadata.filename) {
    problem(409, '附件元数据无效。');
  }
}

export function createAttachmentStore(directory) {
  const root = resolve(directory);
  let rootIdentity;

  async function checkRoot(create = false) {
    const stat = await (create ? createDirectory(root) : directoryDetails(root));
    if (rootIdentity && !sameObject(rootIdentity, stat)) problem(409, '附件目录已被替换。');
    rootIdentity ??= stat;
  }

  function blobPath(id) {
    if (typeof id !== 'string' || !idPattern.test(id)) problem(400, '附件标识无效。');
    return join(root, `${id}.blob`);
  }

  async function write(id, bytes) {
    const target = blobPath(id);
    await checkRoot(true);
    const temp = join(root, `.${randomUUID()}.part`);
    const handle = await open(temp, 'wx', 0o600);
    let published = false;
    try {
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await checkRoot();
      // Link publishes all bytes at once without replacing an existing blob with the same ID.
      await link(temp, target);
      published = true;
      await unlink(temp);
    } catch (error) {
      await checkRoot();
      if (published) await removeIfPresent(target);
      await removeIfPresent(temp);
      if (error.code === 'EEXIST') problem(409, '附件文件已经存在。');
      throw error;
    }
  }

  async function read(metadata) {
    checkMetadata(metadata);
    const path = blobPath(metadata.id);
    try {
      await checkRoot();
      const expectedSize = BigInt(metadata.size);
      const before = await fileDetails(path);
      if (before.size !== expectedSize) problem(409, '附件大小与归档记录不符。');
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || opened.size !== expectedSize || !sameObject(before, opened)) {
          problem(409, '附件文件已在读取前变动。');
        }
        const bytes = Buffer.alloc(metadata.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) problem(409, '附件文件不完整。');
          offset += bytesRead;
        }
        await checkRoot();
        const after = await fileDetails(path);
        if (!sameObject(opened, after) || after.size !== expectedSize || sha256(bytes) !== metadata.sha256 ||
          !matchesType(bytes, metadata.contentType)) problem(409, '附件完整性校验失败。');
        return bytes;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error.code === 'ENOENT') problem(404, '附件文件缺失。');
      throw error;
    }
  }

  return {
    async stage(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) problem(400, '请选择有效的附件。');
      const { filename, contentType, base64 } = input;
      const cleanName = filenameFor(filename, contentType);
      const bytes = decodeBase64(base64);
      if (!matchesType(bytes, contentType)) problem(415, '附件实际内容与声明的格式不符。');
      const metadata = {
        id: randomUUID(), filename: cleanName, contentType, size: bytes.length,
        sha256: sha256(bytes), createdAt: new Date().toISOString(),
      };
      await write(metadata.id, bytes);
      return metadata;
    },
    read,
    async discard(id) {
      const path = blobPath(id);
      try {
        await checkRoot();
        await fileDetails(path);
        return await removeIfPresent(path);
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    },
    async archive(metadata) {
      return (await read(metadata)).toString('base64');
    },
    async importArchive(metadata, base64) {
      checkMetadata(metadata);
      const bytes = decodeBase64(base64);
      if (bytes.length !== metadata.size || sha256(bytes) !== metadata.sha256 || !matchesType(bytes, metadata.contentType)) {
        problem(409, '备份附件的大小、摘要或格式不符。');
      }
      await write(metadata.id, bytes);
    },
  };
}
