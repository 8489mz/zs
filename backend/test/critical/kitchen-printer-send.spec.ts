/*
 * The raw network kitchen printer send, against a local TCP server: the whole
 * ticket arrives and the connection ends cleanly even when the printer talks
 * back and reads slowly, the timeout stays, and every matched printer gets the
 * full ticket (items that match no printer included).
 */
import { strict as assert } from 'node:assert';
import * as net from 'node:net';
import { KitchenPrintersService } from '../../src/modules/sales/services/kitchen-printers.service';

function printerRows(rows: Array<Record<string, unknown>>) {
  const chain: any = { selectAll: () => chain, where: () => chain, orderBy: () => chain, execute: async () => rows };
  return { selectFrom: () => chain } as any;
}

async function fakePrinter() {
  const received: Buffer[] = [];
  const errors: string[] = [];
  let ended: () => void = () => {};
  const closed = new Promise<void>((resolve) => (ended = resolve));
  const server = net.createServer((socket) => {
    // Printers send status bytes back and drain their buffer slowly.
    socket.write('status');
    socket.pause();
    setTimeout(() => socket.resume(), 150);
    socket.on('data', (chunk) => received.push(chunk));
    socket.on('error', (error) => errors.push(error.message));
    socket.on('close', () => ended());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    errors,
    text: async () => {
      await closed;
      return Buffer.concat(received).toString('utf8');
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function main(): Promise<void> {
  process.env.APP_MODE = 'SELF_CONTAINED';
  const grill = await fakePrinter();
  const bar = await fakePrinter();
  try {
    const rows = [grill, bar].map((printer, index) => ({
      id: index + 1,
      name: index ? 'Bar' : 'Grill',
      station_code: index ? 'bar' : 'grill',
      ip_address: '127.0.0.1',
      port: printer.port,
      category_ids: '[]',
      branch_id: null,
    }));
    const service = new KitchenPrintersService(printerRows(rows));
    const items = Array.from({ length: 4000 }, (_, i) => ({ name: `item-${i}`, qty: 1, notes: 'x'.repeat(200) }));
    items.push({ name: 'no-station-dessert', qty: 1, notes: '' });
    const results = await service.printTicketForSale('t1', { id: 1, docNo: 'S-LAST', items }, ['grill', 'beverages']);
    assert.deepEqual(
      results.map((r) => r.ok),
      [true, true],
      JSON.stringify(results),
    );
    for (const printer of [grill, bar]) {
      const text = await printer.text();
      assert.ok(text.includes('no-station-dessert'), 'the last item arrives on every matched printer');
      assert.ok(text.endsWith('--------------------------------\n\n'), 'the ticket tail is not cut');
      assert.deepEqual(printer.errors, [], 'the connection is closed cleanly, not reset');
    }
  } finally {
    await grill.close();
    await bar.close();
  }

  // A printer that does not answer still ends in a failure within the timeout.
  const silent = new KitchenPrintersService(
    printerRows([
      { id: 9, name: 'Off', station_code: 'grill', ip_address: '192.0.2.1', port: 9100, category_ids: '[]' },
    ]),
  );
  const started = Date.now();
  const [result] = await silent.printTicketForSale('t1', { id: 2, items: [{ name: 'a', qty: 1 }] }, ['grill']);
  assert.equal(result.ok, false);
  assert.ok(Date.now() - started < 6000, 'bounded by the printer timeout');
  console.log('kitchen-printer-send.spec: OK');
}

void main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
