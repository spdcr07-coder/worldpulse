function cleanText(value = "") {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16))
    )
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getTag(xml, tag) {
  const match = xml.match(
    new RegExp("<" + tag + "\\b[^>]*>([\\s\\S]*?)<\\/" + tag + ">", "i")
  );
  return match ? cleanText(match[1]) : "";
}

function validUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function extractLink(item) {
  const link = getTag(item, "link");
  if (validUrl(link)) return link;

  const match = item.match(
    /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i
  );

  if (match && validUrl(match[1])) return match[1];

  return "";
}

function extractImage(item) {
  const patterns = [
    /<(?:media:content|media:thumbnail|enclosure)\b[^>]*\burl=["']([^"']+)["']/i,
    /<img\b[^>]*\bsrc=["']([^"']+)["']/i,
    /<img\b[^>]*\bdata-src=["']([^"']+)["']/i,
    /<image\b[^>]*>[\s\S]*?<url>([\s\S]*?)<\/url>/i
  ];

  for (const pattern of patterns) {
    const match = item.match(pattern);

    if (match) {
      const imageUrl = cleanText(match[1]);

      if (validUrl(imageUrl)) return imageUrl;
    }
  }

  return "";
}

async function syncFeeds(env) {
  const sources = await env.DB.prepare(
    `SELECT id, name, feed_url, category, language, country
     FROM news_sources WHERE enabled = 1`
  ).all();

  let added = 0;
  let updated = 0;
  let failed = 0;

  for (const source of sources.results || []) {
    try {
      if (!validUrl(source.feed_url)) {
        failed++;
        continue;
      }

      const response = await fetch(source.feed_url, {
        headers: {
          "User-Agent": "Mozilla/5.0 WorldPulseNewsAggregator/1.0",
          "Accept": "application/rss+xml, application/xml, text/xml"
        },
        redirect: "follow"
      });

      if (!response.ok) {
        failed++;
        continue;
      }

      const xml = await response.text();

      let items = xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || [];

      if (items.length === 0) {
        items = xml.match(/<entry\b[^>]*>[\s\S]*?<\/entry>/gi) || [];
      }

      for (const item of items.slice(0, 15)) {
        const title = getTag(item, "title");
        const link = extractLink(item);

        const description =
          getTag(item, "description") ||
          getTag(item, "summary") ||
          getTag(item, "content:encoded") ||
          getTag(item, "content");

        const date =
          getTag(item, "pubDate") ||
          getTag(item, "published") ||
          getTag(item, "updated") ||
          getTag(item, "dc:date");

        const imageUrl = extractImage(item);

        if (!title || !link || !validUrl(link)) continue;

        const published = date ? new Date(date) : new Date();

        const publishedAt = Number.isNaN(published.getTime())
          ? new Date().toISOString()
          : published.toISOString();

        const language = source.language || "en";
        const country = source.country || "Global";

        const result = await env.DB.prepare(`
          INSERT OR IGNORE INTO news
          (title, description, category, source_name,
           source_url, image_url, published_at, status,
           language, country)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'published', ?, ?)
        `).bind(
          title.slice(0, 500),
          description.slice(0, 2000),
          source.category || "World",
          source.name,
          link,
          imageUrl || null,
          publishedAt,
          language,
          country
        ).run();

        if (result.meta && result.meta.changes > 0) {
          added++;
        }

        // پہلے سے موجود خبر کی معلومات بھی اپڈیٹ کریں
        const updateResult = await env.DB.prepare(`
          UPDATE news
          SET
            image_url = COALESCE(image_url, ?),
            language = COALESCE(language, ?),
            country = COALESCE(country, ?)
          WHERE source_url = ?
            AND (
              image_url IS NULL
              OR language IS NULL
              OR country IS NULL
            )
        `).bind(
          imageUrl || null,
          language,
          country,
          link
        ).run();

        if (updateResult.meta && updateResult.meta.changes > 0) {
          updated += updateResult.meta.changes;
        }
      }
    } catch (error) {
      failed++;
      console.error("Feed error:", source.name, String(error));
    }
  }

  return {
    success: true,
    added,
    updated,
    failed
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/test") {
      const result = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM news"
      ).first();

      return Response.json({
        success: true,
        message: "WorldPulse Database Connected!",
        totalNews: result.total
      });
    }

    if (url.pathname === "/api/news") {
      const result = await env.DB.prepare(`
        SELECT id, title, description, category,
               source_name, source_url, image_url,
               published_at, language, country,
               translated_title, translated_description
        FROM news
        WHERE status = 'published'
        ORDER BY published_at DESC
        LIMIT 50
      `).all();

      return Response.json({
        success: true,
        news: result.results
      });
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(syncFeeds(env));
  }
};
