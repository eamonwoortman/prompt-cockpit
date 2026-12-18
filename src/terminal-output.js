import { promisify } from 'node:util';
import * as zlib from 'node:zlib';

// Node 23.0–23.7 satisfy the engine range but predate Zstd on that release line.
const hasZstd = typeof zlib.zstdCompress === 'function';
const compress = promisify(hasZstd ? zlib.zstdCompress : zlib.brotliCompress);
const decompress = promisify(hasZstd ? zlib.zstdDecompress : zlib.brotliDecompress);
const options = { params: {
  [hasZstd ? zlib.constants.ZSTD_c_compressionLevel : zlib.constants.BROTLI_PARAM_QUALITY]: 1,
} };
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_CHUNKS = 1024;
const PAGE_BYTES = 128 * 1024;
const CHUNK_CHARS = 16 * 1024;

export function createTerminalOutput() {
  const active = new Map();
  const chunks = [];
  let bytes = 0;
  let sequence = 0;
  let dropped = 0;
  let compressing = false;
  let closed = false;

  function trim() {
    while (bytes > MAX_BYTES || chunks.length > MAX_CHUNKS) {
      const completed = chunks.findIndex((chunk) => !active.has(chunk.id));
      const superseded = completed < 0
        ? chunks.findIndex((chunk) => active.get(chunk.id)?.latest !== chunk.seq)
        : completed;
      const [oldest] = chunks.splice(superseded < 0 ? 0 : superseded, 1);
      bytes -= oldest.data.length;
      dropped++;
    }
  }

  async function compressPast() {
    if (compressing || closed) return;
    compressing = true;
    try {
      // Keep the latest chunk of each running command readily available.
      while (!closed) {
        const chunk = chunks.find((entry) => !entry.tried && active.get(entry.id)?.latest !== entry.seq);
        if (!chunk) break;
        chunk.tried = true;
        try {
          const packed = await compress(chunk.data, options);
          if (closed || packed.length >= chunk.data.length || !chunks.includes(chunk)) continue;
          // zlib can return a view into a larger output allocation.
          const retained = Buffer.alloc(packed.length);
          packed.copy(retained);
          bytes += packed.length - chunk.data.length;
          chunk.data = retained;
          chunk.packed = true;
        } catch {
          // Keep the original data if compression fails.
        }
      }
    } finally {
      compressing = false;
      // Eviction can shift the array while a compression job is in flight.
      if (!closed && chunks.some((chunk) => !chunk.tried && active.get(chunk.id)?.latest !== chunk.seq)) {
        void compressPast();
      }
    }
  }

  function append(command, text) {
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(offset + CHUNK_CHARS, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const data = Buffer.from(text.slice(offset, end));
      const chunk = { id: command.id, seq: ++sequence, data, size: data.length };
      chunks.push(chunk);
      command.latest = chunk.seq;
      bytes += data.length;
      offset = end;
      trim();
    }
    void compressPast();
  }

  return {
    accept(method, { item, itemId, delta, turnId, turn } = {}) {
      if (closed) return;
      if (method === 'turn/completed') {
        for (const [id, command] of active) {
          if (command.turnId === (turn?.id || turnId)) active.delete(id);
        }
        void compressPast();
        return;
      }
      if (method === 'item/commandExecution/outputDelta' && itemId && typeof delta === 'string') {
        if (!active.has(itemId)) active.set(itemId, { id: itemId, turnId });
        const command = active.get(itemId);
        command.streamed = true;
        append(command, delta);
        return;
      }
      if (item?.type !== 'commandExecution' || !item.id) return;
      if (method === 'item/started') {
        const command = { id: item.id, turnId, label: String(item.command ?? '').slice(0, 2048) };
        active.set(item.id, command);
        append(command, `\n$ ${command.label}\n`);
      } else if (method === 'item/completed') {
        const command = active.get(item.id) || { id: item.id };
        active.delete(item.id);
        const result = item.aggregatedOutput ?? item.output ?? item.text;
        if (!command.streamed && typeof result === 'string') append(command, result);
        append(command, `\n[${item.status || 'finished'}${item.exitCode == null ? '' : `, exit ${item.exitCode}`}]\n`);
      }
    },
    async read({ after, before } = {}) {
      const forward = after !== undefined;
      const candidates = forward
        ? chunks.filter((chunk) => chunk.seq > after)
        : chunks.filter((chunk) => before === undefined || chunk.seq < before).reverse();
      const page = [];
      let size = 0;
      for (const chunk of candidates) {
        if (size + chunk.size > PAGE_BYTES) break;
        page.push({ ...chunk });
        size += chunk.size;
      }
      if (!forward) page.reverse();
      const older = page.length
        ? chunks.some((chunk) => chunk.seq < page[0].seq)
        : forward
          ? chunks.some((chunk) => chunk.seq <= after)
          : before !== undefined
            ? chunks.some((chunk) => chunk.seq < before)
            : chunks.length > 0;
      return {
        dropped,
        running: [...active.values()].map(({ label }) => label || 'Command'),
        older,
        more: forward && candidates.length > page.length,
        chunks: await Promise.all(page.map(async ({ seq, packed, data }) => ({
          seq, text: (packed ? await decompress(data) : data).toString(),
        }))),
      };
    },
    close() {
      closed = true;
      active.clear();
      chunks.length = 0;
      bytes = 0;
    },
  };
}
