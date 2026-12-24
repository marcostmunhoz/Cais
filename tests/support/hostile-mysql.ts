/**
 * A fake MySQL server on 127.0.0.1 that may behave badly: it says what the test tells it to during the login and
 * records every packet the client sends, in clear or inside TLS. No Docker.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import tls from 'node:tls';

export const testPem = (name: string): string => readFileSync(join(__dirname, 'tls', name), 'utf8');

export type Certificate = 'ip-127' | 'ip-other' | 'dns-localhost' | 'rotated';

/** What the server sends after the client's login packet, one item per turn; after each it waits for an answer. */
export type Step =
  | { switchTo: string }
  | { more: Buffer }
  | { ok: true }
  | { error: number; message: string };

export interface ServerError {
  error: number;
  message: string;
}

export interface HostileOptions {
  /** The method the greeting advertises. */
  plugin?: string;
  /** Certificate of the TLS side; absent: the greeting does not offer TLS. */
  cert?: Certificate;
  steps?: Step[];
  /** A packet in clear right behind the greeting, ahead of the TLS handshake: an OK, or an error. */
  injectAfterGreeting?: boolean | ServerError;
  /** An error in clear instead of the greeting, as a server refusing the connection sends. */
  greetingError?: ServerError;
}

export interface Packet {
  secure: boolean;
  data: Buffer;
}

export interface Login {
  user: string;
  token: Buffer;
  plugin: string;
}

export interface HostileServer {
  port: number;
  /** Every packet received, in order. */
  packets: Packet[];
  /** Every byte received before TLS, parsed into packets or not. */
  clearBytes(): number;
  /** The 20-byte challenge of the greeting and of every switch. */
  scramble: Buffer;
  /** Resolves when the client has gone (or after a short wait). */
  settled(): Promise<void>;
  close(): Promise<void>;
}

const CAPABILITIES =
  0x1 | 0x2 | 0x4 | 0x8 | 0x200 | 0x2000 | 0x8000 | 0x80000 | 0x200000; // long password .. plugin auth lenenc data
const SSL = 0x800;

function frame(sequence: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = sequence;
  return Buffer.concat([header, payload]);
}

const okPacket = Buffer.from([0, 0, 0, 2, 0, 0, 0]);

function errorPacket({ error, message }: ServerError): Buffer {
  const head = Buffer.from([0xff, 0, 0, ...Buffer.from('#28000')]);
  head.writeUInt16LE(error, 1);
  return Buffer.concat([head, Buffer.from(message)]);
}

/** The fields of a HandshakeResponse41. */
export function parseLogin(data: Buffer): Login {
  let at = 32;
  const userEnd = data.indexOf(0, at);
  const user = data.toString('utf8', at, userEnd);
  at = userEnd + 1;
  const length = data[at]!;
  const token = data.subarray(at + 1, at + 1 + length);
  at += 1 + length;
  // without a default database the plugin name follows the token
  const plugin = data.toString('utf8', at, data.indexOf(0, at));
  return { user, token, plugin };
}

export async function hostileMysql(options: HostileOptions): Promise<HostileServer> {
  const scramble = Buffer.from(randomBytes(20).map((b) => (b % 94) + 33));
  const packets: Packet[] = [];
  let clear = 0;
  const sockets = new Set<net.Socket>();
  let gone: () => void;
  const clientGone = new Promise<void>((resolve) => (gone = resolve));

  const greeting = (): Buffer => {
    const capabilities = CAPABILITIES | (options.cert ? SSL : 0);
    const head = Buffer.from([10, ...Buffer.from('8.4.0-hostile\0'), 1, 0, 0, 0]);
    const tail = Buffer.alloc(18);
    tail.writeUInt16LE(capabilities & 0xffff, 0);
    tail[2] = 255; // utf8mb4
    tail.writeUInt16LE(2, 3); // autocommit
    tail.writeUInt16LE(capabilities >>> 16, 5);
    tail[7] = 21;
    return Buffer.concat([
      head,
      scramble.subarray(0, 8),
      Buffer.from([0]),
      tail,
      scramble.subarray(8),
      Buffer.from([0]),
      Buffer.from(`${options.plugin ?? 'caching_sha2_password'}\0`),
    ]);
  };

  const server = net.createServer((raw) => {
    sockets.add(raw);
    raw.on('error', () => {});
    const steps = [...(options.steps ?? [{ ok: true } as Step])];
    let stream: Duplex = raw;
    /** Once TLS starts, the bytes go through here, so none read along with the SSLRequest are lost. */
    let wire: Duplex | undefined;
    let secure = false;
    let buffer = Buffer.alloc(0);
    let sequence = 0;
    let loggedIn = false;

    const send = (payload: Buffer): void => {
      stream.write(frame(++sequence, payload));
    };
    const next = (): void => {
      const step = steps.shift();
      if (!step) return;
      if ('switchTo' in step) send(Buffer.concat([Buffer.from([0xfe]), Buffer.from(`${step.switchTo}\0`), scramble, Buffer.from([0])]));
      else if ('more' in step) send(Buffer.concat([Buffer.from([1]), step.more]));
      else if ('ok' in step) {
        loggedIn = true;
        send(okPacket);
      } else {
        send(errorPacket(step));
      }
    };

    const onPacket = (data: Buffer): void => {
      packets.push({ secure, data });
      if (options.cert && !secure && data.length === 32) {
        // the SSLRequest: everything from here on is the TLS handshake
        secure = true;
        wire = new Duplex({
          read() {},
          write(chunk, _encoding, callback) {
            raw.write(chunk, callback);
          },
        });
        const upgraded = new tls.TLSSocket(wire as net.Socket, {
          isServer: true,
          key: testPem(`${options.cert}.key`),
          cert: testPem(`${options.cert}.pem`),
        });
        upgraded.on('error', () => {});
        upgraded.on('data', receive);
        upgraded.on('end', () => gone());
        stream = upgraded;
        if (buffer.length > 0) wire.push(buffer);
        buffer = Buffer.alloc(0);
        return;
      }
      if (!loggedIn) next();
    };

    function receive(chunk: Buffer): void {
      buffer = Buffer.concat([buffer, chunk]);
      const phase = secure;
      while (phase === secure && buffer.length >= 4 && buffer.length >= 4 + buffer.readUIntLE(0, 3)) {
        const length = buffer.readUIntLE(0, 3);
        sequence = buffer[3]!;
        const data = Buffer.from(buffer.subarray(4, 4 + length));
        buffer = buffer.subarray(4 + length);
        onPacket(data);
      }
    }

    raw.on('data', (chunk) => {
      if (wire) return void wire.push(chunk);
      clear += chunk.length;
      receive(chunk);
    });
    raw.on('end', () => {
      wire?.push(null);
      gone();
      raw.end();
    });
    raw.on('close', () => gone());
    if (options.greetingError) return void raw.write(frame(0, errorPacket(options.greetingError)));
    const hello = frame(0, greeting());
    const injected = options.injectAfterGreeting;
    raw.write(injected ? Buffer.concat([hello, frame(2, injected === true ? okPacket : errorPacket(injected))]) : hello);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    packets,
    scramble,
    clearBytes: () => clear,
    settled: () => Promise.race([clientGone, new Promise<void>((resolve) => setTimeout(resolve, 500))]),
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
