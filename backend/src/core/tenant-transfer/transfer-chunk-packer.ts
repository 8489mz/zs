/** Table chunk packing split from tenant-package (file-size cap). */

export class TableChunkPacker {
  private currentRows: string[] = [];
  private currentJsonBytes = 2; // '[' + ']'
  private readonly maxChunkBytes: number;

  constructor(
    private readonly tableName: string,
    maxChunkBytes: number = 4 * 1024 * 1024,
    private readonly onLine: (line: string) => void,
  ) {
    this.maxChunkBytes = Math.max(2, Math.floor(maxChunkBytes));
  }

  push(rowJson: string): void {
    const rowBytes = Buffer.byteLength(rowJson, 'utf8');
    const separatorBytes = this.currentRows.length > 0 ? 1 : 0;
    if (this.currentRows.length > 0 && this.currentJsonBytes + separatorBytes + rowBytes > this.maxChunkBytes) {
      this.flush();
    }
    this.currentRows.push(rowJson);
    this.currentJsonBytes += (this.currentRows.length > 1 ? 1 : 0) + rowBytes;
    if (this.currentJsonBytes >= this.maxChunkBytes) {
      this.flush();
    }
  }

  flush(): void {
    if (this.currentRows.length === 0) return;
    this.onLine(`${this.tableName}\t[${this.currentRows.join(',')}]`);
    this.currentRows = [];
    this.currentJsonBytes = 2;
  }
}

export function packTableJsonRows(
  tableName: string,
  rowJsons: Iterable<string>,
  maxChunkBytes: number = 4 * 1024 * 1024,
): string[] {
  const lines: string[] = [];
  const packer = new TableChunkPacker(tableName, maxChunkBytes, (line) => lines.push(line));
  for (const rowJson of rowJsons) packer.push(rowJson);
  packer.flush();
  return lines;
}
