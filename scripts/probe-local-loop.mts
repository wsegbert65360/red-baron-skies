import { LocalLoop } from '../src/net/local-loop.ts';

function wait(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

const log: string[] = [];
let peerEvents = 0;

const a = new LocalLoop({
  cellId: 'cell:38.5400:-93.5200',
  name: 'A',
  livery: 'tan',
  onPeers: (p) => {
    peerEvents += 1;
    log.push(`A peers=${p.length} ids=${p.map((x) => x.name).join(',')}`);
  },
  onStatus: (s, d) => log.push(`A status=${s} ${d}`),
});
a.start();
await wait(30);

const b = new LocalLoop({
  cellId: 'cell:38.5400:-93.5200',
  name: 'B',
  livery: 'olive',
  onPeers: (p) => {
    peerEvents += 1;
    log.push(`B peers=${p.length} ids=${p.map((x) => x.name).join(',')}`);
  },
  onStatus: (s, d) => log.push(`B status=${s} ${d}`),
});
b.start();
await wait(100);

console.log('LOG:\n' + log.join('\n'));
console.log('peerEvents', peerEvents);
console.log('A final', a.listPeers().map((p) => p.name));
console.log('B final', b.listPeers().map((p) => p.name));

const okDiscover = a.listPeers().some((p) => p.name === 'B')
  && b.listPeers().some((p) => p.name === 'A');
const okNoStorm = peerEvents <= 4;
console.log(okDiscover && okNoStorm ? 'PASS' : 'FAIL', { okDiscover, okNoStorm, peerEvents });

a.stop();
b.stop();
process.exit(okDiscover && okNoStorm ? 0 : 1);
