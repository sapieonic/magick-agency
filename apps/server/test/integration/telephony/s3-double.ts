import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface S3Double {
  /** What each file holds, by `/<bucket>/<key>`. */
  files: Map<string, Buffer>;
  /** Every request: method, path, and whether it was signed (by header or in the query). */
  requests: Array<{ method: string; path: string; signed: 'header' | 'query' | null }>;
  /** Answer every DELETE with this status instead. */
  failDeletes: number | null;
  close(): Promise<void>;
}

/**
 * An object store on loopback (docs/gossip.md GS11): PUT, GET (with Range), HEAD and DELETE by path. Both
 * the server's S3 client and the real edge's find it through `AWS_ENDPOINT_URL_S3`. It notes a
 * signature and does not check it; it is not S3.
 */
export async function startS3Double(port = 0): Promise<S3Double> {
  const double: S3Double = {
    files: new Map(), requests: [], failDeletes: null,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://s3.test');
    const path = decodeURIComponent(url.pathname);
    const method = req.method ?? '';
    const signed = url.searchParams.has('X-Amz-Signature') ? 'query' : req.headers.authorization?.startsWith('AWS4-HMAC-SHA256') ? 'header' : null;
    double.requests.push({ method, path, signed });
    const body: Buffer[] = [];
    req.on('data', (d: Buffer) => body.push(d));
    req.on('end', () => {
      const file = double.files.get(path);
      if (!signed) return void res.writeHead(403).end();
      if (method === 'PUT') {
        double.files.set(path, unchunked(Buffer.concat(body), req.headers));
        return void res.writeHead(200, { etag: '"x"' }).end();
      }
      if (method === 'DELETE') {
        if (double.failDeletes !== null) return void res.writeHead(double.failDeletes).end();
        double.files.delete(path);
        return void res.writeHead(204).end();
      }
      if (!file) return void res.writeHead(404).end();
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const [from, to] = range ? [Number(range[1]), range[2] ? Number(range[2]) : file.length - 1] : [0, file.length - 1];
      const part = file.subarray(from, to + 1);
      res.writeHead(range ? 206 : 200, {
        'content-type': 'audio/wav', 'content-length': part.length, 'accept-ranges': 'bytes',
        ...(range ? { 'content-range': `bytes ${from}-${to}/${file.length}` } : {}),
      }).end(method === 'HEAD' ? undefined : part);
    });
  });
  await new Promise<void>((resolve) => { server.listen(port, '127.0.0.1', resolve); });
  (double as S3Double & { port: number }).port = (server.address() as AddressInfo).port;
  return double;
}

/** The body without its `aws-chunked` framing, when the client used it. */
function unchunked(body: Buffer, headers: http.IncomingHttpHeaders): Buffer {
  if (!String(headers['content-encoding'] ?? '').includes('aws-chunked')) return body;
  const parts: Buffer[] = [];
  for (let at = 0; ;) {
    const end = body.indexOf('\r\n', at);
    const size = Number.parseInt(body.toString('latin1', at, end), 16);
    if (end < 0 || !(size > 0)) return Buffer.concat(parts);
    parts.push(body.subarray(end + 2, end + 2 + size));
    at = end + 2 + size + 2;
  }
}
