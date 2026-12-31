const fs = require('fs');

// এখানে আপনার পছন্দের RSS ফিডগুলো যোগ করতে পারেন
const FEEDS = [
  { name: 'প্রথম আলো', url: 'https://www.prothomalo.com/feed/' }
];

const OUTPUT_FILE = 'news.json';
const MAX_ITEMS = 60;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

/**
 * HTML ট্যাগ ও স্পেশাল ক্যারেক্টার পরিষ্কার করার ফাংশন
 */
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

/**
 * মূল লিংক থেকে বিস্তারিত খবরের প্যারাগ্রাফ সংগ্রহ করার ফাংশন
 */
async function fetchFullArticle(url) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return '';
    const html = await res.text();
    const paragraphs = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
      .map(m => cleanText(m[1]))
      .filter(p => p.length > 40 && !p.includes('©') && !p.includes('সর্বস্বত্ব'));
    return paragraphs.slice(0, 6).join('\n\n');
  } catch {
    return '';
  }
}

/**
 * Gemini AI ব্যবহার করে খবরটিকে ফেসবুক পোস্টের উপযোগী করে রিরাইট করার ফাংশন
 */
async function rewriteWithGemini(title, rawContent) {
  if (!GEMINI_API_KEY || !rawContent) {
    return rawContent;
  }

  const prompt = `আপনি একজন দক্ষ বাংলা সংবাদ সম্পাদক। নিচের খবরটি ফেসবুক লাইট পেজের পোস্টের জন্য সহজ, সুন্দর ও সাবলীল বাংলায় সর্বোচ্চ ৩ থেকে ৪টি পূর্ণ বাক্যে (প্রায় ৪৫-৬৫ শব্দের মধ্যে) রিরাইট করুন। কোনো অতিরিক্ত ভূমিকা, শিরোনাম বা হ্যাশট্যাগ দেবেন না—শুধুমাত্র মূল সংক্ষিপ্ত খবরটি লিখবেন এবং প্রতিটি বাক্য যেন সুন্দরভাবে শেষ হয়।

শিরোনাম: ${title}
মূল খবর: ${rawContent.slice(0, 2000)}`;

  const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];

  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.4,
            maxOutputTokens: 300
          }
        }),
        signal: AbortSignal.timeout(15000)
      });

      if (res.status === 404) {
        continue;
      }

      if (!res.ok) {
        console.warn(`Gemini API error (${model}): ${res.status}`);
        return rawContent;
      }

      const data = await res.json();
      const rewritten = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (rewritten) return rewritten;
    } catch (err) {
      console.warn(`Gemini rewrite failed (${model}):`, err.message);
    }
  }

  return rawContent;
}

async function fetchFeed(feed, seenLinks) {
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

    // একবারে সর্বোচ্চ ১০টি নতুন খবর Gemini দিয়ে রিরাইট করবে (দ্রুত রান ও কোটা বাঁচাতে)
    let rewriteCount = 0;

    for (const block of blocks.slice(0, 20)) {
      const title = cleanText(getTag(block, 'title'));
      let link = cleanText(getTag(block, 'link'));
      if (!link) {
        const atomLink = block.match(/<link[^>]+href=["']([^"']+)["']/i);
        if (atomLink) link = atomLink[1].trim();
      }

      if (!title || !link || seenLinks.has(link)) continue;

      let description = cleanText(
        getTag(block, 'content:encoded') || getTag(block, 'description') || getTag(block, 'summary')
      );

      // যদি RSS-এ বিস্তারিত না থাকে, তবে মূল লিংক থেকে সংগ্রহ করবে
      if (description.length < 80) {
        const fullText = await fetchFullArticle(link);
        if (fullText) description = fullText;
      }

      // Gemini API Key থাকলে এবং সীমার মধ্যে থাকলে রিরাইট করবে
      if (GEMINI_API_KEY && description.length > 30 && rewriteCount < 10) {
        description = await rewriteWithGemini(title, description);
        rewriteCount++;
      }

      const pubDate = cleanText(getTag(block, 'pubDate') || getTag(block, 'updated'));
      const image = extractImage(block);

      seenLinks.add(link);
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
    console.error(`Error fetching ${feed.name}:`, err.message);
    return [];
  }
}

async function main() {
  let existing = [];
  if (fs.existsSync(OUTPUT_FILE)) {
    try {
      existing = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8'));
    } catch {
      existing = [];
    }
  }

  const seenLinks = new Set(existing.map(item => item.link));
  const freshItems = [];

  for (const feed of FEEDS) {
    const items = await fetchFeed(feed, seenLinks);
    freshItems.push(...items);
  }

  if (freshItems.length === 0) {
    console.log('No new items found.');
    return;
  }

  const merged = [...freshItems, ...existing]
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    .slice(0, MAX_ITEMS);

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(merged, null, 2), 'utf8');
  console.log(`Updated ${OUTPUT_FILE} with ${freshItems.length} new items.`);
}

main();
