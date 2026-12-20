import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { LABEL } from './domain.ts';
import { pause } from './requests.ts';

export interface WebhookConfig {
  port: number;
  path: string;
  secretFile: string;
}

export interface Receiver {
  listening(): void;
  // A call with a valid signature arrived. `labelled`: it says this repository's label was added.
  called(labelled: boolean): void;
  // The listener is down. It is tried again; polling does its work meanwhile.
  failed(error: unknown): void;
  refused(status: number): void;
}

// GitHub allows more, but a label call is a few tens of kilobytes. A larger one is left to polling.
export const MAX_BODY_BYTES = 1024 * 1024;
const MIN_SECRET_CHARACTERS = 32;

// The address is public while a tunnel points at it, so a call proves nothing beyond its signature
// and carries nothing into the station: it can only make the station look at GitHub sooner.
export class Webhook {
  readonly #config: WebhookConfig;
  readonly #repository: string;

  constructor(config: WebhookConfig, repository: string) {
    this.#config = config;
    this.#repository = repository;
  }

  async serve(receiver: Receiver, signal: AbortSignal, retrySeconds: number): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.#listen(readSecret(this.#config.secretFile), receiver, signal);
      } catch (error) {
        receiver.failed(error);
      }
      await pause(retrySeconds * 1000, signal);
    }
  }

  #listen(secret: string, receiver: Receiver, signal: AbortSignal): Promise<void> {
    const server = createServer(
      // Slow callers are cut off, so they cannot hold every connection.
      { headersTimeout: 5000, requestTimeout: 10_000, connectionsCheckingInterval: 1000 },
      (request, response) => {
        void this.#answer(request, secret, receiver)
          .catch(() => 400)
          .then((status) => {
            if (status !== 202) receiver.refused(status);
            // What is left of a refused body is not read.
            response.on('finish', () => request.destroy());
            response.writeHead(status, { connection: 'close' }).end();
          });
      },
    );
    server.maxConnections = 50;
    return new Promise((resolve, reject) => {
      const close = () => {
        server.close(() => resolve());
        server.closeAllConnections();
      };
      server.once('error', (error) => {
        signal.removeEventListener('abort', close);
        server.close();
        reject(error);
      });
      server.listen(this.#config.port, '127.0.0.1', () => receiver.listening());
      signal.addEventListener('abort', close, { once: true });
    });
  }

  async #answer(request: IncomingMessage, secret: string, receiver: Receiver): Promise<number> {
    if (request.url !== this.#config.path) return 404;
    if (request.method !== 'POST') return 405;
    const signature = /^sha256=([0-9a-f]{64})$/.exec(
      String(request.headers['x-hub-signature-256'] ?? ''),
    )?.[1];
    if (!signature) return 401;
    if (Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return 413;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) return 413;
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);
    const expected = createHmac('sha256', secret).update(body).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return 401;
    receiver.called(this.#saysLabelled(JSON.parse(body.toString('utf8'))));
    return 202;
  }

  #saysLabelled(payload: unknown): boolean {
    const call = payload as {
      action?: unknown;
      label?: { name?: unknown };
      pull_request?: unknown;
      repository?: { full_name?: unknown };
    } | null;
    return (
      call?.action === 'labeled' &&
      Boolean(call.pull_request) &&
      call.label?.name === LABEL &&
      String(call.repository?.full_name).toLowerCase() === this.#repository.toLowerCase()
    );
  }
}

// Read from a file that only the station's user can read, so the secret is in no command line,
// environment or log.
export function readSecret(path: string): string {
  if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error('the webhook secret file must be readable by its owner only (chmod 600)');
  }
  const secret = readFileSync(path, 'utf8').trim();
  if (secret.length < MIN_SECRET_CHARACTERS) {
    throw new Error(`the webhook secret must have at least ${MIN_SECRET_CHARACTERS} characters`);
  }
  return secret;
}
