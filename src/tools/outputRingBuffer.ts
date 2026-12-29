import { selectRamProfile } from "../core/ramProfile";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const defaultLines = selectRamProfile().domLogLines;

/** A UTF-8 suffix. A final LF closes a line without adding a phantom empty one.
 * The caller owns the full log (for example a file on disk). */
export class OutputRingBuffer {
  private readonly data: Uint8Array;
  private start = 0;
  private size = 0;
  private bytes = 0;
  private breaks = 0;
  private retainedBreaks = 0;
  private endsInLf = false;
  private pending = "";

  constructor(
    private readonly maxLines: number = defaultLines,
    maxBytes = 64 * 1024,
    readonly readFullLog?: () => Promise<string>,
  ) {
    if (
      !Number.isSafeInteger(maxLines) ||
      !Number.isSafeInteger(maxBytes) ||
      maxLines < 1 ||
      maxBytes < 1
    )
      throw new RangeError("Invalid log limits");
    this.data = new Uint8Array(maxBytes);
  }

  private discard() {
    if (this.data[this.start] === 10) this.retainedBreaks--;
    this.start = (this.start + 1) % this.data.length;
    this.size--;
  }

  append(chunk: string) {
    if (!chunk) return;
    const text = this.pending + chunk;
    this.pending = "";
    // Limit temporary allocations even for one huge line. Preserve split surrogate pairs.
    for (let i = 0; i < text.length;) {
      let end = Math.min(text.length, i + 16384);
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        if (end === text.length) this.pending = text[end - 1]!;
        end--;
      }
      if (end === i) break;
      const part = encoder.encode(text.slice(i, end));
      this.bytes += part.length;
      for (const byte of part) {
        if (this.size === this.data.length) this.discard();
        this.data[(this.start + this.size) % this.data.length] = byte;
        this.size++;
        this.endsInLf = byte === 10;
        if (this.endsInLf) {
          this.breaks++;
          this.retainedBreaks++;
        }
        if (this.retainedBreaks + Number(!this.endsInLf) > this.maxLines) {
          while (this.data[this.start] !== 10) this.discard();
          this.discard();
        }
      }
      i = end;
    }
    while (this.size && (this.data[this.start]! & 0xc0) === 0x80) this.discard();
  }

  snapshot(): { text: string; totalLines: number; totalBytes: number; truncated: boolean } {
    const tail = new Uint8Array(this.size);
    const first = this.data.subarray(this.start, this.start + this.size);
    tail.set(first);
    tail.set(this.data.subarray(0, this.size - first.length), first.length);
    const totalBytes = this.bytes + (this.pending ? 3 : 0);
    const totalLines = this.breaks + Number(totalBytes > 0 && (!this.endsInLf || !!this.pending));
    if (this.pending) {
      const preview = new OutputRingBuffer(this.maxLines, this.data.length);
      preview.append(decoder.decode(tail) + "\ufffd");
      return {
        ...preview.snapshot(),
        totalBytes,
        totalLines,
        truncated: totalBytes > this.data.length || totalLines > this.maxLines,
      };
    }
    return {
      text: decoder.decode(tail),
      totalBytes,
      totalLines,
      truncated: this.size < totalBytes,
    };
  }
}
