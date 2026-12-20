import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { pause } from '../requests.ts';

export interface BoardConfig {
  port: number;
}

export interface BoardReceiver {
  listening(): void;
  failed(error: unknown): void;
}

const asset = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');

// The page loads nothing from elsewhere and sends nothing anywhere but this board's own data.
const HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

// Read-only: it answers GET and HEAD for its four paths and nothing else. It listens on
// 127.0.0.1 only; `tailscale serve` is what brings it to the tailnet.
export class BoardServer {
  readonly #config: BoardConfig;
  readonly #read: () => Promise<unknown>;

  constructor(config: BoardConfig, read: () => Promise<unknown>) {
    this.#config = config;
    this.#read = read;
  }

  // The page's files are read on each start, inside the retry, so a missing file only keeps the
  // board down.
  #files(): Record<string, { type: string; body: string }> {
    return {
      '/': { type: 'text/html; charset=utf-8', body: asset('page.html') },
      '/board.css': { type: 'text/css; charset=utf-8', body: asset('page.css') },
      // The page's script is TypeScript like the rest; the browser gets it with its types erased.
      '/board.js': {
        type: 'text/javascript; charset=utf-8',
        body: stripTypeScriptTypes(asset('page.ts')),
      },
    };
  }

  async serve(receiver: BoardReceiver, signal: AbortSignal, retrySeconds: number): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.#listen(receiver, signal);
      } catch (error) {
        receiver.failed(error);
      }
      await pause(retrySeconds * 1000, signal);
    }
  }

  #listen(receiver: BoardReceiver, signal: AbortSignal): Promise<void> {
    const files = this.#files();
    const server = createServer(
      { headersTimeout: 5000, requestTimeout: 10_000, connectionsCheckingInterval: 1000 },
      (request, response) => {
        // What is left of a body is never read.
        response.on('finish', () => request.destroy());
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return end(response, 405, { allow: 'GET, HEAD' });
        }
        const path = (request.url ?? '').split('?')[0]!;
        if (path === '/board.json') {
          return void this.#read().then(
            (board) =>
              send(request.method === 'HEAD', response, {
                type: 'application/json; charset=utf-8',
                body: JSON.stringify(board),
              }),
            () => end(response, 500),
          );
        }
        const file = files[path];
        if (!file) return end(response, 404);
        send(request.method === 'HEAD', response, file);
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
}

function send(head: boolean, response: ServerResponse, file: { type: string; body: string }) {
  response.writeHead(200, { ...HEADERS, 'content-type': file.type });
  response.end(head ? undefined : file.body);
}

function end(response: ServerResponse, status: number, headers: Record<string, string> = {}) {
  response.writeHead(status, { ...HEADERS, ...headers, connection: 'close' }).end();
}
