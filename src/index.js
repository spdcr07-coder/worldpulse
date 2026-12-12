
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

async function syncFeeds(env) {
  const sources = await env.DB.prepare(
    "SELECT id, name, feed_url, category FROM news_sources WHERE enabled = 1"
  ).all();

  let added = 0;
  let failed = 0;

  for (const source of sources.results || []) {
    try {
      if (!validUrl(source.feed_url)) {
        failed++;
        continue;
      }

      const response = await fetch(source.feed_url, {
        headers: {
          "User-Agent": "WorldPulseNewsAggregator/1.0",
          "Accept": "application/rss+xml, application/xml, text/xml"
        },
        redirect: "follow"
      });

      if (!response.ok) {
        failed++;
        continue;
      }

      const xml = await response.text();
      const items = xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || [];

      for (const item of items.slice(0, 15)) {
        const title = getTag(item, "title");
        const link = getTag(item, "link");

        const description =
          getTag(item, "description") ||
          getTag(item, "content:encoded");

        const date =
          getTag(item, "pubDate") ||
          getTag(item, "dc:date");

        if (!title || !link || !validUrl(link)) continue;

        const published = date
          ? new Date(date)
          : new Date();

        const publishedAt = Number.isNaN(published.getTime())
          ? new Date().toISOString()
          : published.toISOString();

        const result = await env.DB.prepare(`
          INSERT OR IGNORE INTO news
          (title, description, category, source_name,
           source_url, published_at, status)
          VALUES (?, ?, ?, ?, ?, ?, 'published')
        `).bind(
          title.slice(0, 500),
          description.slice(0, 2000),
          source.category || "World",
          source.name,
          link,
          publishedAt
        ).run();

        if (result.meta && result.meta.changes > 0) {
          added++;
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
               source_name, source_url, published_at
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
