import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { config } from '../../../src/config/index.js';
import { waitFor } from './gossip-rig.js';

/**
 * The real SIP edge and its simulated trunk as separate processes, behind a small TLS front with a
 * certificate made for the run (docs/gossip.md §9): what the two on-demand suites share. Files run
 * beside each other, so each brings ports and an RTP range of its own, and sets the server's
 * environment itself, before anything is imported.
 */

const EDGE_BIN = process.env['GOSSIP_EDGE_BIN'] ?? '';
const TRUNK_BIN = process.env['GOSSIP_SIMTRUNK_BIN'] ?? '';

/** Whether both programs are here; says so when not. */
export function realEdgePresent(suite: string): boolean {
  const present = [EDGE_BIN, TRUNK_BIN].every((bin) => bin !== '' && existsSync(bin));
  if (!present) console.warn(`${suite}: skipped, GOSSIP_EDGE_BIN and GOSSIP_SIMTRUNK_BIN must both name a binary`);
  return present;
}

export interface RealEdgeOptions {
  ports: { control: number; ops: number; sip: number; trunkSip: number; hook: number; tls: number; app: number };
  rtpPorts: string;
  /** `ALLOWED_URL_PREFIXES` of our account, given the public host. */
  allowedPrefixes: (publicHost: string) => string;
  /** More of the edge's own environment. */
  env?: Record<string, string>;
  /** Called with each connection through the front: the edge's side, and ours. */
  onSocket?: (socket: net.Socket, back: net.Socket) => void;
}

export class RealEdge {
  edge: ChildProcess | undefined;
  #trunk: ChildProcess | undefined;
  #front: tls.Server | undefined;
  #dir = '';
  readonly #logs: string[] = [];
  /** What the front has open: closed before the server stops, which waits for a kept-alive one. */
  readonly #fronted = new Set<net.Socket>();

  constructor(private readonly options: RealEdgeOptions) {}

  /** The programs' last words, for a failure. */
  readonly tail = (): string => this.#logs.slice(-20).join('');

  /** The TLS front and the simulated trunk, for the whole file. */
  async open(): Promise<void> {
    const { ports } = this.options;
    this.#dir = mkdtempSync(join(tmpdir(), 'gossip-real-edge-'));
    mkdirSync(join(this.#dir, 'spool'), { mode: 0o700 });
    const [key, cert] = [join(this.#dir, 'key.pem'), join(this.#dir, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe' });
    const front = tls.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => {
      const back = net.connect(ports.app, '127.0.0.1');
      this.options.onSocket?.(socket, back);
      socket.pipe(back).pipe(socket);
      this.#fronted.add(back);
      back.once('close', () => { this.#fronted.delete(back); });
      for (const [a, b] of [[socket, back], [back, socket]] as const) { a.on('error', () => b.destroy()); a.on('close', () => b.destroy()); }
    });
    this.#front = front;
    await new Promise<void>((resolve) => { front.listen(ports.tls, '127.0.0.1', resolve); });
    this.#trunk = this.#run('trunk', TRUNK_BIN, ['-ip', '127.0.0.2', '-port', String(ports.trunkSip), '-hook', `127.0.0.1:${ports.hook}`, '-target', `127.0.0.1:${ports.sip}`], {});
    await waitFor('the trunk ready', () => answers(`http://127.0.0.1:${ports.hook}/calls`), 10_000, this.tail);
  }

  async close(): Promise<void> {
    await stop(this.#trunk);
    this.#front?.close();
    if (this.#dir) rmSync(this.#dir, { recursive: true, force: true });
  }

  async startEdge(over: Record<string, string> = {}): Promise<void> {
    const { ports, rtpPorts, allowedPrefixes, env } = this.options;
    const { gossip } = config.telephony;
    const consumer = 'GOSSIP_CONSUMER_AGENCY_TEST_';
    const edge = this.#run('edge', EDGE_BIN, [], {
      GOSSIP_EXTERNAL_IP: '127.0.0.1', GOSSIP_BIND_IP: '127.0.0.1',
      GOSSIP_ALLOW_PRIVATE_EXTERNAL_IP: 'true', GOSSIP_ALLOW_PRIVATE_TRUNK_HOSTS: 'true', GOSSIP_ALLOW_LOOPBACK_CONSUMER_HOSTS: 'true',
      GOSSIP_SIP_UDP_PORT: String(ports.sip), GOSSIP_SIP_TCP_PORT: String(ports.sip), GOSSIP_RTP_PORTS: rtpPorts,
      GOSSIP_CONTROL_ADDR: `127.0.0.1:${ports.control}`, GOSSIP_OPS_ADDR: `127.0.0.1:${ports.ops}`,
      GOSSIP_ADMIN_TOKEN: 'gossip-e2e-admin-token-0123456789abcdef', GOSSIP_GLOBAL_CHANNELS: '10',
      GOSSIP_SPOOL_DIR: join(this.#dir, 'spool'), GOSSIP_CONSUMER_CA_FILE: join(this.#dir, 'cert.pem'), GOSSIP_CONSUMERS: 'agency-test',
      [`${consumer}TOKENS`]: gossip.token,
      [`${consumer}CALLBACK_SECRETS`]: gossip.callbackSecrets.join(','),
      [`${consumer}CALLBACK_URL`]: `${gossip.webhookBaseUrl}/events`,
      [`${consumer}ALLOWED_URL_PREFIXES`]: allowedPrefixes(`127.0.0.1:${ports.tls}`),
      [`${consumer}RESERVED_CHANNELS`]: '0', [`${consumer}MAX_CHANNELS`]: '5', [`${consumer}CPS`]: '10',
      AWS_EC2_METADATA_DISABLED: 'true',
      ...env, ...over,
    });
    this.edge = edge;
    await waitFor('the edge ready', async () => {
      if (edge.exitCode !== null) throw new Error(`the edge exited: ${this.tail()}`);
      return answers(`http://127.0.0.1:${ports.ops}/readyz`);
    }, 20_000, this.tail);
  }

  stopEdge(): Promise<void> { return stop(this.edge); }

  /**
   * Stop our server. The edge's last callback may still be on its way: an answer sent once the
   * server is closing leaves its connection open for the whole keep-alive time.
   */
  async stopServer(server: { stop(): Promise<unknown> } | undefined): Promise<void> {
    const timer = setInterval(() => { for (const s of this.#fronted) s.destroy(); }, 1_000);
    try { await server?.stop(); } finally { clearInterval(timer); }
  }

  /** Start one of the two programs with only the env given, its output kept for a failure. */
  #run(name: string, bin: string, args: string[], env: Record<string, string>): ChildProcess {
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    // A hook that times out must not leave it holding its ports.
    process.once('exit', () => { child.kill('SIGKILL'); });
    for (const stream of [child.stdout, child.stderr]) stream!.on('data', (d: Buffer) => { this.#logs.push(`${name}: ${d.toString()}`); });
    return child;
  }
}

const answers = (url: string): Promise<boolean> => fetch(url).then((r) => r.ok, () => false);

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await gone;
}
