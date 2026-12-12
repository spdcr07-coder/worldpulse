
const LANGUAGES = [
  "en", "ur", "pa", "zh", "de", "it", "pt",
  "ja", "ko", "hi", "fr", "es", "ar", "tr", "ru"
];

const MODEL = "@cf/meta/m2m100-1.2b";
const MAX_TRANSLATIONS_PER_RUN = 2;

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

  return match && validUrl(match[1]) ? match[1] : "";
}

function extractImage(item) {
  const match = item.match(
    /<media:thumbnail\b[^>]*\burl=["']([^"']+)["'][^>]*\/?>/i
  );
  return match ? match[1].trim() : null;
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

      if (!items.length) {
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

        const language = (source.language || "en").toLowerCase();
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

        if (result.meta?.changes > 0) added++;

        const updateResult = await env.DB.prepare(`
          UPDATE news
          SET image_url = COALESCE(image_url, ?),
              language = COALESCE(language, ?),
              country = COALESCE(country, ?)
          WHERE source_url = ?
            AND (image_url IS NULL OR language IS NULL OR country IS NULL)
        `).bind(
          imageUrl || null,
          language,
          country,
          link
        ).run();

        if (updateResult.meta?.changes > 0) {
          updated += updateResult.meta.changes;
        }
      }
    } catch (error) {
      failed++;
      console.error("Feed error:", source.name, String(error));
    }
  }

  return { success: true, added, updated, failed };
}

async function setupTranslationControl(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS translation_control (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      pause_until TEXT,
      last_error TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  await env.DB.prepare(`
    INSERT OR IGNORE INTO translation_control (id, pause_until)
    VALUES (1, NULL)
  `).run();
}

async function enqueueTranslations(env) {
  const languageValues = LANGUAGES
    .map(language => `SELECT '${language}' AS lang`)
    .join(" UNION ALL ");

  await env.DB.prepare(`
    INSERT OR IGNORE INTO news_translations
      (news_id, target_language, status)
    SELECT n.id, languages.lang, 'pending'
    FROM news n
    CROSS JOIN (${languageValues}) languages
    WHERE LOWER(COALESCE(n.language, 'en')) != languages.lang
      AND n.status = 'published'
      AND n.id IN (
        SELECT id FROM news
        WHERE status = 'published'
        ORDER BY published_at DESC
        LIMIT 200
      )
  `).run();
}

function isQuotaError(error) {
  const message = String(
    error?.message || error || ""
  ).toLowerCase();

  return (
    message.includes("3036") ||
    message.includes("10,000 neurons") ||
    message.includes("daily free allocation")
  );
}

function nextUtcReset() {
  const now = new Date();

  return new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    5
  )).toISOString();
}

async function translateText(env, text, source, target) {
  if (!text || !text.trim()) return "";

  const result = await env.AI.run(MODEL, {
    text: text.slice(0, 2000),
    source_lang: source,
    target_lang: target
  });

  if (!result?.translated_text) {
    throw new Error("Translation returned no text");
  }

  return result.translated_text;
}

async function processTranslations(env) {
  await setupTranslationControl(env);

  const control = await env.DB.prepare(
    "SELECT pause_until FROM translation_control WHERE id = 1"
  ).first();

  if (control?.pause_until) {
    if (Date.now() < new Date(control.pause_until).getTime()) {
      return { paused: true, reason: "Daily AI limit reached" };
    }

    await env.DB.prepare(`
      UPDATE translation_control
      SET pause_until = NULL,
          last_error = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = 1
    `).run();
  }

  const jobs = await env.DB.prepare(`
    SELECT t.id AS translation_id,
           t.target_language,
           n.id AS news_id,
           n.title,
           n.description,
           n.language
    FROM news_translations t
    JOIN news n ON n.id = t.news_id
    WHERE t.status = 'pending'
    ORDER BY t.id ASC
    LIMIT ?
  `).bind(MAX_TRANSLATIONS_PER_RUN).all();

  let completed = 0;

  for (const job of jobs.results || []) {
    try {
      const source = (job.language || "en").toLowerCase();
      const target = job.target_language;

      if (source === target) {
        await env.DB.prepare(`
          UPDATE news_translations
          SET status = 'completed',
              translated_title = ?,
              translated_description = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).bind(
          job.title,
          job.description || "",
          job.translation_id
        ).run();

        completed++;
        continue;
      }

      const translatedTitle = await translateText(
        env, job.title, source, target
      );

      const translatedDescription = job.description
        ? await translateText(env, job.description, source, target)
        : "";

      await env.DB.prepare(`
        UPDATE news_translations
        SET translated_title = ?,
            translated_description = ?,
            status = 'completed',
            error_message = NULL,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).bind(
        translatedTitle,
        translatedDescription,
        job.translation_id
      ).run();

      completed++;

    } catch (error) {
      console.error("Translation error:", String(error));

      if (isQuotaError(error)) {
        const pauseUntil = nextUtcReset();

        await env.DB.prepare(`
          UPDATE translation_control
          SET pause_until = ?,
              last_error = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = 1
        `).bind(
          pauseUntil,
          String(error).slice(0, 500)
        ).run();

        break;
      }

      await env.DB.prepare(`
        UPDATE news_translations
        SET error_message = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).bind(
        String(error).slice(0, 500),
        job.translation_id
      ).run();
    }
  }

  return { completed };
}

async function runScheduled(env) {
  await setupTranslationControl(env);

  const feedResult = await syncFeeds(env);
  await enqueueTranslations(env);

  const translationResult = await processTranslations(env);

  console.log("WorldPulse feeds:", feedResult);
  console.log("WorldPulse translations:", translationResult);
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

    if (url.pathname === "/api/translation-status") {
      await setupTranslationControl(env);

      const control = await env.DB.prepare(
        "SELECT pause_until, last_error FROM translation_control WHERE id = 1"
      ).first();

      const counts = await env.DB.prepare(`
        SELECT status, COUNT(*) AS total
        FROM news_translations
        GROUP BY status
      `).all();

      return Response.json({
        success: true,
        control,
        counts: counts.results
      });
    }

    if (url.pathname === "/api/news") {
      const language = LANGUAGES.includes(
        (url.searchParams.get("lang") || "en").toLowerCase()
      )
        ? (url.searchParams.get("lang") || "en").toLowerCase()
        : "en";

      const result = await env.DB.prepare(`
        SELECT n.id,
               COALESCE(t.translated_title, n.title) AS title,
               COALESCE(t.translated_description, n.description) AS description,
               n.category,
               n.source_name,
               n.source_url,
               n.image_url,
               n.published_at,
               n.language,
               n.country,
               t.translated_title,
               t.translated_description,
               COALESCE(t.status, 'pending') AS translation_status
        FROM news n
        LEFT JOIN news_translations t
          ON t.news_id = n.id
         AND t.target_language = ?
        WHERE n.status = 'published'
        ORDER BY n.published_at DESC
        LIMIT 50
      `).bind(language).all();

      return Response.json({
        success: true,
        language,
        news: result.results
      });
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  }
};
