import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';

const NEWS_FILE = path.resolve('news.json');
const SEEN_FILE = path.resolve('seen.json');

const CONFIG = {
  maxArticlesPerRun: 10,
  maxStoredNews: 60,
  maxSeenHashes: 1500,
  maxWords: 500,
  timezone: 'Asia/Dhaka',
  feedTimeoutMs: 15000,
  articleTimeoutMs: 12000,
  geminiTimeoutMs: 25000,
  delayBetweenArticlesMs: 4500,
  maxRetriesPerModel: 3,
  baseRetryDelayMs: 2500,
  geminiModels: [
    process.env.GEMINI_MODEL,
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-1.5-flash',
  ].filter(Boolean),
};

const FEEDS = [
  { name: 'প্রথম আলো', url: 'https://www.prothomalo.com/feed/' },
  { name: 'দ্য ডেইলি স্টার', url: 'https://bangla.thedailystar.net/rss.xml' },
  { name: 'বিবিসি বাংলা', url: 'https://feeds.bbci.co.uk/bengali/rss.xml' },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256(value = '') {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function normalizeUrl(rawUrl = '') {
  try {
    const parsed = new URL(rawUrl.trim());
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid'].forEach(
      (param) => parsed.searchParams.delete(param)
    );
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return String(rawUrl).trim().toLowerCase();
  }
}

function normalizeTitle(title = '') {
  return String(title)
    .toLowerCase()
    .replace(/[‘’'“”".,।!?:;–—\-\s]+/g, '')
    .trim();
}

function decodeEntities(text = '') {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function upgradeImageUrl(url = '') {
  const clean = decodeEntities(url);
  if (!clean) return '';
  if (clean.includes('ichef.bbci.co.uk')) {
    return clean
      .replace(/\/news\/\d+\//i, '/news/800/')
      .replace(/\/ace\/standard\/\d+\//i, '/ace/standard/800/')
      .replace(/\/cpsprodpb\/\w+\/live\/[a-z0-9-]+\.jpg/i, (m) => m);
  }
  return clean;
}

function getTag(xml, tagName) {
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = xml.match(regex);
  return match ? decodeEntities(match[1]) : '';
}

function extractImage(itemXml) {
  const mediaMatch = itemXml.match(
    /<(?:media:content|media:thumbnail|enclosure)[^>]+url=["']([^"']+)["']/i
  );
  if (mediaMatch) return upgradeImageUrl(mediaMatch[1]);
  const imgMatch = itemXml.match(/<img[^>]+src=["']([^"']+)["']/i);
  return imgMatch ? upgradeImageUrl(imgMatch[1]) : '';
}

function extractOgImage(html = '') {
  const match =
    html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  return match ? upgradeImageUrl(match[1]) : '';
}

function parseFeedItems(xml, sourceName) {
  const blocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  const items = [];

  for (const block of blocks) {
    const title = getTag(block, 'title').replace(/<[^>]+>/g, '').trim();
    const link = getTag(block, 'link').trim();
    const guid = getTag(block, 'guid').trim();
    const pubDate = getTag(block, 'pubDate').trim();
    const encoded = getTag(block, 'content:encoded');
    const description = getTag(block, 'description');
    const summaryText = (encoded || description)
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const image = extractImage(block);
    const parsedTime = pubDate ? Date.parse(pubDate) : NaN;
    const timestamp = Number.isNaN(parsedTime) ? 0 : parsedTime;

    if (title && link) {
      items.push({ source: sourceName, title, link, guid, pubDate, timestamp, summaryText, image });
    }
  }

  return items;
}

function makeArticleId(item) {
  const guid = (item.guid || '').trim().toLowerCase();
  const normalizedLink = normalizeUrl(item.link || '');
  const seed = guid || normalizedLink || `${item.title}|${item.pubDate}`;
  return sha256(seed);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  return fetch(url, {
    ...options,
    signal: options.signal || AbortSignal.timeout(timeoutMs),
  });
}

async function fetchFullArticle(url, fallbackText = '', fallbackImage = '') {
  try {
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; AmaderBatiaghataNewsBot/1.2)',
          Accept: 'text/html,application/xhtml+xml',
        },
      },
      CONFIG.articleTimeoutMs
    );
    if (!res.ok) return { body: fallbackText, image: upgradeImageUrl(fallbackImage) };

    const html = await res.text();
    const paragraphs = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => decodeEntities(m[1]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      .filter((p) => p.length > 45);

    const combined = paragraphs.slice(0, 12).join('\n\n');
    const ogImage = extractOgImage(html);
    const bestImage = upgradeImageUrl(ogImage || fallbackImage);

    return {
      body: combined.length > fallbackText.length ? combined : fallbackText,
      image: bestImage,
    };
  } catch (err) {
    console.warn(`⚠️ Article fetch fallback (${url}): ${err.name || err.message}`);
    return { body: fallbackText, image: upgradeImageUrl(fallbackImage) };
  }
}

function limitWords(text = '', maxWords = CONFIG.maxWords) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(' ');
  return `${words.slice(0, maxWords).join(' ')}…`;
}

async function callGemini(prompt, apiKey) {
  for (const model of CONFIG.geminiModels) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

    for (let attempt = 1; attempt <= CONFIG.maxRetriesPerModel; attempt++) {
      try {
        const res = await fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
            }),
          },
          CONFIG.geminiTimeoutMs
        );

        if (res.status === 404) {
          console.warn(`⚠️ Model ${model} returned 404; switching to next model.`);
          break;
        }

        if (res.status === 429 || res.status >= 500) {
          const retryAfter = Number(res.headers.get('retry-after'));
          const waitMs =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? retryAfter * 1000
              : CONFIG.baseRetryDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 800);
          console.warn(`⏳ ${model} HTTP ${res.status} (attempt ${attempt}). Waiting ${waitMs}ms...`);
          await sleep(waitMs);
          continue;
        }

        if (!res.ok) {
          const body = await res.text();
          throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
        }

        const data = await res.json();
        const text =
          data?.candidates?.[0]?.content?.parts
            ?.map((part) => part.text || '')
            .join('')
            .trim() || '';

        if (!text) throw new Error('Empty Gemini response');
        return { text, model };
      } catch (err) {
        console.warn(`⚠️ ${model} attempt ${attempt} failed: ${err.message}`);
        if (attempt < CONFIG.maxRetriesPerModel) {
          await sleep(CONFIG.baseRetryDelayMs * attempt);
        }
      }
    }
  }

  throw new Error('All Gemini fallback models failed.');
}

async function rewriteArticle(article, apiKey) {
  const prompt = [
    'নিচের সংবাদটি সহজ, নির্ভুল ও নিরপেক্ষ বাংলায় পুনর্লিখন করো।',
    'নিয়ম:',
    '- কোনো ভূমিকা, মন্তব্য বা হ্যাশট্যাগ দেবে না।',
    '- ফেসবুকে পড়ার উপযোগী ছোট ছোট প্যারাগ্রাফে সাজাও।',
    `- সর্বোচ্চ ${CONFIG.maxWords} শব্দের মধ্যে রাখো।`,
    `শিরোনাম: ${article.title}`,
    `মূল তথ্য: ${article.body.slice(0, 4500)}`,
  ].join('\n');

  const { text, model } = await callGemini(prompt, apiKey);
  return { content: limitWords(text, CONFIG.maxWords), model };
}

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatDhakaTime(dateValue) {
  const date = dateValue ? new Date(dateValue) : new Date();
  const valid = Number.isNaN(date.getTime()) ? new Date() : date;
  return new Intl.DateTimeFormat('bn-BD', {
    timeZone: CONFIG.timezone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(valid);
}

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY environment variable is missing.');
  }

  const existingNews = await readJsonSafe(NEWS_FILE, []);
  const seenList = await readJsonSafe(SEEN_FILE, []);
  const seenSet = new Set(Array.isArray(seenList) ? seenList : []);

  for (const item of existingNews) {
    if (item.id) seenSet.add(String(item.id));
    if (item.link) seenSet.add(sha256(normalizeUrl(item.link)));
    if (item.title) seenSet.add(sha256(normalizeTitle(item.title)));
  }

  const candidates = [];
  for (const feed of FEEDS) {
    try {
      const res = await fetchWithTimeout(
        feed.url,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; AmaderBatiaghataNewsBot/1.2)',
            Accept: 'application/rss+xml, application/xml, text/xml',
          },
        },
        CONFIG.feedTimeoutMs
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      const parsedItems = parseFeedItems(xml, feed.name);
      console.log(`Fetched ${parsedItems.length} from ${feed.name}`);
      candidates.push(...parsedItems);
    } catch (err) {
      console.warn(`⚠️ Feed error (${feed.name}): ${err.message}`);
    }
  }

  // প্রতিটি সোর্স থেকে পালাক্রমে (Round-Robin) নতুন খবর বাছাই
  const bySource = new Map();
  for (const item of candidates) {
    const id = makeArticleId(item);
    const linkHash = sha256(normalizeUrl(item.link));
    const titleHash = sha256(normalizeTitle(item.title));
    if (seenSet.has(id) || seenSet.has(linkHash) || seenSet.has(titleHash)) continue;
    if (!bySource.has(item.source)) bySource.set(item.source, []);
    bySource.get(item.source).push({ ...item, id, linkHash, titleHash });
  }

  for (const list of bySource.values()) {
    list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  }

  const queues = [...bySource.values()];
  const batchKeys = new Set();
  const freshItems = [];

  while (freshItems.length < CONFIG.maxArticlesPerRun && queues.some((q) => q.length > 0)) {
    for (const q of queues) {
      const item = q.shift();
      if (!item) continue;
      if (
        batchKeys.has(item.id) ||
        batchKeys.has(item.linkHash) ||
        batchKeys.has(item.titleHash)
      ) {
        continue;
      }
      batchKeys.add(item.id);
      batchKeys.add(item.linkHash);
      batchKeys.add(item.titleHash);
      freshItems.push(item);
      if (freshItems.length >= CONFIG.maxArticlesPerRun) break;
    }
  }

  const newlyAdded = [];
  for (let i = 0; i < freshItems.length; i++) {
    const item = freshItems[i];
    const { body, image } = await fetchFullArticle(item.link, item.summaryText, item.image);

    if (!body) {
      seenSet.add(item.id);
      seenSet.add(item.linkHash);
      seenSet.add(item.titleHash);
      continue;
    }

    try {
      const { content, model } = await rewriteArticle({ ...item, body }, apiKey);
      newlyAdded.push({
        id: item.id,
        title: item.title,
        content,
        source: item.source,
        link: item.link,
        image,
        publishedAt: formatDhakaTime(item.pubDate),
        timestamp: item.timestamp || Date.now(),
        modelUsed: model,
      });
      seenSet.add(item.id);
      seenSet.add(item.linkHash);
      seenSet.add(item.titleHash);
      console.log(`✅ Rewritten [${item.source} | ${model}]: ${item.title}`);
    } catch (err) {
      console.error(`❌ Failed (${item.title}): ${err.message}`);
    }

    if (i < freshItems.length - 1) {
      await sleep(CONFIG.delayBetweenArticlesMs);
    }
  }

  const mergedNews = [...newlyAdded, ...existingNews].slice(0, CONFIG.maxStoredNews);
  const updatedSeen = [...seenSet].slice(-CONFIG.maxSeenHashes);

  await fs.writeFile(NEWS_FILE, JSON.stringify(mergedNews, null, 2), 'utf8');
  await fs.writeFile(SEEN_FILE, JSON.stringify(updatedSeen, null, 2), 'utf8');

  console.log(`Done. Added ${newlyAdded.length} new articles. Total in news.json: ${mergedNews.length}`);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
