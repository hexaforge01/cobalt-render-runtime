import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createServer, request as requestLocal } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createYoutubeService } from './youtube.mjs';

export async function configureEnvironment(env, keyFile = '/tmp/eclipse-cobalt-keys.json') {
  const key = env.COBALT_API_KEY;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(key ?? '')) {
    throw new Error('Set COBALT_API_KEY to the UUIDv4 from your generated private configuration.');
  }
  let publicURL;
  try {
    publicURL = new URL(env.RENDER_EXTERNAL_URL || env.API_URL);
  } catch {
    throw new Error('Render must supply RENDER_EXTERNAL_URL, or set API_URL to the public HTTPS service origin.');
  }
  if (publicURL.protocol !== 'https:' || publicURL.username || publicURL.password ||
      publicURL.pathname !== '/' || publicURL.search || publicURL.hash) {
    throw new Error('The public extractor URL must be an HTTPS origin without credentials, path, or query.');
  }
  const port = Number(env.PORT || env.API_PORT || '10000');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('PORT must be an integer from 1024 to 65535.');
  }

  const temporaryFile = `${keyFile}.${randomUUID()}`;
  await writeFile(temporaryFile, JSON.stringify({
    [key]: {
      name: 'eclipse-download-bot',
      limit: 20,
      allowedServices: ['instagram', 'youtube', 'tiktok', 'pinterest'],
    },
  }), { mode: 0o600, flag: 'wx' });
  await rename(temporaryFile, keyFile);

  env.API_URL = `${publicURL.origin}/`;
  env.API_PORT = String(port);
  env.API_LISTEN_ADDRESS = '0.0.0.0';
  env.API_AUTH_REQUIRED = '1';
  env.API_KEY_URL = pathToFileURL(keyFile).href;
  env.TUNNEL_LIFESPAN = '300';
  env.DURATION_LIMIT ||= '1200';
  env.RATELIMIT_WINDOW = '60';
  env.RATELIMIT_MAX = '20';
  env.TUNNEL_RATELIMIT_WINDOW = '60';
  env.TUNNEL_RATELIMIT_MAX = '60';
  delete env.COBALT_API_KEY;
}

async function start() {
  const apiKey = Buffer.from(`Api-Key ${process.env.COBALT_API_KEY}`);
  await configureEnvironment(process.env);
  const publicPort = Number(process.env.API_PORT);
  const cobaltPort = publicPort === 9000 ? 9001 : 9000;
  process.env.API_PORT = String(cobaltPort);
  process.env.API_LISTEN_ADDRESS = '127.0.0.1';
  const youtube = await createYoutubeService(Number(process.env.DURATION_LIMIT));
  const server = createServer(async (req, res) => {
    try {
      if (req.url.startsWith('/youtube/media/')) return await youtube.serve(req, res);
      let body;
      if (req.method === 'POST' && req.url === '/') {
        const supplied = Buffer.from(req.headers.authorization || '');
        if (supplied.length === apiKey.length && timingSafeEqual(supplied, apiKey)) {
          const chunks = [];
          let total = 0;
          for await (const chunk of req) {
            total += chunk.length;
            if (total > 65536) { res.writeHead(413).end(); return; }
            chunks.push(chunk);
          }
          body = Buffer.concat(chunks);
          let data;
          try { data = JSON.parse(body.toString()); } catch { /* Cobalt validates other requests. */ }
          const id = typeof data?.url === 'string' && data.url.match(/^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/)?.[1];
          if (id && (data.downloadMode ?? 'auto') === 'auto') {
            const result = await youtube.resolve(id, data.videoQuality);
            res.writeHead(result.http, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(result.data));
            return;
          }
        }
      }
      const upstream = requestLocal({ hostname: '127.0.0.1', port: cobaltPort,
        method: req.method, path: req.url, headers: req.headers }, response => {
        res.writeHead(response.statusCode, response.headers);
        response.on('error', () => res.destroy());
        response.pipe(res);
      });
      res.on('close', () => upstream.destroy());
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      if (body !== undefined) upstream.end(body);
      else req.pipe(upstream);
    } catch {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    }
  });
  const child = spawn(process.execPath, ['src/cobalt'], {
    cwd: '/app',
    env: process.env,
    stdio: 'inherit',
  });
  server.listen(publicPort, '0.0.0.0');
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => child.kill(signal));
  }
  child.on('error', () => {
    console.error('Could not start Cobalt. Check the pinned image and /app/src/cobalt entrypoint.');
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    process.exitCode = code ?? (signal === 'SIGTERM' ? 0 : 1);
    server.close();
    server.closeAllConnections();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
