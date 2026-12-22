import { createReadStream, createWriteStream, promises as fs } from 'fs';
import * as zlib from 'zlib';

/**
 * Streaming ZIP writer for backup export (Prompt 2, 6-1): entries are
 * deflated from disk straight into the archive file, so exporting a
 * large tenant never builds the whole archive (or database.json) in
 * RAM. Sizes/CRC land in data descriptors + the central directory,
 * which every unzipper (including AdmZip on restore) reads.
 */

export interface ZipStreamEntry {
  name: string;
  filePath?: string;
  data?: Buffer;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32Update(crc: number, chunk: Buffer): number {
  let c = crc ^ -1;
  for (let i = 0; i < chunk.length; i += 1) {
    c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return c ^ -1;
}

interface CentralRecord {
  name: Buffer;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
}

export async function writeZipFile(targetPath: string, entries: ZipStreamEntry[]): Promise<void> {
  const out = createWriteStream(targetPath, { flags: 'wx', mode: 0o600 });
  let offset = 0;
  const write = async (chunk: Buffer): Promise<void> => {
    offset += chunk.length;
    if (!out.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        out.once('drain', resolve);
        out.once('error', reject);
      });
    }
  };
  const central: CentralRecord[] = [];
  try {
    for (const entry of entries) {
      const name = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
      const record: CentralRecord = { name, crc: 0, compressedSize: 0, size: 0, offset };
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(20, 4); // version needed
      header.writeUInt16LE(0x0808, 6); // data descriptor + UTF-8 names
      header.writeUInt16LE(8, 8); // deflate
      header.writeUInt16LE(name.length, 26);
      await write(header);
      await write(name);

      const deflate = zlib.createDeflateRaw({ level: 6 });
      const source: AsyncIterable<Buffer> = entry.filePath
        ? (createReadStream(entry.filePath) as AsyncIterable<Buffer>)
        : (async function* () {
            yield entry.data ?? Buffer.alloc(0);
          })();
      const pump = (async () => {
        for await (const chunk of source) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Buffer);
          record.crc = crc32Update(record.crc, buf);
          record.size += buf.length;
          if (!deflate.write(buf)) {
            await new Promise<void>((resolve) => deflate.once('drain', resolve));
          }
        }
        deflate.end();
      })();
      for await (const chunk of deflate) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Buffer);
        record.compressedSize += buf.length;
        await write(buf);
      }
      await pump;

      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(record.crc >>> 0, 4);
      descriptor.writeUInt32LE(record.compressedSize, 8);
      descriptor.writeUInt32LE(record.size, 12);
      await write(descriptor);
      central.push(record);
    }

    const centralStart = offset;
    for (const record of central) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0808, 8);
      header.writeUInt16LE(8, 10);
      header.writeUInt32LE(record.crc >>> 0, 16);
      header.writeUInt32LE(record.compressedSize, 20);
      header.writeUInt32LE(record.size, 24);
      header.writeUInt16LE(record.name.length, 28);
      header.writeUInt32LE(record.offset, 42);
      await write(header);
      await write(record.name);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(offset - centralStart, 12);
    end.writeUInt32LE(centralStart, 16);
    await write(end);
  } finally {
    out.end();
    await new Promise<void>((resolve, reject) => {
      out.once('finish', resolve);
      out.once('error', reject);
    });
  }
}

/** Unique temp path beside the target folder (same filesystem). */
export function backupTempPath(folder: string, label: string): string {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  return `${folder}/.zs-backup-${label}-${stamp}.tmp`;
}

export async function removeQuietly(filePath: string): Promise<void> {
  await fs.unlink(filePath).catch(() => undefined);
}
