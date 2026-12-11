// Minimal ustar writer plus the adversarial archives the weights extractor must refuse. The writer
// is deliberately tiny: every case here is a *structure* the hardened reader has to judge from the
// header alone, so the bytes are hand-built rather than produced by GNU tar.
import { gzipSync } from 'node:zlib';

export type TarEntryType =
  | 'file'
  | 'link'
  | 'symlink'
  | 'character-device'
  | 'block-device'
  | 'directory'
  | 'fifo'
  | 'contiguous-file';

export interface TarEntrySpec {
  name: string;
  type?: TarEntryType;
  /** Raw typeflag, overriding `type` (needed for `x` PAX and `L` GNU metadata entries). */
  typeflag?: string;
  content?: string | Buffer;
  mode?: number;
  linkname?: string;
  /** Declared size (defaults to the content's length). */
  size?: number;
  /** Encode the size field as base-256 (GNU large-value form). */
  base256?: boolean;
  /** Overwrite the checksum field with zeros after computing it. */
  badChecksum?: boolean;
}

const TYPE_FLAGS: Record<TarEntryType, string> = {
  file: '0',
  link: '1',
  symlink: '2',
  'character-device': '3',
  'block-device': '4',
  directory: '5',
  fifo: '6',
  'contiguous-file': '7',
};

function writeString(buffer: Buffer, offset: number, length: number, value: string): void {
  buffer.write(value, offset, Math.min(length, Buffer.byteLength(value)), 'utf8');
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  buffer.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'ascii');
}

function writeBase256(buffer: Buffer, offset: number, length: number, value: number): void {
  buffer[offset] = 0x80;
  let remaining = value;
  for (let index = length - 1; index > 0; index--) {
    buffer[offset + index] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }
}

function contentOf(spec: TarEntrySpec): Buffer {
  if (spec.content === undefined) return Buffer.alloc(0);
  return Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(spec.content);
}

/** One 512-byte ustar header for `spec`. */
export function tarHeader(spec: TarEntrySpec): Buffer {
  const header = Buffer.alloc(512);
  const content = contentOf(spec);
  const size = spec.size ?? content.length;
  const type = spec.type ?? 'file';
  writeString(header, 0, 100, spec.name);
  writeOctal(header, 100, 8, spec.mode ?? (type === 'directory' ? 0o755 : 0o644));
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  if (spec.base256) writeBase256(header, 124, 12, size);
  else writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.write('        ', 148, 8, 'ascii');
  header.write(spec.typeflag ?? TYPE_FLAGS[type], 156, 1, 'ascii');
  writeString(header, 157, 100, spec.linkname ?? '');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  if (spec.badChecksum) header.write('0000000\0', 148, 8, 'ascii');
  else header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

/** Header + its data, padded to a 512-byte boundary. */
export function tarBlock(spec: TarEntrySpec): Buffer {
  const header = tarHeader(spec);
  const content = contentOf(spec);
  // Only the bytes actually written are materialised; a header that declares more than the
  // content provides is a truncation the reader (or the parser) must handle, not a padding job.
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  content.copy(body);
  return Buffer.concat([header, body]);
}

/** A complete archive: every entry's block followed by the two zero blocks. */
export function tar(entries: TarEntrySpec[], terminate = true): Buffer {
  const parts = entries.map((entry) => tarBlock(entry));
  if (terminate) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** One PAX extended header (`x`) carrying `path=` for the next entry. */
export function paxPathEntry(path: string): TarEntrySpec {
  let recordLength = Buffer.byteLength(` path=${path}\n`) + 1;
  for (;;) {
    const length = `${recordLength} path=${path}\n`.length;
    if (length === recordLength) break;
    recordLength = length;
  }
  return {
    name: 'PaxHeader/entry',
    typeflag: 'x',
    content: Buffer.from(`${recordLength} path=${path}\n`),
  };
}

/** One GNU long-name header (`L`) carrying `path` for the next entry. */
export function gnuPathEntry(path: string): TarEntrySpec {
  return { name: '././@LongLink', typeflag: 'L', content: Buffer.from(`${path}\0`) };
}

export function gzip(bytes: Buffer): Buffer {
  return gzipSync(bytes);
}

/** Two gzip members, each holding one entry: node:zlib accepts them as one stream. */
export function gzipMultiMember(first: TarEntrySpec, second: TarEntrySpec): Buffer {
  return Buffer.concat([gzipSync(tar([first])), gzipSync(tar([second]))]);
}

/** A benign nested tree: directories, files at two levels, and the `oras push .` root entry. */
export const BENIGN_TAR = tar([
  { name: './', type: 'directory' },
  { name: './config.json', content: '{"model_type":"llama"}' },
  {
    name: './model.safetensors.index.json',
    content: '{"weight_map":{}}',
  },
  { name: './sub/', type: 'directory' },
  { name: './sub/tokenizer.json', content: '{"model":{}}' },
]);

export const ADVERSARIAL = {
  traversal: tar([{ name: '../escape.txt', content: 'x' }]),
  embeddedTraversal: tar([{ name: 'a/../../escape.txt', content: 'x' }]),
  absolute: tar([{ name: '/etc/passwd', content: 'x' }]),
  dotDotOnly: tar([{ name: '..', type: 'directory' }]),
  symlink: tar([{ name: 'evil', type: 'symlink', linkname: '/etc/passwd' }]),
  hardlink: tar([{ name: 'evil', type: 'link', linkname: 'a.txt' }]),
  charDevice: tar([{ name: 'dev', type: 'character-device' }]),
  fifo: tar([{ name: 'pipe', type: 'fifo' }]),
  duplicate: tar([
    { name: 'a.txt', content: 'first' },
    { name: 'a.txt', content: 'second' },
  ]),
  nonZeroDirSize: tar([{ name: 'dir', type: 'directory', size: 8, content: 'not-a-dir' }]),
  linknameOnFile: tar([{ name: 'a.txt', content: 'x', linkname: 'elsewhere' }]),
  badChecksum: tar([{ name: 'a.txt', content: 'x', badChecksum: true }]),
  empty: Buffer.alloc(1024),
  paxLongName: tar([
    paxPathEntry(`${'d'.repeat(80)}/${'f'.repeat(120)}.json`),
    { name: 'truncated-header-name', content: '{}' },
  ]),
  gnuLongName: tar([
    gnuPathEntry(`${'e'.repeat(80)}/${'g'.repeat(120)}.json`),
    { name: 'truncated-header-name', content: '{}' },
  ]),
  base256Size: tar([{ name: 'a.txt', content: 'five!', base256: true }]),
  concatenated: Buffer.concat([tar([{ name: 'first.txt', content: '1' }]), tar([{ name: 'second.txt', content: '2' }])]),
};

/** A header declaring more bytes than the budget allows (nothing is ever written for it). */
export function oversizedEntryTar(declaredSize: number): Buffer {
  return tar([{ name: 'huge.safetensors', size: declaredSize }]);
}

/** `count` zero-byte entries — the entry-count bound. */
export function manyEntriesTar(count: number): Buffer {
  return tar(Array.from({ length: count }, (_, index) => ({ name: `f${index}.json` })));
}

/** A valid archive cut mid-data: the parser must report `Unexpected end of data`. */
export function truncatedTar(): Buffer {
  return tar([{ name: 'a.txt', content: Buffer.alloc(4096, 0x61) }]).subarray(0, 512 + 100);
}

/** A valid archive followed by a non-zero block: garbage after the end marker. */
export function garbageAfterEndTar(): Buffer {
  return Buffer.concat([tar([{ name: 'a.txt', content: 'x' }]), Buffer.alloc(600, 0x5a)]);
}
