import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { Writable } from "node:stream";
import { crc32 } from "node:zlib";

/**
 * Minimal stored (uncompressed) ZIP writer for delivery bundles.
 *
 * Every member is already compressed (H.264/AAC) or tiny text, so deflate would
 * cost CPU for nothing. CRCs are computed in a first streaming pass so each local
 * header carries real sizes; Windows Explorer and macOS Archive Utility both
 * mishandle stored members that rely on data descriptors. No ZIP64: a member or
 * archive past 4 GiB is refused rather than written corrupt.
 */

export type ZipEntry = { name: string } & ({ path: string } | { data: Buffer });

const ZIP32_LIMIT = 0xffff_ffff;
const UTF8_FLAG = 0x0800;

type Prepared = { name: Buffer; size: number; crc: number; offset: number; source: ZipEntry };

const dosDateTime = (date: Date): { time: number; day: number } => ({
  time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
  day: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
});

const measure = async (entry: ZipEntry): Promise<{ size: number; crc: number }> => {
  if ("data" in entry) return { size: entry.data.length, crc: crc32(entry.data) };
  const { size } = await stat(entry.path);
  let crc = 0;
  for await (const chunk of createReadStream(entry.path)) crc = crc32(chunk as Buffer, crc);
  return { size, crc };
};

export class ZipAbortedError extends Error {
  constructor() {
    super("The receiver closed before the archive was written.");
  }
}

/**
 * Writes with backpressure. A destroyed response emits neither 'drain' nor
 * 'error', so 'close' must end the wait or an aborted download hangs forever.
 * Throwing inside a `for await` over a read stream also closes that stream.
 */
const write = async (out: Writable, chunk: Buffer): Promise<void> => {
  if (out.destroyed) throw new ZipAbortedError();
  if (out.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const drained = () => {
      out.off("close", closed);
      resolve();
    };
    const closed = () => {
      out.off("drain", drained);
      reject(new ZipAbortedError());
    };
    out.once("drain", drained);
    out.once("close", closed);
  });
};

export const zipSize = (entries: { name: string; size: number }[]): number =>
  entries.reduce((total, entry) => total + 30 + 46 + 2 * Buffer.byteLength(entry.name) + entry.size, 22);

/** Measures every entry, then streams the archive into `out`. Resolves when the last byte is queued. */
export const writeZip = async (
  out: Writable,
  entries: ZipEntry[],
  modified: Date = new Date(),
  onMeasured?: (totalBytes: number) => void,
): Promise<void> => {
  const { time, day } = dosDateTime(modified);
  const prepared: Prepared[] = [];
  let offset = 0;
  for (const entry of entries) {
    const { size, crc } = await measure(entry);
    const name = Buffer.from(entry.name, "utf8");
    prepared.push({ name, size, crc, offset, source: entry });
    offset += 30 + name.length + size;
  }
  const total = zipSize(prepared.map((entry) => ({ name: entry.source.name, size: entry.size })));
  if (total > ZIP32_LIMIT) throw new Error("The delivery is too large for a ZIP32 bundle.");
  onMeasured?.(total);

  for (const entry of prepared) {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(UTF8_FLAG, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(day, 12);
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.size, 18);
    header.writeUInt32LE(entry.size, 22);
    header.writeUInt16LE(entry.name.length, 26);
    header.writeUInt16LE(0, 28);
    await write(out, header);
    await write(out, entry.name);
    if ("data" in entry.source) {
      await write(out, entry.source.data);
    } else {
      for await (const chunk of createReadStream(entry.source.path)) await write(out, chunk as Buffer);
    }
  }

  const directoryStart = offset;
  let directorySize = 0;
  for (const entry of prepared) {
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(UTF8_FLAG, 8);
    record.writeUInt16LE(0, 10);
    record.writeUInt16LE(time, 12);
    record.writeUInt16LE(day, 14);
    record.writeUInt32LE(entry.crc, 16);
    record.writeUInt32LE(entry.size, 20);
    record.writeUInt32LE(entry.size, 24);
    record.writeUInt16LE(entry.name.length, 28);
    record.writeUInt32LE(entry.offset, 42);
    await write(out, record);
    await write(out, entry.name);
    directorySize += 46 + entry.name.length;
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(prepared.length, 8);
  end.writeUInt16LE(prepared.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(directoryStart, 16);
  await write(out, end);
};
