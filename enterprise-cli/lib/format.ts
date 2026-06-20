export function fmtUsdc(units: bigint): string {
  const s = (Number(units) / 1e6).toFixed(2);
  return `${s} USDC`;
}

export function fmtAddr(addr: string): string {
  if (!addr || addr === '0x0000000000000000000000000000000000000000') return '—';
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

export function printHeader(title: string): void {
  console.log('\n' + '═'.repeat(60));
  console.log(`  ${title}`);
  console.log('═'.repeat(60));
}

export function printSubheader(title: string): void {
  console.log('\n' + '─'.repeat(50));
  console.log(`  ${title}`);
  console.log('─'.repeat(50));
}

export function printKV(key: string, value: string): void {
  const padded = key.padEnd(28);
  console.log(`  ${padded} ${value}`);
}

export function printTx(hash: string): void {
  console.log(`  tx: ${hash}`);
}

export function printSuccess(msg: string): void {
  console.log(`  ✓ ${msg}`);
}

export function printWarn(msg: string): void {
  console.log(`  ⚠ ${msg}`);
}

export function printError(msg: string): void {
  console.log(`  ✗ ${msg}`);
}

export function printTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) => {
    const maxRow = Math.max(...rows.map(r => (r[i] || '').length));
    return Math.max(h.length, maxRow);
  });
  const fmtRow = (cells: string[]) => cells.map((c, i) => (c || '').padEnd(widths[i])).join('  ');
  console.log('  ' + fmtRow(headers));
  console.log('  ' + widths.map(w => '─'.repeat(w)).join('──'));
  for (const row of rows) {
    console.log('  ' + fmtRow(row));
  }
}
