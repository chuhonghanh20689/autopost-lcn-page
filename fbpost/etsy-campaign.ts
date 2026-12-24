import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export type EtsyProduct = { listingId: string; title: string; description: string; section: string; url: string; tags: string[]; images: string[] };
export type ProductSelection = { products: EtsyProduct[]; localImages: string[]; caption: { keyword: string; content: string; hashtags: string[]; fullCaption: string }; month: string; sections: string[] };

type ListingRow = { id: string; title: string; status: string; section: string };
type CalendarRow = { month: string; sections: string[] };
type Tracker = { monthIndex: number; processedByMonth: Record<string, string[]>; recentFirstListingIds: string[]; imageUse: Record<string, number>; sectionOrderByMonth: Record<string, string[]> };

const DATA = path.join(__dirname, 'data');
const TRACKER_FILE = path.join(DATA, 'etsy-campaign-tracker.json');
const IMAGE_DIR = path.join(DATA, 'etsy-images');
const currentVietnamMonthIndex = () => Number(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Ho_Chi_Minh', month: '2-digit' }).format(new Date())) - 1;
const TRACKER_DEFAULT: Tracker = { monthIndex: currentVietnamMonthIndex(), processedByMonth: {}, recentFirstListingIds: [], imageUse: {}, sectionOrderByMonth: {} };
const required = (key: string) => { const v = process.env[key]?.trim(); if (!v) throw new Error(`Thiếu biến môi trường ${key} trong file .env`); return v; };
const normalize = (s: string) => String(s || '').trim().toLocaleLowerCase('en').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
const shuffle = <T,>(a: T[]) => { const x = [...a]; for (let i=x.length-1;i>0;i--) { const j=Math.floor(Math.random()*(i+1)); [x[i],x[j]]=[x[j],x[i]]; } return x; };
const readTracker = (): Tracker => { try { return { ...TRACKER_DEFAULT, ...JSON.parse(fs.readFileSync(TRACKER_FILE,'utf8')) }; } catch { return { ...TRACKER_DEFAULT }; } };
const saveTracker = (t: Tracker) => fs.writeFileSync(TRACKER_FILE, JSON.stringify(t,null,2));

async function googleToken() {
  const r = await fetch('https://oauth2.googleapis.com/token', { method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'}, body:new URLSearchParams({client_id:required('GOOGLE_CLIENT_ID'),client_secret:required('GOOGLE_CLIENT_SECRET'),refresh_token:required('GOOGLE_REFRESH_TOKEN'),grant_type:'refresh_token'}) });
  const j:any = await r.json(); if (!r.ok || !j.access_token) throw new Error(`Google OAuth lỗi ${r.status}: ${JSON.stringify(j)}`); return j.access_token as string;
}
async function googleGet(token:string,url:string) { const r=await fetch(url,{headers:{authorization:`Bearer ${token}`}}); const j:any=await r.json(); if(!r.ok) throw new Error(`Google Sheets lỗi ${r.status}: ${JSON.stringify(j)}`); return j; }
async function readSheet(token:string,id:string,range:string):Promise<string[][]> { const url=`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}`; const j=await googleGet(token,url); return j.values || []; }
function parseListings(rows:string[][]): ListingRow[] {
  if (rows.length < 2) throw new Error('Sheet Listing Management không có dữ liệu.');
  const h=rows[0].map(x=>normalize(x));
  const ix=(...names:string[])=>h.findIndex(x=>names.includes(x));
  const id=ix('listing id','listingid','etsy listing id'); const title=ix('title','listing title'); const status=ix('status','listing status'); const section=ix('section','shop section','section name');
  if(id<0 || section<0) throw new Error('Sheet Listing Management cần các cột Listing ID và Section.');
  // Match LCN Site's Listing Management reader: Listing ID + Title + Section
  // define the candidate pool. The Status column is informational and is NOT
  // used as a filter there; values such as 'Active Listing', 'Renew', etc.
  // must not silently remove otherwise valid rows from the campaign calendar.
  const parsed = rows.slice(1).map(r=>({id:String(r[id]||'').trim(),title:String(title>=0?r[title]||'':''),status:String(status>=0?r[status]||'':'' ).trim().toLowerCase(),section:String(r[section]||'').trim()})).filter(x=>/^\d+$/.test(x.id)&&x.section);
  return [...new Map(parsed.map(x => [x.id, x])).values()];
}
function parseCalendar(rows:string[][]): CalendarRow[] {
  if(rows.length<2) throw new Error('Sheet Campaign Calendar không có dữ liệu.');
  const h=rows[0].map(x=>normalize(x)); const mi=h.findIndex(x=>x==='month'); const si=h.findIndex(x=>x==='sections');
  if(mi<0||si<0) throw new Error('Campaign Calendar cần 2 cột Month và Sections.');
  return rows.slice(1).map(r=>({month:String(r[mi]||'').trim(),sections:String(r[si]||'').split(/[,;\n|]/).map(s=>s.trim()).filter(Boolean)})).filter(x=>x.month&&x.sections.length);
}

async function etsyAccessToken():Promise<string> {
  const tokenFile=path.join(DATA,'etsy-oauth-token.json');
  let saved:any={}; try{saved=JSON.parse(fs.readFileSync(tokenFile,'utf8'));}catch{}
  if(saved.access_token && saved.expires_at && saved.expires_at>Date.now()+120000) return saved.access_token;
  const refresh=saved.refresh_token || required('ETSY_REFRESH_TOKEN');
  const r=await fetch('https://api.etsy.com/v3/public/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',client_id:required('ETSY_API_KEYSTRING'),refresh_token:refresh})});
  const j:any=await r.json(); if(!r.ok||!j.access_token) throw new Error(`Etsy OAuth refresh lỗi ${r.status}: ${JSON.stringify(j)}`);
  fs.mkdirSync(DATA,{recursive:true}); fs.writeFileSync(tokenFile,JSON.stringify({access_token:j.access_token,refresh_token:j.refresh_token||refresh,expires_at:Date.now()+Number(j.expires_in||3600)*1000},null,2));
  return j.access_token;
}
async function etsyGet(token:string,url:string) { const r=await fetch(url,{headers:{'x-api-key':`${required('ETSY_API_KEYSTRING')}:${required('ETSY_API_SHARED_SECRET')}`,'authorization':`Bearer ${token}`}}); const raw=await r.text(); let j:any={};try{j=raw?JSON.parse(raw):{};}catch{} if(!r.ok) throw new Error(`Etsy API lỗi ${r.status}: ${raw.slice(0,700)}`); return j; }
async function listingDetails(token:string,id:string):Promise<EtsyProduct> {
  const base='https://openapi.etsy.com/v3/application';
  const detail=await etsyGet(token,`${base}/listings/${id}?includes=Images`);
  let imageRows=Array.isArray(detail.images)?detail.images:[];
  if(!imageRows.length){ const images=await etsyGet(token,`${base}/listings/${id}/images`); imageRows=(images.results||images||[]); }
  imageRows=imageRows.slice().sort((a:any,b:any)=>(a.rank??999)-(b.rank??999)).slice(0,3);
  const urls=imageRows.map((x:any)=>x.url_fullxfull||x.url_570xN||x.url_170x135).filter(Boolean);
  const title = detail.title || '';
  return {listingId:id,title,description:detail.description||'',section:'',url:shareAndSaveListingUrl(id,title),tags:(detail.tags||[]).map((x:any)=>typeof x==='string'?x:x.value).filter(Boolean),images:urls};
}
async function downloadImage(url:string,dest:string) {
  fs.mkdirSync(IMAGE_DIR,{recursive:true});
  if(fs.existsSync(dest)&&fs.statSync(dest).size>1000) return dest;
  const r=await fetch(url,{signal:AbortSignal.timeout(45000)}); if(!r.ok) throw new Error(`Tải ảnh Etsy lỗi ${r.status}: ${url}`);
  const b=Buffer.from(await r.arrayBuffer()); if(b.length<1000) throw new Error(`Ảnh Etsy không hợp lệ: ${url}`); fs.writeFileSync(dest,b); return dest;
}
function buildSectionHashtags(section: string, products: EtsyProduct[]): string[] {
  const key = normalize(section);
  const sectionTags = key.includes('bridesmaid')
    ? ['#BridesmaidNails', '#WeddingPartyNails', '#BridesmaidGifts']
    : key.includes('bridal')
      ? ['#BridalPressOnNails', '#WeddingNails', '#BridalNails']
      : key.includes('gothic') || key.includes('halloween')
        ? ['#GothicNails', '#DarkNails', '#HalloweenNails']
        : key.includes('valentine') || key.includes('luxe')
          ? ['#LuxuryPressOnNails', '#RomanticNails', '#ValentinesNails']
          : key.includes('everyday')
            ? ['#EverydayNails', '#MinimalistNails', '#ElegantNails']
            : key.includes('celestial')
              ? ['#CelestialNails', '#VacationNails', '#DreamyNails']
              : key.includes('coquette')
                ? ['#CoquetteNails', '#Y2KNails', '#CuteNailDesigns']
                : ['#ElegantNails', '#NailDesigns', '#PressOnNailStyle'];
  const productTags = products.flatMap(p => p.tags || [])
    .map(tag => '#' + String(tag).replace(/[^a-z0-9]/gi, ''))
    .filter(tag => tag.length > 2 && tag.length <= 35);
  return [...new Set(['#LoveCoatedNail', '#PressOnNails', ...sectionTags, ...productTags])].slice(0, 7);
}
function captionFor(products:EtsyProduct[]):{keyword:string;content:string;hashtags:string[];fullCaption:string} {
  const first=products[0];
  const titles=products.map(p=>p.title).filter(Boolean);
  const lines=[
    'A little inspiration for your next manicure. ✨',
    'Explore these press-on nail designs, selected from the Love Coated Nail collection:',
    ...titles.map(t=>`• ${t}`),
    'Which design would you choose?'
  ];
  const hashtags=buildSectionHashtags(first.section, products);
  const content=lines.join('\n');
  return {keyword:first.section,content,hashtags,fullCaption:`Shop here: ${first.url}\n\n${content}\n\n${hashtags.join(' ')}`};
}

function slugify(value: string): string {
  return normalize(value).replace(/\s+/g, '-').slice(0, 90) || 'untitled';
}

// Etsy Share & Save listing URL: use the shop's branded subdomain and title slug.
function shareAndSaveListingUrl(listingId: string, title: string): string {
  const slug = slugify(title);
  return `https://lovecoatednail.etsy.com/listing/${listingId}/${slug}`;
}

function sectionDir(section: string): string {
  return path.join(DATA, 'etsy-library', slugify(section));
}

function readManifest(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function syncSectionLibrary(token: string, rows: ListingRow[], section: string): Promise<EtsyProduct[]> {
  const dir = sectionDir(section);
  fs.mkdirSync(dir, { recursive: true });
  const products: EtsyProduct[] = [];
  // Only enumerate listings belonging to the active calendar section.
  for (const row of rows.filter(x => normalize(x.section) === normalize(section))) {
    const fresh = await listingDetails(token, row.id);
    fresh.section = row.section;
    const listingDir = path.join(dir, `${row.id}_${slugify(fresh.title || row.title)}`);
    const manifestPath = path.join(listingDir, 'listing.json');
    const old = readManifest(manifestPath);
    fs.mkdirSync(listingDir, { recursive: true });
    const currentUrls = fresh.images.slice(0, 3);
    const oldUrls: string[] = old?.images?.map((x: any) => x.url) || [];
    const sameImages = currentUrls.length === oldUrls.length && currentUrls.every((u, i) => u === oldUrls[i]);
    const localImages: string[] = [];
    for (let i = 0; i < currentUrls.length; i++) {
      const url = currentUrls[i];
      const ext = (new URL(url).pathname.match(/\.(jpg|jpeg|png|webp)/i)?.[0] || '.jpg').toLowerCase();
      const filename = `${i + 1}${ext}`;
      const dest = path.join(listingDir, filename);
      const oldEntry = old?.images?.[i];
      // Reuse local bytes when Etsy's image URL is unchanged; otherwise download only the changed image.
      if (!(sameImages && oldEntry?.file === filename && fs.existsSync(dest) && fs.statSync(dest).size > 1000)) {
        if (!(oldEntry?.url === url && fs.existsSync(dest) && fs.statSync(dest).size > 1000)) {
          const r = await fetch(url, { signal: AbortSignal.timeout(45000) });
          if (!r.ok) throw new Error(`Tải ảnh Etsy lỗi ${r.status}: ${url}`);
          const bytes = Buffer.from(await r.arrayBuffer());
          if (bytes.length < 1000) throw new Error(`Ảnh Etsy không hợp lệ: ${url}`);
          fs.writeFileSync(dest, bytes);
        }
      }
      localImages.push(dest);
    }
    // Remove stale image files after a listing's Etsy image set changes.
    for (const f of fs.readdirSync(listingDir)) {
      if (/^\d+\.(jpg|jpeg|png|webp)$/i.test(f) && !localImages.includes(path.join(listingDir, f))) {
        try { fs.unlinkSync(path.join(listingDir, f)); } catch {}
      }
    }
    fs.writeFileSync(manifestPath, JSON.stringify({ listingId: row.id, title: fresh.title, description: fresh.description, section: row.section, url: fresh.url, tags: fresh.tags, checkedAt: new Date().toISOString(), images: currentUrls.map((url, i) => ({ url, file: path.basename(localImages[i]) })) }, null, 2));
    products.push({ ...fresh, images: localImages });
  }
  return products;
}

function captionForSection(products: EtsyProduct[], section: string) {
  const first = products[0];
  const key = normalize(section);
  let theme = 'a curated edit of elegant press-on nail designs';
  if (key.includes('bridal')) theme = 'bridal beauty, timeless wedding details and elegant nails';
  else if (key.includes('bridesmaid')) theme = 'bridesmaid style, wedding-party looks and coordinated details';
  else if (key.includes('gothic') || key.includes('halloween')) theme = 'dark elegance, dramatic details and gothic-inspired nails';
  else if (key.includes('valentine') || key.includes('luxe')) theme = 'romantic details, elevated finishes and luxurious nail style';
  else if (key.includes('everyday')) theme = 'understated everyday elegance and effortless polished style';
  else if (key.includes('celestial')) theme = 'celestial details, dreamy tones and vacation-inspired style';
  else if (key.includes('coquette')) theme = 'coquette details, playful femininity and Y2K-inspired style';
  const titles = products.map(x => x.title).filter(Boolean);
  const content = [
    `A little inspiration for ${theme}. ✨`,
    `Explore these designs from our ${section} collection:`,
    ...titles.map(t => `• ${t}`),
    'Which design would you choose?'
  ].join('\n');
  const hashtags = buildSectionHashtags(section, products);
  return { keyword: section, content, hashtags, fullCaption: `Shop here: ${first.url}\n\n${content}\n\n${hashtags.join(' ')}` };
}

export async function createEtsyProductSelection(postCount: number, imagesPerPost: number): Promise<{ selections: ProductSelection[]; month: string }> {
  if (imagesPerPost !== 8) throw new Error('Cấu hình hiện tại yêu cầu đúng 8 ảnh mỗi bài.');
  const now = new Date();
  const monthIndex = currentVietnamMonthIndex();
  const dayOfMonth = Number(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit' }).format(now));
  const daysInMonth = new Date(now.getFullYear(), monthIndex + 1, 0).getDate();
  const gt = await googleToken();
  const [listingRows, calendarRows] = await Promise.all([
    readSheet(gt, required('LISTINGS_SPREADSHEET_ID'), process.env.LISTINGS_SHEET_RANGE || "'Trang tính1'!A:Z"),
    readSheet(gt, required('CALENDAR_SPREADSHEET_ID'), process.env.CALENDAR_SHEET_RANGE || "'Trang tính1'!A:Z")
  ]);
  const listings = parseListings(listingRows);
  const calendar = parseCalendar(calendarRows);
  if (!calendar.length) throw new Error('Campaign Calendar không có tháng hợp lệ.');
  // The calendar is ordered Jan-Dec. Always select the real Vietnam month; never resume last month's section cursor.
  const monthRow = calendar[monthIndex];
  if (!monthRow) throw new Error(`Campaign Calendar thiếu dòng tháng ${monthIndex + 1}.`);
  const month = monthRow.month;
  const tracker = readTracker();
  const monthKey = `${now.getFullYear()}-${String(monthIndex + 1).padStart(2,'0')}`;
  const counts = monthRow.sections.map(section => ({ section, count: listings.filter(x => normalize(x.section) === normalize(section)).length }));
  if (counts.some(x => x.count < 4)) throw new Error(`Mỗi section cần tối thiểu 4 listing để tạo bài. Số lượng: ${counts.map(x=>`${x.section}=${x.count}`).join(', ')}`);
  // Reserve enough consecutive days for the first exposure of every listing (25 featured listings/day).
  const base = counts.map(x => Math.ceil(x.count / 25));
  const baseTotal = base.reduce((a,b)=>a+b,0);
  if (baseTotal > daysInMonth) throw new Error(`Không đủ ngày trong tháng: cần tối thiểu ${baseTotal} ngày để mỗi listing được đứng đầu một lần, nhưng tháng chỉ có ${daysInMonth} ngày.`);
  const extraDays = daysInMonth - baseTotal;
  const totalWeight = counts.reduce((a,x)=>a+x.count,0) || 1;
  const rawExtra = counts.map(x => extraDays * x.count / totalWeight);
  const extra = rawExtra.map(Math.floor);
  let remainder = extraDays - extra.reduce((a,b)=>a+b,0);
  const order = rawExtra.map((v,i)=>({i,frac:v-Math.floor(v)})).sort((a,b)=>b.frac-a.frac);
  for (let i=0;i<remainder;i++) extra[order[i].i]++;
  const allocated = counts.map((x,i)=>base[i]+extra[i]);
  const schedule = counts.map((x,i)=>({section:x.section, days:allocated[i], start:1+allocated.slice(0,i).reduce((a,b)=>a+b,0), end:allocated.slice(0,i+1).reduce((a,b)=>a+b,0)}));
  // Persist the month plan. Recompute only when a new month begins or the source section/listing counts change.
  const planFile = path.join(DATA, 'etsy-monthly-plan.json');
  const planSignature = JSON.stringify({monthKey, sections:counts, schedule});
  let savedPlan:any = readManifest(planFile);
  if (savedPlan?.monthKey !== monthKey || savedPlan?.signature !== planSignature) {
    savedPlan = { monthKey, month, daysInMonth, createdAt:new Date().toISOString(), sections:schedule, signature:planSignature };
    fs.mkdirSync(DATA,{recursive:true}); fs.writeFileSync(planFile,JSON.stringify(savedPlan,null,2));
  }
  const active = schedule.find(x => dayOfMonth >= x.start && dayOfMonth <= x.end) || schedule[schedule.length-1];
  const activeSection = active.section;
  console.log(`🗓️ Kế hoạch ${monthKey}: ${schedule.map(x=>`${x.section} ${x.start}-${x.end} (${x.days} ngày)`).join(' | ')}`);
  console.log(`📍 Ngày ${dayOfMonth}/${daysInMonth}: section đang chạy ${activeSection}`);
  const et = await etsyAccessToken();
  const library = await syncSectionLibrary(et, listings, activeSection);
  if (library.length < 4) throw new Error(`Section ${activeSection} chỉ có ${library.length} listing đủ ảnh; cần tối thiểu 4.`);
  const processedKey = `${monthKey}|${activeSection}`;
  const featuredDone = new Set(tracker.processedByMonth[processedKey] || []);
  const unfeatured = shuffle(library.filter(p => !featuredDone.has(p.listingId) && p.images.length >= 3));
  const alreadyFeaturedCount = featuredDone.size;
  const firstExposureDays = Math.ceil(library.length / 25);
  const isFirstExposurePeriod = dayOfMonth <= active.start + firstExposureDays - 1;
  const selections: ProductSelection[] = [];
  const usedAsLeadToday = new Set<string>();
  const pool = shuffle(library.filter(p => p.images.length >= 3));
  for (let post=0; post<postCount; post++) {
    // Lead listing is the campaign KPI. During the first exposure window, each listing gets a turn at the beginning.
    let lead:EtsyProduct | undefined;
    if (unfeatured.length) lead = unfeatured.shift();
    else if (!isFirstExposurePeriod || alreadyFeaturedCount >= library.length) lead = pool[(post + dayOfMonth) % pool.length];
    else lead = pool[post % pool.length];
    if (!lead) throw new Error(`Không chọn được listing đứng đầu cho bài ${post+1}.`);
    usedAsLeadToday.add(lead.listingId);
    const others = shuffle(pool.filter(p => p.listingId !== lead!.listingId)).slice(0,3);
    if (others.length < 3) throw new Error(`Không đủ listing phụ trong section ${activeSection}.`);
    const chosen = [lead, ...others];
    const localImages:string[]=[];
    for (const product of chosen) {
      const key=`${product.listingId}`;
      const offset=(tracker.imageUse[key]||0)%3;
      const rotated=[...product.images.slice(offset),...product.images.slice(0,offset)];
      localImages.push(...rotated.slice(0,2));
      tracker.imageUse[key]=(tracker.imageUse[key]||0)+1;
    }
    selections.push({products:chosen,localImages,caption:captionForSection(chosen,activeSection),month:monthKey,sections:[activeSection]});
  }
  fs.mkdirSync(DATA,{recursive:true});
  fs.writeFileSync(path.join(DATA,'etsy-campaign-pending.json'),JSON.stringify({createdAt:new Date().toISOString(),month,monthKey,section:activeSection,featuredListingIds:selections.map(x=>x.products[0].listingId)},null,2));
  tracker.monthIndex=monthIndex;
  saveTracker(tracker);
  return {selections,month:monthKey};
}

export function commitEtsyProducts(listingIds:string[],month:string,section?:string) {
  const tracker=readTracker(); const key=section ? `${month}|${section}` : month; tracker.processedByMonth[key]=[...new Set([...(tracker.processedByMonth[key]||[]),...(listingIds.length ? [listingIds[0]] : [])])]; saveTracker(tracker);
}
