/** A local stand-in for the one Cloud SQL Admin API call Cais makes (connectSettings). Never Google. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SqlAdminRequest {
  path: string;
  authorization: string;
}

export type SqlAdminAnswer =
  | { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> }
  /** Never answers. */
  | 'hang';

export function connectSettings(ca: string, extra: Record<string, unknown> = {}): SqlAdminAnswer {
  return { body: { kind: 'sql#connectSettings', serverCaCert: { cert: ca }, serverCaMode: 'GOOGLE_MANAGED_INTERNAL_CA', ...extra } };
}

export class FakeSqlAdmin {
  url = '';
  requests: SqlAdminRequest[] = [];
  answer: (request: SqlAdminRequest) => SqlAdminAnswer = () => ({ status: 404 });
  private server: http.Server | undefined;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const request = { path: req.url ?? '', authorization: req.headers.authorization ?? '' };
      this.requests.push(request);
      const answer = this.answer(request);
      if (answer === 'hang') return;
      res.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json', ...answer.headers });
      res.end(answer.raw ?? JSON.stringify(answer.body ?? { error: { message: 'made-up refusal naming a-secret-project' } }));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
}
