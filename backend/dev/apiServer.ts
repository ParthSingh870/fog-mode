import { createServer } from 'node:http';
import { apiHandler, type ApiGatewayEventLike } from '../handlers/api';

const port = Number(process.env.PORT ?? 3001);

const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : null;
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);

  const queryStringParameters = Object.fromEntries(url.searchParams.entries());
  const event: ApiGatewayEventLike = {
    httpMethod: req.method ?? 'GET',
    path: url.pathname,
    queryStringParameters:
      Object.keys(queryStringParameters).length > 0 ? queryStringParameters : null,
    headers: Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v])
    ),
    body,
  };

  const result = await apiHandler(event);
  res.writeHead(result.statusCode, result.headers);
  res.end(result.body);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Fog Mode api:dev listening on http://127.0.0.1:${port}`);
});
