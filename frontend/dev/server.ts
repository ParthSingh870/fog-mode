import { createServer } from 'node:http';
import { createDemoHandler } from './demo';

if (process.env.FOGMODE_PROFILE?.trim().toLowerCase() === 'prod') {
  throw new Error('The local simulation is unavailable in production.');
}

const handle = await createDemoHandler();
createServer({ requestTimeout: 10_000 }, async (request, response) => {
  // Local test transport only. Vite proxies same-origin /api requests.
  if (request.headers.host !== '127.0.0.1:3002' ||
      (request.method === 'POST' && request.headers['content-type'] !== 'application/json')) {
    response.writeHead(403).end();
    return;
  }
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 8192) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const result = await handle({
      httpMethod: request.method,
      path: request.url,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    response.writeHead(result.statusCode, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    }).end(result.body);
  } catch {
    response.writeHead(500).end();
  }
}).listen(3002, '127.0.0.1', () => console.log('SIMULATED • local API on 127.0.0.1:3002'));
