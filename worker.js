export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    // 1. Configuration Page
    if (path === "/" || path === "/configure") {
      return new Response(getConfigHtml(url.origin), {
        headers: { ...cors, "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // 2. Parse /:config/...
    const parts = path.split("/").filter(Boolean);
    if (parts.length < 2) {
      return new Response("Not Found", { status: 404, headers: cors });
    }

    const configStr = parts[0];
    const cfg = decodeConfig(configStr);
    const route = parts[1];

    // 3. Manifest Endpoint
    if (route === "manifest.json") {
      const manifest = {
        id: "community.subsextended." + simpleHash(cfg.name + cfg.lang),
        version: "1.0.0",
        name: cfg.name || "Subs Extended",
        description: `Extended subtitles (${cfg.lang.toUpperCase()}) with Info Cards, Recaps, Show Status & Ad Cleaning.`,
        resources: ["subtitles"],
        types: ["movie", "series"],
        idPrefixes: ["tt"],
        catalogs: [],
        behaviorHints: { configurable: true, configurationRequired: false },
      };
      return new Response(JSON.stringify(manifest), {
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    // 4. Subtitles List Endpoint
    if (route === "subtitles" && parts.length >= 4) {
      const type = parts[2];
      const rawId = decodeURIComponent(parts[3].replace(/\.json$/, ""));
      const subs = await fetchSubtitles(type, rawId, cfg, url.origin, configStr);
      return new Response(JSON.stringify({ subtitles: subs }), {
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    // 5. Subtitle Proxy & Injector Endpoint
    if (route === "sub") {
      const subUrl = url.searchParams.get("u");
      const type = url.searchParams.get("t");
      const rawId = url.searchParams.get("id");
      if (!subUrl) return new Response("Missing url", { status: 400, headers: cors });

      const processedSrt = await processSubtitle(subUrl, type, rawId, cfg);
      return new Response(processedSrt, {
        headers: {
          ...cors,
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    return new Response("Not Found", { status: 404, headers: cors });
  },
};

// ---------------- CONFIG HELPERS ----------------

function decodeConfig(str) {
  const defaults = {
    name: "Subs Extended",
    wyzieKey: "",
    lang: "en",
    sdh: "prioritize", // prioritize | only | exclude
    limit: 10,
    incInfo: true,
    incCast: true,
    incStatus: true,
    incRecap: true,
    incSongs: true,
    excAds: true,
    excWeird: true,
    excLyrics: false,
  };
  try {
    const json = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
    return { ...defaults, ...JSON.parse(json) };
  } catch {
    return defaults;
  }
}

function simpleHash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

// ---------------- SUBTITLE FETCHING ----------------

async function fetchSubtitles(type, rawId, cfg, origin, configStr) {
  const [imdbId, season, episode] = rawId.split(":");
  let results = [];

  // Primary: Wyzie Subs (1,000 req/day free with key)
  if (cfg.wyzieKey && cfg.wyzieKey.trim()) {
    try {
      const q = new URLSearchParams({
        id: imdbId,
        language: cfg.lang,
        key: cfg.wyzieKey.trim(),
      });
      if (type === "series" && season && episode) {
        q.set("season", season);
        q.set("episode", episode);
      }
      const res = await fetch(`https://sub.wyzie.io/search?${q.toString()}`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          results.push(
            ...data.map((s, i) => ({
              id: `wyz-${i}-${s.id || i}`,
              url: s.url,
              lang: s.language || cfg.lang,
              isSDH: Boolean(s.isHearingImpaired),
              source: "Wyzie",
            }))
          );
        }
      }
    } catch {}
  }

  // Fallback / Supplement: OpenSubtitles v3 (No key required)
  if (results.length < cfg.limit) {
    try {
      const osRes = await fetch(
        `https://opensubtitles-v3.strem.io/subtitles/${type}/${encodeURIComponent(rawId)}.json`
      );
      if (osRes.ok) {
        const osData = await osRes.json();
        const langMap = { en: "eng", hi: "hin", te: "tel", ta: "tam", es: "spa", fr: "fre", de: "ger" };
        const target3 = langMap[cfg.lang] || cfg.lang;
        const filtered = (osData.subtitles || []).filter(
          (s) => s.lang === target3 || s.lang === cfg.lang
        );
        results.push(
          ...filtered.map((s, i) => ({
            id: `os3-${i}-${s.id || i}`,
            url: s.url,
            lang: s.lang,
            isSDH: /sdh|hi|hearing/i.test(s.id || s.url || ""),
            source: "OSv3",
          }))
        );
      }
    } catch {}
  }

  // SDH Filtering & Sorting
  if (cfg.sdh === "only") {
    results = results.filter((r) => r.isSDH);
  } else if (cfg.sdh === "exclude") {
    results = results.filter((r) => !r.isSDH);
  } else if (cfg.sdh === "prioritize") {
    results.sort((a, b) => Number(b.isSDH) - Number(a.isSDH));
  }

  // Apply Max Limit (5, 10, 15, or 20)
  const capped = results.slice(0, Number(cfg.limit) || 10);

  return capped.map((sub, idx) => {
    const proxyUrl = `${origin}/${configStr}/sub?u=${encodeURIComponent(sub.url)}&t=${type}&id=${encodeURIComponent(rawId)}`;
    return {
      id: `${sub.source}-${idx}${sub.isSDH ? "-SDH" : ""}`,
      url: proxyUrl,
      lang: sub.lang,
    };
  });
}

// ---------------- SUBTITLE PROCESSING & INJECTION ----------------

async function processSubtitle(subUrl, type, rawId, cfg) {
  const [subRes, metaCards] = await Promise.all([
    fetch(subUrl).then((r) => r.text()).catch(() => ""),
    buildInfoCards(type, rawId, cfg),
  ]);

  if (!subRes) return "1\n00:00:01,000 --> 00:00:05,000\nSubtitle failed to load.\n";

  // Convert basic VTT to SRT if needed
  let text = subRes.replace(/\r\n/g, "\n").replace(/^WEBVTT[^\n]*\n+/, "");
  const blocks = text.split(/\n{2,}/).filter((b) => b.includes("-->"));

  const adRegex = /(opensubtitles|subscene|yify|addic7ed|subdl|synced\s*(and|&)?\s*corrected|www\.|https?:\/\/|advertise your product|support us and become vip)/i;

  const cleanedCues = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx === -1) continue;

    const timing = lines[timeIdx].replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, "$1,$2");
    let body = lines.slice(timeIdx + 1).join("\n").trim();

    if (cfg.excAds && adRegex.test(body)) continue;
    if (cfg.excLyrics && /[♪♫]/.test(body)) continue;

    if (cfg.excWeird) {
      body = body.replace(/\{\\[^}]+\}/g, "").replace(/<\/?font[^>]*>/gi, "").trim();
    }

    if (cfg.incSongs && !cfg.excLyrics && /[♪♫]|\[music|\[song|playing\]/i.test(body)) {
      if (!body.startsWith("🎵")) body = "🎵 " + body;
    }

    if (!body) continue;
    cleanedCues.push({ timing, body });
  }

  // Prepend Info / Status / Cast / Recap cards at the start (non-intrusive 4s intervals)
  const finalCues = [];
  let cursorSec = 1;
  for (const card of metaCards) {
    const start = secToSrt(cursorSec);
    const end = secToSrt(cursorSec + 4.5);
    finalCues.push({ timing: `${start} --> ${end}`, body: card });
    cursorSec += 5;
  }

  finalCues.push(...cleanedCues);

  return finalCues
    .map((c, i) => `${i + 1}\n${c.timing}\n${c.body}`)
    .join("\n\n");
}

function secToSrt(sec) {
  const hrs = String(Math.floor(sec / 3600)).padStart(2, "0");
  const mins = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
  const secs = String(Math.floor(sec % 60)).padStart(2, "0");
  const ms = String(Math.floor((sec % 1) * 1000)).padStart(3, "0");
  return `${hrs}:${mins}:${secs},${ms}`;
}

async function buildInfoCards(type, rawId, cfg) {
  const cards = [];
  if (!cfg.incInfo && !cfg.incCast && !cfg.incStatus && !cfg.incRecap) return cards;

  const [imdbId, seasonStr, epStr] = rawId.split(":");
  const season = Number(seasonStr);
  const episode = Number(epStr);

  // Fetch Cinemeta (Movies & Series)
  try {
    const cmRes = await fetch(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`);
    if (cmRes.ok) {
      const { meta } = await cmRes.json();
      if (meta) {
        if (cfg.incInfo) {
          const rating = meta.imdbRating ? `⭐ ${meta.imdbRating}/10` : "";
          const year = meta.releaseInfo || meta.year || "";
          const runtime = meta.runtime ? `• ${meta.runtime}` : "";
          cards.push(`🎬 ${meta.name} (${year}) ${rating} ${runtime}`.trim());
        }
        if (cfg.incCast && Array.isArray(meta.cast) && meta.cast.length) {
          cards.push(`🎭 Cast: ${meta.cast.slice(0, 4).join(", ")}`);
        }
      }
    }
  } catch {}

  // Fetch TVMaze for Series Status (Cancelled/Ended) & Previous Episode Recap
  if (type === "series" && (cfg.incStatus || cfg.incRecap)) {
    try {
      const tvRes = await fetch(
        `https://api.tvmaze.com/lookup/shows?imdb=${imdbId}`
      );
      if (tvRes.ok) {
        const show = await tvRes.json();
        if (cfg.incStatus && show.status) {
          const badge =
            show.status === "Ended"
              ? "🔴 Show Status: Ended / Cancelled"
              : show.status === "Running"
              ? "🟢 Show Status: Running"
              : `🟡 Show Status: ${show.status}`;
          cards.push(badge);
        }

        if (cfg.incRecap && season && episode > 1 && show.id) {
          const prevRes = await fetch(
            `https://api.tvmaze.com/shows/${show.id}/episodebynumber?season=${season}&number=${episode - 1}`
          );
          if (prevRes.ok) {
            const prev = await prevRes.json();
            if (prev.summary) {
              const clean = prev.summary.replace(/<[^>]+>/g, "").trim();
              const shortRecap = clean.length > 140 ? clean.slice(0, 137) + "..." : clean;
              cards.push(`⏪ Previously (S${season}E${episode - 1}): ${shortRecap}`);
            }
          }
        }
      }
    } catch {}
  }

  return cards;
}

// ---------------- CONFIGURATION UI ----------------

function getConfigHtml(origin) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Subtitles: Extended — Config</title>
<style>
  :root { --bg: #0f101a; --card: #191b2a; --accent: #f59e0b; --text: #f3f4f6; --muted: #9ca3af; --border: #2a2d43; }
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { background: var(--bg); color: var(--text); margin: 0; padding: 24px 16px; display: flex; justify-content: center; }
  .wrap { width: 100%; max-width: 520px; background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 24px; box-shadow: 0 12px 40px rgba(0,0,0,0.45); }
  h1 { margin: 0 0 4px; font-size: 1.6rem; }
  h1 span { color: var(--accent); }
  .sub { color: var(--muted); font-size: 0.9rem; margin-bottom: 20px; }
  .section { font-size: 0.75rem; font-weight: 700; letter-spacing: 0.08em; color: #34d399; margin: 20px 0 10px; text-transform: uppercase; }
  .section.exc { color: #f87171; }
  label.field { display: block; margin-bottom: 12px; font-size: 0.88rem; color: var(--muted); }
  input[type="text"], input[type="password"], select {
    width: 100%; margin-top: 6px; padding: 10px 12px; border-radius: 8px;
    border: 1px solid var(--border); background: #10121e; color: var(--text); font-size: 0.95rem;
  }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .chk { display: flex; align-items: center; gap: 10px; padding: 7px 0; cursor: pointer; font-size: 0.95rem; }
  .chk input { width: 18px; height: 18px; accent-color: var(--accent); cursor: pointer; }
  .preview { background: #090a10; border: 1px solid var(--border); border-radius: 10px; padding: 14px; text-align: center; margin: 16px 0; font-size: 0.9rem; line-height: 1.5; }
  .btn { width: 100%; padding: 13px; border: none; border-radius: 10px; font-size: 1rem; font-weight: 700; cursor: pointer; margin-top: 10px; }
  .btn-primary { background: var(--accent); color: #111; }
  .btn-secondary { background: #262940; color: var(--text); }
  .hint { font-size: 0.78rem; color: var(--muted); margin-top: 4px; }
  a { color: var(--accent); }
</style>
</head>
<body>
<div class="wrap">
  <h1>Subtitles: <span>Extended</span></h1>
  <div class="sub">Free Cloudflare Worker • Wyzie (1,000/day) + OpenSubtitles v3</div>

  <label class="field">Custom Addon Name
    <input type="text" id="name" value="Subs Extended" placeholder="e.g. My Extended Subs" />
  </label>

  <label class="field">Wyzie Subs API Key (Optional — 1,000 free/day)
    <input type="password" id="wyzieKey" placeholder="Paste key or leave blank for OpenSubtitles v3" />
    <div class="hint">Get a free key at <a href="https://sub.wyzie.io/redeem" target="_blank">sub.wyzie.io/redeem</a></div>
  </label>

  <div class="row">
    <label class="field">Language
      <select id="lang">
        <option value="en">English</option>
        <option value="te">Telugu</option>
        <option value="hi">Hindi</option>
        <option value="ta">Tamil</option>
        <option value="es">Spanish</option>
        <option value="fr">French</option>
      </select>
    </label>
    <label class="field">Max Subtitles
      <select id="limit">
        <option value="5">5 Max</option>
        <option value="10" selected>10 Max</option>
        <option value="15">15 Max</option>
        <option value="20">20 Max</option>
      </select>
    </label>
  </div>

  <label class="field">SDH (Hearing Impaired) Preference
    <select id="sdh">
      <option value="prioritize" selected>Prioritize SDH</option>
      <option value="only">Only SDH</option>
      <option value="exclude">Exclude SDH</option>
    </select>
  </label>

  <div class="preview" id="previewBox">
    🎬 Reacher (2022–) ⭐ 8.1/10<br/>
    🟢 Show Status: Running<br/>
    ⏪ Previously: Jack Reacher uncovers a deeper conspiracy...
  </div>

  <div class="section">Include in Subtitles</div>
  <label class="chk"><input type="checkbox" id="incInfo" checked /> Info card (Title, Year, IMDb Rating, Runtime)</label>
  <label class="chk"><input type="checkbox" id="incCast" checked /> Cast (Top Actors)</label>
  <label class="chk"><input type="checkbox" id="incStatus" checked /> Show Status (Cancelled / Ended / Running)</label>
  <label class="chk"><input type="checkbox" id="incRecap" checked /> Previous Episode Recap</label>
  <label class="chk"><input type="checkbox" id="incSongs" checked /> Highlight Song Playing / Music Cues (🎵)</label>

  <div class="section exc">Exclude / Clean</div>
  <label class="chk"><input type="checkbox" id="excAds" checked /> Advertising & Watermarks</label>
  <label class="chk"><input type="checkbox" id="excWeird" checked /> Strange Characters & HTML Tags</label>
  <label class="chk"><input type="checkbox" id="excLyrics" /> Song Lyrics</label>

  <button class="btn btn-primary" onclick="install()">Install in Stremio</button>
  <button class="btn btn-secondary" onclick="copyUrl()">Copy Manifest URL</button>
</div>

<script>
  var ORIGIN = "${origin}";
  function buildUrl(protocol) {
    var cfg = {
      name: document.getElementById("name").value.trim() || "Subs Extended",
      wyzieKey: document.getElementById("wyzieKey").value.trim(),
      lang: document.getElementById("lang").value,
      sdh: document.getElementById("sdh").value,
      limit: Number(document.getElementById("limit").value),
      incInfo: document.getElementById("incInfo").checked,
      incCast: document.getElementById("incCast").checked,
      incStatus: document.getElementById("incStatus").checked,
      incRecap: document.getElementById("incRecap").checked,
      incSongs: document.getElementById("incSongs").checked,
      excAds: document.getElementById("excAds").checked,
      excWeird: document.getElementById("excWeird").checked,
      excLyrics: document.getElementById("excLyrics").checked
    };
    var encoded = btoa(JSON.stringify(cfg)).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
    var host = ORIGIN.replace(/^https?:\\/\\//, "");
    return protocol + "://" + host + "/" + encoded + "/manifest.json";
  }
  function install() { window.location.href = buildUrl("stremio"); }
  function copyUrl() {
    navigator.clipboard.writeText(buildUrl("https")).then(function() {
      alert("Manifest URL copied! Paste it into Stremio Addons.");
    });
  }
</script>
</body>
</html>`;
}
