const fs = require('fs');

const FEEDS = [
  { name: 'প্রথম আলো', url: 'https://www.prothomalo.com/feed/' }
];

const OUTPUT_FILE = 'news.json';
const MAX_ITEMS = 150;

function cleanText(str = '') {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getTag(block, tag) {
  const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match ? match[1] : '';
}

function extractImage(block) {
  const media = block.match(/<(?:media:content|media:thumbnail)[^>]+url=["']([^"']+)["'][^>]*>/i);
  if (media && !/medium=["']video/i.test(media[0])) {
    return media[1].replace(/&amp;/g, '&');
  }
  const enclosure = block.match(/<enclosure[^>]+url=["']([^"']+)["'][^>]*>/i);
  if (enclosure && (/type=["']image\//i.test(enclosure[0]) || /\.(jpe?g|png|webp|gif)/i.test(enclosure[1]))) {
    return enclosure[1].replace(/&amp;/g, '&');
  }
  const img = block.match(/<img[^>]+src=["']([^"']+)["']/i);
  if (img) return img[1].replace(/&amp;/g, '&');
  return '';
}

function formatBdTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('bn-BD', {
    timeZone: 'Asia/Dhaka',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  });
}

async function fetchFeed(feed) {
  try {
    const res = await fetch(feed.url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; BotiaghataNewsBot/1.0)',
        'Accept': 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
      },
      signal: AbortSignal.timeout(15000)
    });

    if (!res.ok) return [];
    const xml = await res.text();
    const blocks = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) || [];
    const items = [];

    for (const block of blocks) {
      const title = cleanText(getTag(block, 'title'));
      let link = cleanText(getTag(block, 'link'));
      if (!link) {
        const atomLink = block.match(/<link[^>]+href=["']([^"']+)["']/i);
        if (atomLink) link = atomLink[1].trim();
      }

      // বিস্তারিত বা সারসংক্ষেপ বের করা
      const description = cleanText(
        getTag(block, 'content:encoded') || getTag(block, 'description') || getTag(block, 'summary')
      );

      const pubDate = cleanText(getTag(block, 'pubDate') || getTag(block, 'updated'));
      const image = extractImage(block);

      if (!title || !link) continue;

      items.push({
        title,
        description,
        source: feed.name,
        time: formatBdTime(pubDate),
        timestamp: pubDate ? (Date.parse(pubDate) || Date.now()) : Date.now(),
        image,
        link
      });
    }
    return items;
  } catch (err) {
    return [];
  }
}

async function main() {
  let existing = [];
  if (fs.existsSync(OUTPUT_FILE)) {
    try { existing = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8')); } catch {}
  }

  const seenLinks = new Set(existing.map(item => item.link));
  const freshItems = [];

  for (const feed of FEEDS) {
    const items = await fetchFeed(feed);
    for (const item of items) {
      if (!seenLinks.has(item.link)) {
        seenLinks.add(item.link);
        freshItems.push(item);
      }
    }
  }

  if (freshItems.length === 0) return;

  const merged = [...freshItems, ...existing]
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    .slice(0, MAX_ITEMS);

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(merged, null, 2), 'utf8');
}

main();
