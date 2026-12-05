import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const MiB = 1024 * 1024;
const maxFile = 80 * MiB;
const lifetime = 5 * 60_000;
const qualities = new Set(['360', '480', '720', '1080']);
const failure = (http, code) => ({ http, data: { status: 'error', error: { code } } });

async function download(id, quality, durationLimit, directory) {
  const output = join(directory, 'video.mp4');
  const height = `[height<=${quality}]`;
  const format = [
    `b[ext=mp4][vcodec^=avc]${height}`,
    `bv[ext=mp4][vcodec^=avc]${height}+ba[ext=m4a]`,
    `b[ext=mp4]${height}`, `bv[ext=mp4]${height}+ba[ext=m4a]`
  ].join('/');
  const args = ['--ignore-config', '--no-playlist', '--no-progress', '--no-warnings',
    '--cache-dir', join(tmpdir(), 'eclipse-youtube-player'), '--js-runtimes', 'node',
    '--socket-timeout', '10', '--retries', '1', '--extractor-retries', '0', '--fragment-retries', '1',
    '--abort-on-unavailable-fragments', '--concurrent-fragments', '3', '--max-filesize', '80M',
    '--match-filters', `!is_live & duration <= ${durationLimit}`,
    '--format', format, '--merge-output-format', 'mp4', '--output', 'video.%(ext)s',
    '--', `https://www.youtube.com/watch?v=${id}`];
  const child = spawn('/opt/youtube/bin/yt-dlp', args, {
    cwd: directory, detached: true, stdio: ['ignore', 'ignore', 'pipe']
  });
  let detail = '';
  child.stderr.on('data', chunk => { detail = (detail + chunk.toString()).slice(-4096); });
  const timer = setTimeout(() => {
    if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already stopped. */ } }
  }, 85_000);
  let status;
  try {
    status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
  } finally { clearTimeout(timer); }
  if (status !== 0) {
    const reasons = [
      [/certificate|CERTIFICATE_VERIFY_FAILED/i, 'tls'],
      [/HTTP Error (\d{3})/i, 'http'],
      [/timed? out|timeout/i, 'timeout'],
      [/requested format|formats? (?:is|are) not available/i, 'format'],
      [/not a bot|sign in/i, 'login'],
      [/proxy|connection (?:refused|reset|aborted)|remote end closed|network is unreachable|disconnected/i, 'connection'],
      [/failed to resolve|resolution|name or service not known/i, 'dns'],
      [/ffmpeg|ffprobe/i, 'mux'],
      [/javascript|challenge|runtime/i, 'player'],
      [/permission denied/i, 'filesystem']
    ];
    const category = reasons.find(([pattern]) => pattern.test(detail))?.[1] || (status === null ? 'deadline' : 'unknown');
    // Only emit diagnostic vocabulary; neither the input URL nor video metadata is logged.
    const allowed = new Set(('download downloaded downloading video data bytes webpage api page requested format formats ' +
      'error empty unable failed cannot unavailable available open read write file found no such directory permission ' +
      'certificate verify verification tls ssl http https forbidden unauthorized too many requests timed out timeout ' +
      'connection remote end closed without response reset by peer broken pipe refused aborted network unreachable ' +
      'proxy tunnel name service dns resolution temporarily unavailable server returned invalid argument signature ' +
      'extraction challenge runtime ffmpeg ffprobe supported javascript unsupported tls handshake EOF player ' +
      'status code sign in confirm bot geo blocked throttled media fragment segments').toLowerCase().split(' '));
    const words = detail.replace(/https?:\/\/\S+/gi, '').toLowerCase().match(/[a-z]+/g) || [];
    console.warn('YouTube download failed', category, detail.match(/HTTP Error (\d{3})/i)?.[1] || '', status,
      [...new Set(words.filter(word => allowed.has(word)))].slice(0,26).join(' '));
    if (/private|members.only|age.restricted|sign in|not a bot|not available in your country/i.test(detail)) {
      return { error: failure(400, 'error.api.youtube.access') };
    }
    if (/unavailable|removed|not available|not found/i.test(detail)) {
      return { error: failure(400, 'error.api.youtube.unavailable') };
    }
    return { error: failure(400, 'error.api.youtube.fetch') };
  }
  const size = (await stat(output).catch(() => null))?.size;
  if (!size || size > maxFile) return { error: failure(400, 'error.api.youtube.limits') };
  return { path: output, size };
}

export function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !(match[1] || match[2])) return null;
  const first = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const last = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first > last || first >= size) return null;
  return { start: first, end: last, partial: true };
}

export async function createYoutubeService(durationLimit, fetchFile = download, origin = process.env.API_URL) {
  const root = await mkdtemp(join(tmpdir(), 'eclipse-media-'));
  const files = new Map(), bySource = new Map(), pending = new Map();
  let reservations = [];
  async function forget(token, file) {
    files.delete(token);
    if (bySource.get(file.source) === file) bySource.delete(file.source);
    await rm(file.directory, { recursive: true, force: true });
  }
  async function sweep(now = Date.now()) {
    for (const [token, file] of files) if (file.expires <= now) await forget(token, file);
  }
  const timer = setInterval(() => sweep().catch(() => {}), 30_000);
  timer.unref();
  const result = file => ({ http: 200, data: { status: 'tunnel',
    url: new URL(`/youtube/media/${file.token}.mp4`, origin).href, sizeBytes: file.size } });
  return {
    async resolve(id, requestedQuality) {
      if (!/^[\w-]{11}$/.test(id)) return failure(400, 'error.api.youtube.unavailable');
      const quality = qualities.has(requestedQuality) ? requestedQuality : '720';
      const source = `${id}/${quality}`;
      const cached = bySource.get(source);
      if (cached?.expires > Date.now() + 30_000) return result(cached);
      if (pending.has(source)) return pending.get(source);
      reservations = reservations.filter(time => Date.now() - time < 60_000);
      if (pending.size || reservations.length >= 20) return failure(429, 'error.api.youtube.busy');
      reservations.push(Date.now());
      const task = (async () => {
        await sweep();
        const directory = await mkdtemp(join(root, 'job-'));
        let keep = false;
        try {
          const file = await fetchFile(id, quality, durationLimit, directory);
          if (file.error) return file.error;
          const used = [...files.values()].reduce((bytes, item) => bytes + item.size, 0);
          // Preserve the signed lifetime of files already returned to users.
          if (used + file.size > 192 * MiB || files.size >= 64) return failure(429, 'error.api.youtube.busy');
          const token = randomBytes(24).toString('hex');
          const entry = { ...file, id, token, source, directory, expires: Date.now() + lifetime };
          files.set(token, entry);
          bySource.set(source, entry);
          keep = true;
          return result(entry);
        } finally {
          if (!keep) await rm(directory, { recursive: true, force: true });
        }
      })();
      pending.set(source, task);
      try { return await task; } finally { pending.delete(source); }
    },
    async serve(req, res) {
      if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
      const token = /^\/youtube\/media\/([a-f0-9]{48})\.mp4$/.exec(req.url)?.[1];
      const file = files.get(token);
      if (!file || file.expires <= Date.now()) { res.writeHead(410).end(); return; }
      const range = parseRange(req.headers.range, file.size);
      if (!range) { res.writeHead(416, { 'Content-Range': `bytes */${file.size}` }).end(); return; }
      const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
        'Content-Length': range.end - range.start + 1, 'Cache-Control': 'private, no-store',
        'Content-Disposition': `inline; filename="youtube-${file.id}.mp4"` };
      if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${file.size}`;
      res.writeHead(range.partial ? 206 : 200, headers);
      if (req.method === 'HEAD') { res.end(); return; }
      await pipeline(createReadStream(file.path, { start: range.start, end: range.end }), res).catch(() => res.destroy());
    },
    async close() {
      clearInterval(timer);
      await rm(root, { recursive: true, force: true });
    }
  };
}
