import { youtubeProxyRequest } from './proxy-http';

export async function getAccessToken(clientId: string, clientSecret: string, refreshToken: string, useUsProxy = false): Promise<string> {
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  let response;
  try {
    response = useUsProxy
    ? await youtubeProxyRequest('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(body)) }, body,
      })
    : await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal: controller.signal,
      }).then(async r => ({ statusCode: r.status, body: Buffer.from(await r.arrayBuffer()) }));
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('Google OAuth bị timeout sau 30 giây. Kiểm tra Internet/firewall rồi chạy lại.');
    throw error;
  } finally { clearTimeout(timeout); }
  const data = JSON.parse(response.body.toString('utf8')) as { access_token?: string; error?: string; error_description?: string };
  if (response.statusCode < 200 || response.statusCode >= 300 || !data.access_token) {
    throw new Error(`Google OAuth token error: ${data.error || response.statusCode} ${data.error_description || ''}`);
  }
  return data.access_token;
}

export async function googleApi<T>(url: string, token: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  let response: Response;
  try {
    response = await fetch(url, {
    ...init,
    signal: init.signal || controller.signal,
    headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) },
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error(`Google API timeout sau 30 giây: ${url}`);
    throw error;
  } finally { clearTimeout(timeout); }
  const body = await response.text();
  if (!response.ok) throw new Error(`Google API ${response.status}: ${body.slice(0, 1200)}`);
  return body ? JSON.parse(body) as T : {} as T;
}
