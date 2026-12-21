// Public settings for the page. No secrets here: the Crawlora key lives only in the Worker and in GitHub Actions.
window.RACING_CONFIG = {
  // Cloudflare Worker that proxies tap-to-refresh (one race per tap, 2 Crawlora credits, cached 60 s)
  workerUrl: "https://horseracing-proxy.usproblogger.workers.dev"
};
