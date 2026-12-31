import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';

const NEWS_FILE = path.resolve('news.json');
const SEEN_FILE = path.resolve('seen.json');

const CONFIG = {
  maxArticlesPerRun: 10,
  maxStoredNews: 60,
  maxSeenHashes: 1500,
  articleTimeoutMs: 12000,
  feedTimeoutMs: 15000,
  geminiTimeoutMs: 25000,
  delayBetweenArticlesMs: 4500,
  maxRetriesPerModel: 3,
  baseRetryDelayMs: 2500,
  maxWords: 500,
  timezone: 'Asia/Dhaka',
  geminiModels: [
    process.env.GEMINI_MODEL,
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-1.5-flash',
  ].filter(Boolean),
};

const FEEDS = [
  { name: 'প্রথম আলো', url: 'https://www.prothomalo.com/feed/' },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeUrl(rawUrl = '') {
  try {
    const u = new URL(rawUrl.trim());
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid'].forEach((p) =>
      u.searchParams.delete(p)
    );
    u.hash = '';
    return u.toString().replace(/\/+$/, '').toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

function makeArticleKey(item) {
  const guid = (item.guid || '').trim().toLowerCase();
  const link = normalizeUrl(item.link || '');
  const base = guid || link || `${item.title || ''}|${item.pubDate || ''}`;
  return crypto.createHash('sha256').update(base).digest('hex');
}

function decodeEntities(str = '') {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function getTag(xml, tagName) {
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = xml.match(regex);
  return match ? decodeEntities(match[1]) : '';
}

function extractImageFromXml(itemXml) {
  const mediaMatch = itemXml.match(/<(?:media:content|media:thumbnail|enclosure)[^>]+url=["']([^"']+)["']/i);
  if (mediaMatch) return mediaMatch[1];
  const imgMatch = itemXml.match(/<img[^>]+src=["']([^"']+)["']/i);
  return imgMatch ? imgMatch[1] : '';
}

function parseRssItems(xml, sourceName) {
  const items = [];
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of itemMatches) {
    const title = getTag(block, 'title').replace(/<[^>]+>/g, '').trim();
    const link = getTag(block, 'link').trim();
    const guid = getTag(block, 'guid').trim();
    const pubDate = getTag(block, 'pubDate').trim();
    const encoded = getTag(block, 'content:encoded');
    const desc = getTag(block, 'description');
    const summaryText = (encoded || desc).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const image = extractImageFromXml(block);

    if (title && link) {
      items.push({ source: sourceName, title, link, guid, pubDate, summaryText, image });
    }
  }
  return items;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const signal = options.signal || AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...options, signal });
}

async function fetchFullArticle(url, fallbackText = '') {
  try {
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; AmaderBatiaghataNewsBot/1.1)',
          Accept: 'text/html,application/xhtml+xml',
        },
      },
      CONFIG.articleTimeoutMs
    );
    if (!res.ok) return fallbackText;
    const html = await res.text();
    const paragraphs = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => decodeEntities(m[1]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      .filter((p) => p.length > 45);

    const combined = paragraphs.slice(0, 12).join('\n\n');
    return combined.length > fallbackText.length ? combined : fallbackText;
  } catch (err) {
    console.warn(`⚠️ Article fetch fallback (${url}): ${err.name || err.message}`);
    return fallbackText;
  }
}

function limitWords(text = '', maxWords = CONFIG.maxWords) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return text.trim();
  return `${words.slice(0, maxWords).join(' ')}…`;
}

async function callGeminiWithRetry(prompt, apiKey) {
  for (const model of CONFIG.geminiModels) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

    for (let attempt = 1; attempt <= CONFIG.maxRetriesPerModel; attempt++) {
      try {
        const res = await fetchWithTimeout(
          endpoint,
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
          console.warn(`⚠️ Model ${model} returned 404; trying next fallback model.`);
          break;
        }

        if (res.status === 429 || res.status >= 500) {
          const retryAfterHeader = Number(res.headers.get('retry-after'));
          const backoff = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
            ? retryAfterHeader * 1000
            : CONFIG.baseRetryDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 800);

          console.warn(`⏳ Gemini ${res.status} on ${model} (attempt ${attempt}/${CONFIG.maxRetriesPerModel}). Waiting ${backoff}ms...`);
          await sleep(backoff);
          continue;
        }

        if (!res.ok) {
          const errBody = await res.text();
          throw new Error(`Gemini ${model} HTTP ${res.status}: ${errBody.slice(0, 200)}`);
        }

        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
        if (!text) throw new Error(`Empty response from ${model}`);
        return { text, model };
      } catch (err) {
        const isLast = attempt === CONFIG.maxRetriesPerModel;
        console.warn(`⚠️ ${model} attempt ${attempt} failed: ${err.message}`);
        if (!isLast) {
          await sleep(CONFIG.baseRetryDelayMs * attempt);
        }
      }
    }
  }
  throw new Error('All Gemini fallback models failed.');
}

async function rewriteNews(article, apiKey) {
  const prompt = [
    'নিচের সংবাদটি সহজ, নির্ভুল ও নিরপেক্ষ বাংলায় পুনর্লিখন করো।',
    'নিয়ম:',
    '- কোনো ভূমিকা, মন্তব্য বা হ্যাশট্যাগ দেবে না।',
    '- ফেসবুকে পড়ার উপযোগী ছোট ছোট প্যারাগ্রাফে সাজাও।',
    `- সর্বোচ্চ ${CONFIG.maxWords} শব্দের মধ্যে রাখো।`,
    `শিরোনাম: ${article.title}`,
    `মূল তথ্য: ${article.body.slice(0, 4500)}`,
  ].join('\n');

  const { text, model } = await callGeminiWithRetry(prompt, apiKey);
  return { rewritten: limitWords(text, CONFIG.maxWords), model };
}

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatDhakaTime(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  return new Intl.DateTimeFormat('bn-BD', {
    timeZone: CONFIG.timezone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(valid);
}

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('Missing GEMINI_API_KEY environment variable.');
  }

  const existingNews = await readJsonSafe(NEWS_FILE, []);
  const seenData = await readJsonSafe(SEEN_FILE, []);

  const seenSet = new Set(Array.isArray(seenData) ? seenData : []);
  for (const n of existingNews) {
    if (n.id) seenSet.add(n.id);
    if (n.link) seenSet.add(crypto.createHash('sha256').update(normalizeUrl(n.link)).digest('hex'));
  }

  const candidates = [];
  for (const feed of FEEDS) {
    try {
      const res = await fetchWithTimeout(feed.url, {}, CONFIG.feedTimeoutMs);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      const parsed = parseRssItems(xml, feed.name);
      candidates.push(...parsed);
    } catch (err) {
      console.warn(`⚠️ Feed error (${feed.name}): ${err.message}`);
    }
  }

  const batchKeys = new Set();
  const freshItems = [];
  for (const item of candidates) {
    const id = makeArticleKey(item);
    const linkHash = crypto.createHash('sha256').update(normalizeUrl(item.link)).digest('hex');
    if (seenSet.has(id) || seenSet.has(linkHash) || batchKeys.has(id) || batchKeys.has(linkHash)) {
      continue;
    }
    batchKeys.add(id);
    freshItems.push({ ...item, id, linkHash });
    if (freshItems.length >= CONFIG.maxArticlesPerRun) break;
  }

  const newlyProcessed = [];
  for (let i = 0; i < freshItems.length; i++) {
    const item = freshItems[i];
    const body = await fetchFullArticle(item.link, item.summaryText);
    if (!body) {
      seenSet.add(item.id);
      seenSet.add(item.linkHash);
      continue;
    }

    try {
      const { rewritten, model } = await rewriteNews({ ...item, body }, apiKey);
      newlyProcessed.push({
        id: item.id,
        title: item.title,
        content: rewritten,
        source: item.source,
        link: item.link,
        image: item.image,
        publishedAt: formatDhakaTime(item.pubDate),
        modelUsed: model,
      });
      seenSet.add(item.id);
      seenSet.add(item.linkHash);
      console.log(`✅ Rewritten [${model}]: ${item.title}`);
    } catch (err) {
      console.error(`❌ Failed rewriting (${item.title}): ${err.message}`);
    }

    if (i < freshItems.length - 1) {
      await sleep(CONFIG.delayBetweenArticlesMs);
    }
  }

  const mergedNews = [...newlyProcessed, ...existingNews].slice(0, CONFIG.maxStoredNews);
  const updatedSeen = [...seenSet].slice(-CONFIG.maxSeenHashes);

  await fs.writeFile(NEWS_FILE, JSON.stringify(mergedNews, null, 2), 'utf8');
  await fs.writeFile(SEEN_FILE, JSON.stringify(updatedSeen, null, 2), 'utf8');

  console.log(`Done. Added ${newlyProcessed.length} new items. Total stored: ${mergedNews.length}`);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
