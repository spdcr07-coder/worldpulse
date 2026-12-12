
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

    return env.ASSETS.fetch(request);
  }
};

