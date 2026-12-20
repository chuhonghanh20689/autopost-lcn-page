import https from 'node:https';
import fs from 'node:fs';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { config } from './config';

function getProxyAgent(): HttpsProxyAgent<string> | undefined {
  if (!config.usProxyEnabled) return undefined;
  const host = config.usProxyHost;
  const port = config.usProxyPort;
  const username = config.usProxyUsername;
  const password = config.usProxyPassword;
  if (!host || !port || !username || !password) {
    throw new Error('US proxy đang bật nhưng thiếu US_PROXY_HOST/PORT/USERNAME/PASSWORD trong .env.');
  }
  const protocol = config.usProxyProtocol.toLowerCase() === 'https' ? 'https:' : 'http:';
  const proxyUrl = new URL(`${protocol}//${host}:${port}`);
  proxyUrl.username = username;
  proxyUrl.password = password;
  return new HttpsProxyAgent(proxyUrl);
}

export type ProxyResponse = { statusCode: number; headers: https.IncomingHttpHeaders; body: Buffer };

export function youtubeProxyRequest(
  url: string,
  options: { method: string; headers?: Record<string, string>; body?: Buffer | string; filePath?: string },
): Promise<ProxyResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = https.request(target, {
      method: options.method,
      headers: options.headers,
      agent: getProxyAgent(),
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      response.on('end', () => resolve({
        statusCode: response.statusCode || 0,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    if (options.filePath) {
      const stream = fs.createReadStream(options.filePath);
      stream.on('error', reject);
      stream.pipe(req);
    } else {
      if (options.body !== undefined) req.write(options.body);
      req.end();
    }
  });
}
