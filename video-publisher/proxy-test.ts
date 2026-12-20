import { config } from './config';
import { youtubeProxyRequest } from './proxy-http';

type GeoResult = { ip?: string; country?: string; countryCode?: string; country_code?: string; country_name?: string; city?: string; status?: string; query?: string };

async function readJson(url: string): Promise<GeoResult> {
  const response = await youtubeProxyRequest(url, { method: 'GET', headers: { accept: 'application/json' } });
  const body = response.body.toString('utf8');
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`HTTP ${response.statusCode}${response.statusCode === 429 ? ' (rate limited)' : ''}: ${body.slice(0, 180)}`);
  }
  return JSON.parse(body) as GeoResult;
}

async function main(): Promise<void> {
  if (!config.usProxyEnabled) throw new Error('US_PROXY_ENABLED chưa bật trong .env.');
  console.log('Đang kiểm tra IP egress qua US proxy...');

  const providers: Array<{ name: string; url: string; map: (data: GeoResult) => { ip?: string; country?: string; city?: string } }> = [
    {
      name: 'ipwho.is',
      url: 'https://ipwho.is/',
      map: data => ({ ip: data.ip, country: data.country_code || data.country, city: data.city }),
    },
    {
      name: 'ip-api.com',
      url: 'https://ip-api.com/json/?fields=status,message,country,countryCode,city,query',
      map: data => ({ ip: data.query, country: data.countryCode || data.country, city: data.city }),
    },
    {
      name: 'country.is',
      url: 'https://api.country.is/',
      map: data => ({ ip: data.ip, country: data.country }),
    },
  ];

  const failures: string[] = [];
  for (const provider of providers) {
    try {
      console.log(`  • Thử ${provider.name}...`);
      const raw = await readJson(provider.url);
      if (raw.status === 'fail') throw new Error('Provider từ chối tra cứu IP.');
      const info = provider.map(raw);
      const country = (info.country || '').toUpperCase();
      console.log(`IP: ${info.ip || '(không rõ)'}`);
      console.log(`Location: ${info.city || '(không rõ)'}, ${country || '(không rõ)'}`);
      if (country !== 'US') {
        throw new Error(`Proxy đang thoát ra từ ${country || 'quốc gia không xác định'}, không phải US. Chưa nên publish YouTube.`);
      }
      console.log(`✅ US proxy hoạt động; ${provider.name} xác nhận IP egress tại United States.`);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${provider.name}: ${message}`);
      console.log(`  ⚠ ${provider.name} không dùng được: ${message}`);
    }
  }
  throw new Error(`Không xác minh được quốc gia IP qua các dịch vụ kiểm tra. Điều này chưa chứng minh proxy hỏng. Chi tiết: ${failures.join(' | ')}`);
}

main().catch(error => {
  console.error('❌ Proxy test:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
