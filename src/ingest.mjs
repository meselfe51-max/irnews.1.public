import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { XMLParser } from 'fast-xml-parser';
import { createHash } from 'node:crypto';
import { getText, cleanText, getRssCategory, fetchPageCategory } from './source-category.mjs';

const databaseUrl = process.env.DATABASE_URL;
const forceFetch = process.env.FORCE_FETCH === 'true';

if (!databaseUrl) {
  throw new Error('DATABASE_URL تنظیم نشده است.');
}

const sql = postgres(databaseUrl, {
  ssl: 'require',
  max: 1,
  connect_timeout: 15,
  prepare: false,
});

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
});

const SOURCES = JSON.parse(
  readFileSync(new URL('../sources.json', import.meta.url), 'utf8')
);

if (!Array.isArray(SOURCES)) {
  throw new Error('ساختار sources.json باید آرایه باشد.');
}

for (const source of SOURCES) {
  if (!source.name || !source.rss_url || !/^https?:\/\//i.test(source.rss_url)) {
    throw new Error(`تنظیم منبع نامعتبر است: ${source.name || 'بدون نام'}`);
  }
}

function getImage(item, articleUrl) {
  const mediaEntries = [
    item.enclosure,
    item['media:content'],
    item['media:thumbnail'],
  ].flat(Infinity);

  const candidates = mediaEntries.map((entry) => {
    if (typeof entry === 'string') return entry;
    if (!entry || typeof entry !== 'object') return null;
    return entry['@_url'] || entry.url || null;
  });

  const html = [
    getText(item.description),
    getText(item['content:encoded']),
  ].join(' ');
  const match = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  if (match?.[1]) candidates.push(match[1]);

  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try {
      const url = new URL(candidate.trim(), articleUrl);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return url.href;
      }
    } catch {
      // Ignore malformed image references and keep checking other candidates.
    }
  }

  return null;
}

function parseDate(value) {
  if (!value) return null;

  const date = new Date(getText(value));

  return Number.isNaN(date.getTime()) ? null : date;
}

function getItems(data) {
  const items = data?.rss?.channel?.item;

  if (!items) return [];

  return Array.isArray(items) ? items : [items];
}

async function ensureSources() {
  for (const source of SOURCES) {
    await sql`
      INSERT INTO sources (name, rss_url, enabled, interval_minutes)
      VALUES (
        ${source.name},
        ${source.rss_url},
        ${source.enabled !== false},
        ${source.interval_minutes || 15}
      )
      ON CONFLICT (rss_url)
      DO UPDATE SET
        name = EXCLUDED.name,
        enabled = EXCLUDED.enabled,
        interval_minutes = EXCLUDED.interval_minutes
    `;
  }
}

async function saveArticle(source, item) {
  const title = cleanText(item.title);
  const link = getText(item.link).trim();

  const body = cleanText(
    item['content:encoded'] ||
    item.description ||
    item.summary
  );

  if (!title || !link || !/^https?:\/\//i.test(link)) {
    return false;
  }

  const imageUrl = getImage(item, link);

  const publishedAt = parseDate(
    item.pubDate || item.published || item.updated
  );

  const rssCategory = getRssCategory(item);

  const contentHash = createHash('sha256')
    .update(`${title}\n${body}`)
    .digest('hex');

  const result = await sql`
    INSERT INTO articles (
      source_id,
      source_url,
      title,
      body_original,
      image_url,
      source_published_at,
      fetched_at,
      status,
      rewrite_state,
      content_hash,
      source_category
    )
    VALUES (
      ${source.id},
      ${link},
      ${title},
      ${body || title},
      ${imageUrl},
      ${publishedAt},
      NOW(),
      'pending',
      'none',
      ${contentHash},
      ${rssCategory}
    )
    ON CONFLICT (source_url) DO NOTHING
    RETURNING id
  `;

  if (result.length === 0) {
    return { inserted: false, hasSourceCategory: Boolean(rssCategory) };
  }

  let sourceCategory = rssCategory;

  if (!sourceCategory) {
    try {
      sourceCategory = await fetchPageCategory(link);

      if (sourceCategory) {
        await sql`
          UPDATE articles
          SET source_category = ${sourceCategory}
          WHERE id = ${result[0].id}
            AND (source_category IS NULL OR BTRIM(source_category) = '')
        `;
      }
    } catch (error) {
      console.warn(
        `خبر ذخیره شد اما دریافت دسته‌بندی ناموفق بود: ${link} | ${error.message}`
      );
    }
  }

  return {
    inserted: true,
    hasSourceCategory: Boolean(sourceCategory),
  };
}

async function fetchRssWithRetry(url, attempts = 3) {
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30000),
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
          Accept: 'application/rss+xml, application/xml, text/xml',
        },
      });

      if (response.ok) return response;

      const retryable = [408, 425, 429, 500, 502, 503, 504].includes(response.status);
      const error = new Error(`HTTP ${response.status}`);
      if (!retryable || attempt === attempts) throw error;
      lastError = error;
    } catch (error) {
      lastError = error;
      if (attempt === attempts || /^HTTP 4(?!08|25|29)\d$/.test(error.message)) {
        throw error;
      }
    }

    const delayMs = 1500 * attempt;
    console.warn(`تلاش RSS شماره ${attempt} ناموفق بود؛ ${delayMs}ms دیگر تلاش می‌شود: ${lastError.message}`);
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }

  throw lastError || new Error('دریافت RSS ناموفق بود.');
}

async function fetchSource(source) {
  console.log(`\nدر حال دریافت: ${source.name}`);

  try {
    const response = await fetchRssWithRetry(source.rss_url);

    const xml = await response.text();
    const data = parser.parse(xml);
    const items = getItems(data);

    if (!items.length) {
      throw new Error('هیچ خبر RSS پیدا نشد.');
    }

    let inserted = 0;
    let withSourceCategory = 0;
    let itemFailures = 0;

    // Fetch missing page categories in small parallel batches. Database
    // operations remain safe on the single pooled connection, while slow
    // publisher pages no longer serialize every item in a feed.
    const itemConcurrency = 5;
    for (let offset = 0; offset < items.length; offset += itemConcurrency) {
      const batch = items.slice(offset, offset + itemConcurrency);
      const results = await Promise.allSettled(batch.map(item => saveArticle(source, item)));
      for (const result of results) {
        if (result.status === 'rejected') {
          itemFailures++;
          console.error(
            `خطا در ذخیره یک خبر از ${source.name}: `,
            result.reason instanceof Error ? result.reason.message : 'unknown error'
          );
          continue;
        }
        const saved = result.value;
        if (!saved?.inserted) continue;
        inserted++;
        if (saved.hasSourceCategory) withSourceCategory++;
      }
    }

    await sql`
      UPDATE sources
      SET
        last_checked_at = NOW(),
        last_status = ${itemFailures ? 'error' : 'ok'},
        fail_count = CASE WHEN ${itemFailures > 0} THEN fail_count + 1 ELSE 0 END
      WHERE id = ${source.id}
    `;

    console.log(
      `پایان دریافت: ${source.name} | ` +
      `خبرهای فید: ${items.length} | ` +
      `خبرهای جدید: ${inserted} | ` +
      `دارای دسته منبع (RSS یا صفحه خبر): ${withSourceCategory} | ` +
      `خطای ذخیره: ${itemFailures}`
    );
  } catch (error) {
    await sql`
      UPDATE sources
      SET
        last_checked_at = NOW(),
        last_status = 'error',
        fail_count = fail_count + 1
      WHERE id = ${source.id}
    `;

    console.error(`خطا در ${source.name}:`, error.message);
  }
}

async function main() {
  try {
    await ensureSources();

    const sources = await sql`
      SELECT id, name, rss_url
      FROM sources
      WHERE enabled = true
        AND (
          ${forceFetch}
          OR last_checked_at IS NULL
          OR last_checked_at <=
             NOW() - make_interval(mins => interval_minutes)
        )
      ORDER BY id
    `;

    console.log(`تعداد منابع آماده دریافت: ${sources.length}`);

    for (const source of sources) {
      await fetchSource(source);
    }

    const [stats] = await sql`
      SELECT
        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_articles,
        COUNT(*)::int AS total_articles,
        COUNT(*) FILTER (
          WHERE source_category IS NOT NULL
            AND source_category <> ''
        )::int AS articles_with_source_category
      FROM articles
    `;

    console.log('\nآمار دیتابیس:');
    console.log(JSON.stringify(stats, null, 2));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch(error => {
  console.error('خطای اصلی Worker:', error.message);
  process.exitCode = 1;
});
