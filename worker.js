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
        id: "community.subsextended." + simpleHash(cfg.name + cfg.lang + cfg.limit),
        version: "1.3.0",
        name: cfg.name || "Subs Extended",
        description: `Extended subtitles (${cfg.lang.toUpperCase()}) with Timestamped Song/Singer ID, Info Cards, Recaps, Show Status & Remaining Episodes.`,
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
    subdlKey: "",
    lang: "en",
    sdh: "prioritize",
    limit: 15,
    incInfo: true,
    incCast: true,
    incStatus: true,
    incRecap: true,
    incRemaining: true,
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

function matchesLang(rawLang, target) {
  if (!rawLang) return false;
  const val = String(rawLang).toLowerCase().trim();
  const aliases = {
    en: ["en", "eng", "english", "en-us", "en-gb"],
    te: ["te", "tel", "telugu"],
    hi: ["hi", "hin", "hindi"],
    ta: ["ta", "tam", "tamil"],
    es: ["es", "spa", "spanish", "es-la", "es-es"],
    fr: ["fr", "fre", "fra", "french"],
    de: ["de", "ger", "deu", "german"],
    ko: ["ko", "kor", "korean"],
    ja: ["ja", "jpn", "japanese"],
  };
  const list = aliases[target] || [target];
  return list.some((code) => val === code || val.startsWith(code + "-") || val.startsWith(code + "_"));
}

// ---------------- SUBTITLE FETCHING ----------------

async function fetchSubtitles(type, rawId, cfg, origin, configStr) {
  const [imdbId, season, episode] = rawId.split(":");
  const tasks = [];

  // 1. Optional Wyzie Subs (1,000 req/day free with key)
  if (cfg.wyzieKey && cfg.wyzieKey.trim()) {
    tasks.push(
      (async () => {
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
        if (!res.ok) return [];
        const data = await res.json();
        if (!Array.isArray(data)) return [];
        return data.map((s, i) => ({
          id: `wyz-${i}`,
          url: s.url,
          lang: s.language || cfg.lang,
          isSDH: Boolean(s.isHearingImpaired),
          source: "Wyzie",
        }));
      })()
    );
  }

  // 2. Optional SubDL (2,000 searches/day free with key)
  if (cfg.subdlKey && cfg.subdlKey.trim()) {
    tasks.push(
      (async () => {
        const q = new URLSearchParams({
          api_key: cfg.subdlKey.trim(),
          imdb_id: imdbId,
          languages: cfg.lang.toUpperCase(),
          subs_per_page: "20",
        });
        if (type === "series" && season && episode) {
          q.set("season_number", season);
          q.set("episode_number", episode);
        }
        const res = await fetch(`https://api.subdl.com/api/v1/subtitles?${q.toString()}`);
        if (!res.ok) return [];
        const data = await res.json();
        return (data.subtitles || []).map((s, i) => ({
          id: `subdl-${i}`,
          url: s.url.startsWith("http") ? s.url : `https://dl.subdl.com${s.url}`,
          lang: cfg.lang,
          isSDH: Boolean(s.hi) || /sdh|hi/i.test(s.release_name || ""),
          source: "SubDL",
        }));
      })()
    );
  }

  // 3. Keyless OpenSubtitles v3
  tasks.push(
    (async () => {
      const res = await fetch(
        `https://opensubtitles-v3.strem.io/subtitles/${type}/${encodeURIComponent(rawId)}.json`
      );
      if (!res.ok) return [];
      const data = await res.json();
      return (data.subtitles || [])
        .filter((s) => s.url && matchesLang(s.lang, cfg.lang))
        .map((s, i) => ({
          id: `OSv3-${i}`,
          url: s.url,
          lang: s.lang || cfg.lang,
          isSDH: /sdh|hi|hearing|cc/i.test(`${s.id || ""} ${s.url || ""}`),
          source: "OSv3",
        }));
    })()
  );

  const settled = await Promise.allSettled(tasks);
  let results = [];
  const seenUrls = new Set();

  for (const item of settled) {
    if (item.status !== "fulfilled" || !Array.isArray(item.value)) continue;
    for (const sub of item.value) {
      if (!sub.url || seenUrls.has(sub.url)) continue;
      seenUrls.add(sub.url);
      results.push(sub);
    }
  }

  if (cfg.sdh === "only") {
    results = results.filter((r) => r.isSDH);
  } else if (cfg.sdh === "exclude") {
    results = results.filter((r) => !r.isSDH);
  } else if (cfg.sdh === "prioritize") {
    results.sort((a, b) => Number(b.isSDH) - Number(a.isSDH));
  }

  const capped = results.slice(0, Number(cfg.limit) || 15);

  return capped.map((sub, idx) => {
    const proxyUrl = `${origin}/${configStr}/sub?u=${encodeURIComponent(sub.url)}&t=${type}&id=${encodeURIComponent(rawId)}`;
    return {
      id: `${sub.source}-${idx + 1}${sub.isSDH ? "-SDH" : ""}`,
      url: proxyUrl,
      lang: sub.lang,
    };
  });
}

// ---------------- SUBTITLE FETCH + DECOMPRESS ----------------

async function fetchSubtitleText(subUrl) {
  try {
    const res = await fetch(subUrl, {
      headers: { "User-Agent": "Mozilla/5.0 Stremio-SubsExtended/1.3" },
    });
    if (!res.ok) return "";
    if (subUrl.endsWith(".gz") && res.body) {
      const ds = new DecompressionStream("gzip");
      return await new Response(res.body.pipeThrough(ds)).text();
    }
    return await res.text();
  } catch {
    return "";
  }
}

// ---------------- SONG & SINGER IDENTIFICATION ----------------

// Case A: Subtitle gives song title in quotes, e.g. ["Brighter Days" playing]
async function lookupArtistByTitle(songTitle) {
  const cleanTitle = songTitle.trim();
  if (!cleanTitle) return null;

  try {
    const itRes = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(cleanTitle)}&media=music&entity=song&limit=6`
    );
    if (itRes.ok) {
      const data = await itRes.json();
      const list = data.results || [];
      const exact =
        list.find((t) => t.trackName && t.trackName.toLowerCase() === cleanTitle.toLowerCase()) ||
        list.find((t) => t.trackName && t.trackName.toLowerCase().includes(cleanTitle.toLowerCase())) ||
        list[0];
      if (exact && exact.artistName) return exact.artistName;
    }
  } catch {}

  try {
    const dzRes = await fetch(
      `https://api.deezer.com/search?q=track:"${encodeURIComponent(cleanTitle)}"&limit=3`
    );
    if (dzRes.ok) {
      const dz = await dzRes.json();
      const top = dz.data && dz.data[0];
      if (top && top.artist && top.artist.name) return top.artist.name;
    }
  } catch {}

  return null;
}

// Case B: Subtitle has sung lyrics with ♪ / ♫
function extractLyricQuery(text) {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/\{\\[^}]+\}/g, " ")
    .replace(/[♪♫#*"()\[\]]/g, " ")
    .replace(/\b(music|song|singing|playing|instrumental|vocalizing)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function identifySongFromLyric(lyricSnippet) {
  const words = lyricSnippet.split(" ").filter((w) => w.length > 1);
  if (words.length < 3) return null;
  const query = words.slice(0, 9).join(" ");

  try {
    const lrcRes = await fetch(
      `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`,
      { headers: { "User-Agent": "SubsExtendedWorker/1.3" } }
    );
    if (lrcRes.ok) {
      const tracks = await lrcRes.json();
      if (Array.isArray(tracks) && tracks.length > 0) {
        const best =
          tracks.find(
            (t) =>
              t.plainLyrics &&
              t.plainLyrics.toLowerCase().includes(words.slice(0, 4).join(" ").toLowerCase())
          ) || tracks[0];
        if (best && best.trackName && best.artistName) {
          return { title: best.trackName, artist: best.artistName };
        }
      }
    }
  } catch {}

  try {
    const itRes = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=1`
    );
    if (itRes.ok) {
      const data = await itRes.json();
      const top = data.results && data.results[0];
      if (top && top.trackName && top.artistName) {
        return { title: top.trackName, artist: top.artistName };
      }
    }
  } catch {}

  return null;
}

// ---------------- SUBTITLE PROCESSING & INJECTION ----------------

async function processSubtitle(subUrl, type, rawId, cfg) {
  const [subRes, metaBundle] = await Promise.all([
    fetchSubtitleText(subUrl),
    buildMetaBundle(type, rawId, cfg),
  ]);

  if (!subRes) return "1\n00:00:01,000 --> 00:00:05,000\nSubtitle failed to load.\n";

  let text = subRes.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/^WEBVTT[^\n]*\n+/, "");
  const blocks = text.split(/\n{2,}/).filter((b) => b.includes("-->"));

  const adRegex = /(opensubtitles|subscene|yify|addic7ed|subdl|synced\s*(and|&)?\s*corrected|www\.|https?:\/\/|advertise your product|support us and become vip)/i;
  const bracketSongRegex = /\[([^\]]*?)["“]([^"”]{2,60})["”]([^\]]*?)\]/gi;

  const parsedCues = [];
  const uniqueBracketTitles = new Set();

  for (const block of blocks) {
    const lines = block.split("\n");
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx === -1) continue;

    const timing = lines[timeIdx].replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, "$1,$2");
    const [startStr, endStr] = timing.split("-->").map((s) => s.trim().split(" ")[0]);
    const startSec = srtToSec(startStr);
    const endSec = srtToSec(endStr);

    let body = lines.slice(timeIdx + 1).join("\n").trim();
    if (cfg.excAds && adRegex.test(body)) continue;

    const hasMusicSymbol = /[♪♫]/.test(body);
    if (cfg.excLyrics && hasMusicSymbol) continue;

    if (cfg.excWeird) {
      body = body.replace(/\{\\[^}]+\}/g, "").replace(/<\/?font[^>]*>/gi, "").trim();
    }

    if (!body) continue;

    if (cfg.incSongs) {
      bracketSongRegex.lastIndex = 0;
      let m;
      while ((m = bracketSongRegex.exec(body)) !== null) {
        if (m[2]) uniqueBracketTitles.add(m[2].trim());
      }
    }

    parsedCues.push({ timing, startSec, endSec, body, hasMusicSymbol });
  }

  // Resolve singers for bracketed quoted songs (only shown at the timestamp of that cue)
  const titleToArtist = new Map();
  if (cfg.incSongs && uniqueBracketTitles.size > 0) {
    const titles = Array.from(uniqueBracketTitles).slice(0, 8);
    const artists = await Promise.all(titles.map((t) => lookupArtistByTitle(t)));
    titles.forEach((t, idx) => {
      if (artists[idx]) titleToArtist.set(t.toLowerCase(), artists[idx]);
    });
  }

  // Group consecutive ♪ lyric cues and resolve Song Name + Singer at exact song timestamp
  const songLabels = new Map();
  if (cfg.incSongs && !cfg.excLyrics) {
    const segments = [];
    let current = null;

    for (let i = 0; i < parsedCues.length; i++) {
      const cue = parsedCues[i];
      if (!cue.hasMusicSymbol) continue;
      const cleanLyric = extractLyricQuery(cue.body);
      if (cleanLyric.split(" ").length < 3) continue;

      if (!current || cue.startSec - current.lastSec > 18) {
        current = { firstIdx: i, firstSec: cue.startSec, lastSec: cue.endSec, lyrics: [cleanLyric] };
        segments.push(current);
      } else {
        current.lastSec = cue.endSec;
        if (current.lyrics.length < 3) current.lyrics.push(cleanLyric);
      }
    }

    const toLookup = segments.slice(0, 5);
    const matches = await Promise.all(
      toLookup.map((seg) => identifySongFromLyric(seg.lyrics.join(" ")))
    );

    toLookup.forEach((seg, idx) => {
      const match = matches[idx];
      if (match) {
        songLabels.set(seg.firstIdx, `🎵 Song: "${match.title}" — ${match.artist}`);
      }
    });
  }

  // Assemble all cues with startSec so we can sort chronologically
  const finalCues = [];

  // 1. Intro Cards (Title/Rating, Cast, Show Status, Previous Episode Recap)
  let introCursor = 1;
  for (const card of metaBundle.introCards) {
    finalCues.push({
      startSec: introCursor,
      timing: `${secToSrt(introCursor)} --> ${secToSrt(introCursor + 4.5)}`,
      body: card,
    });
    introCursor += 5;
  }

  // 2. Main Dialogue & Timestamped Song Cues
  let lastCueEndSec = introCursor;
  for (let i = 0; i < parsedCues.length; i++) {
    const cue = parsedCues[i];
    if (cue.endSec > lastCueEndSec) lastCueEndSec = cue.endSec;

    if (songLabels.has(i)) {
      const bannerStart = cue.startSec;
      const bannerEnd = Math.min(cue.endSec + 2, bannerStart + 4.5);
      finalCues.push({
        startSec: bannerStart,
        timing: `${secToSrt(bannerStart)} --> ${secToSrt(bannerEnd)}`,
        body: songLabels.get(i),
      });
    }

    let textBody = cue.body;
    if (cfg.incSongs) {
      textBody = textBody.replace(bracketSongRegex, (full, pre, title, post) => {
        const artist = titleToArtist.get(title.trim().toLowerCase());
        if (artist) {
          return `🎵 [${pre}"${title}" — ${artist}${post}]`;
        }
        return `🎵 ${full}`;
      });
    }

    if (cfg.incSongs && cue.hasMusicSymbol && !textBody.startsWith("🎵")) {
      textBody = "🎵 " + textBody;
    }

    finalCues.push({ startSec: cue.startSec, timing: cue.timing, body: textBody });
  }

  // 3. Outro Cards at the End of the Episode (Remaining Seasons & Episodes)
  let outroCursor = lastCueEndSec + 1.5;
  for (const card of metaBundle.outroCards) {
    finalCues.push({
      startSec: outroCursor,
      timing: `${secToSrt(outroCursor)} --> ${secToSrt(outroCursor + 6)}`,
      body: card,
    });
    outroCursor += 6.5;
  }

  // Sort strictly chronologically
  finalCues.sort((a, b) => a.startSec - b.startSec);

  return finalCues.map((c, i) => `${i + 1}\n${c.timing}\n${c.body}`).join("\n\n");
}

function srtToSec(str) {
  if (!str) return 0;
  const [hms, ms = "0"] = str.split(",");
  const parts = hms.split(":").map(Number);
  if (parts.length !== 3) return 0;
  return parts[0] * 3600 + parts[1] * 60 + parts[2] + Number(ms) / 1000;
}

function secToSrt(sec) {
  const hrs = String(Math.floor(sec / 3600)).padStart(2, "0");
  const mins = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
  const secs = String(Math.floor(sec % 60)).padStart(2, "0");
  const ms = String(Math.floor((sec % 1) * 1000)).padStart(3, "0");
  return `${hrs}:${mins}:${secs},${ms}`;
}

// ---------------- INTRO & OUTRO METADATA CARDS ----------------

async function buildMetaBundle(type, rawId, cfg) {
  const introCards = [];
  const outroCards = [];

  const [imdbId, seasonStr, epStr] = rawId.split(":");
  const season = Number(seasonStr);
  const episode = Number(epStr);

  let cinemetaMeta = null;

  // Fetch Cinemeta (Movies & Series)
  if (cfg.incInfo || cfg.incCast || (type === "series" && cfg.incRemaining)) {
    try {
      const cmRes = await fetch(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`);
      if (cmRes.ok) {
        const data = await cmRes.json();
        cinemetaMeta = data.meta || null;
        if (cinemetaMeta) {
          if (cfg.incInfo) {
            const rating = cinemetaMeta.imdbRating ? `⭐ ${cinemetaMeta.imdbRating}/10` : "";
            const year = cinemetaMeta.releaseInfo || cinemetaMeta.year || "";
            const runtime = cinemetaMeta.runtime ? `• ${cinemetaMeta.runtime}` : "";
            introCards.push(`🎬 ${cinemetaMeta.name} (${year}) ${rating} ${runtime}`.trim());
          }
          if (cfg.incCast && Array.isArray(cinemetaMeta.cast) && cinemetaMeta.cast.length) {
            introCards.push(`🎭 Cast: ${cinemetaMeta.cast.slice(0, 4).join(", ")}`);
          }
        }
      }
    } catch {}
  }

  // Fetch TVMaze for Series Status, Previous Episode Recap, and Remaining Seasons/Episodes
  if (type === "series" && (cfg.incStatus || cfg.incRecap || cfg.incRemaining)) {
    let show = null;
    try {
      const tvRes = await fetch(`https://api.tvmaze.com/lookup/shows?imdb=${imdbId}`);
      if (tvRes.ok) show = await tvRes.json();
    } catch {}

    if (show && cfg.incStatus && show.status) {
      const badge =
        show.status === "Ended"
          ? "🔴 Show Status: Ended / Cancelled"
          : show.status === "Running"
          ? "🟢 Show Status: Running"
          : `🟡 Show Status: ${show.status}`;
      introCards.push(badge);
    }

    if (show && cfg.incRecap && season && episode > 1 && show.id) {
      try {
        const prevRes = await fetch(
          `https://api.tvmaze.com/shows/${show.id}/episodebynumber?season=${season}&number=${episode - 1}`
        );
        if (prevRes.ok) {
          const prev = await prevRes.json();
          if (prev.summary) {
            const clean = prev.summary.replace(/<[^>]+>/g, "").trim();
            const shortRecap = clean.length > 140 ? clean.slice(0, 137) + "..." : clean;
            introCards.push(`⏪ Previously (S${season}E${episode - 1}): ${shortRecap}`);
          }
        }
      } catch {}
    }

    // Calculate Remaining Seasons & Episodes for Outro Card
    if (cfg.incRemaining && season >= 1 && episode >= 1) {
      let episodeList = [];

      // Primary: TVMaze full episode list
      if (show && show.id) {
        try {
          const epRes = await fetch(`https://api.tvmaze.com/shows/${show.id}/episodes`);
          if (epRes.ok) {
            const eps = await epRes.json();
            if (Array.isArray(eps)) {
              episodeList = eps
                .filter((e) => Number(e.season) >= 1 && Number(e.number) >= 1)
                .map((e) => ({ season: Number(e.season), number: Number(e.number) }));
            }
          }
        } catch {}
      }

      // Fallback: Cinemeta videos array
      if (episodeList.length === 0 && cinemetaMeta && Array.isArray(cinemetaMeta.videos)) {
        episodeList = cinemetaMeta.videos
          .filter((v) => Number(v.season) >= 1 && Number(v.episode || v.number) >= 1)
          .map((v) => ({
            season: Number(v.season),
            number: Number(v.episode || v.number),
          }));
      }

      if (episodeList.length > 0) {
        const remainingEps = episodeList.filter(
          (e) => e.season > season || (e.season === season && e.number > episode)
        );
        const currentSeasonLeft = episodeList.filter(
          (e) => e.season === season && e.number > episode
        ).length;
        const futureSeasons = new Set(
          episodeList.filter((e) => e.season > season).map((e) => e.season)
        );

        const seasonsLeft = futureSeasons.size;
        const episodesLeft = remainingEps.length;
        const sWord = seasonsLeft === 1 ? "season" : "seasons";
        const eWord = episodesLeft === 1 ? "episode" : "episodes";

        if (episodesLeft === 0) {
          const statusNote =
            show?.status === "Ended"
              ? "Series Finale • Show Ended"
              : show?.status === "Running"
              ? "All Aired Episodes Watched • Show Ongoing"
              : "All Listed Episodes Watched";
          outroCards.push(`🏁 0 seasons and 0 episodes left (${statusNote})`);
        } else if (seasonsLeft > 0) {
          outroCards.push(
            `📺 Remaining: ${seasonsLeft} ${sWord} and ${episodesLeft} ${eWord} left (${currentSeasonLeft} left in S${season})`
          );
        } else {
          outroCards.push(
            `📺 Remaining: 0 seasons and ${episodesLeft} ${eWord} left (Final season)`
          );
        }
      }
    }
  }

  return { introCards, outroCards };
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
  .preview { background: #090a10; border: 1px solid var(--border); border-radius: 10px; padding: 14px; text-align: center; margin: 16px 0; font-size: 0.88rem; line-height: 1.55; }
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
  <div class="sub">OpenSubtitles v3 + Optional Wyzie (1,000/day) & SubDL (2,000/day)</div>

  <label class="field">Custom Addon Name
    <input type="text" id="name" value="Subs Extended" placeholder="e.g. My Extended Subs" />
  </label>

  <div class="row">
    <label class="field">Wyzie Key (Optional)
      <input type="password" id="wyzieKey" placeholder="1,000 req/day free" />
      <div class="hint"><a href="https://sub.wyzie.io/redeem" target="_blank">Get free Wyzie key</a></div>
    </label>
    <label class="field">SubDL Key (Optional)
      <input type="password" id="subdlKey" placeholder="2,000/day free" />
      <div class="hint"><a href="https://subdl.com" target="_blank">Get free SubDL key</a></div>
    </label>
  </div>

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
        <option value="10">10 Max</option>
        <option value="15" selected>15 Max</option>
        <option value="20">20 Max</option>
      </select>
    </label>
  </div>

  <label class="field">SDH (Hearing Impaired) Preference
    <select id="sdh">
      <option value="prioritize" selected>Prioritize SDH (Best for Song ID)</option>
      <option value="only">Only SDH</option>
      <option value="exclude">Exclude SDH</option>
    </select>
  </label>

  <div class="preview">
    🎬 Shrinking (2023–) ⭐ 8.1/10<br/>
    🎵 ["Brighter Days" — Artist playing] (at song timestamp)<br/>
    📺 Remaining: 2 seasons and 28 episodes left (at episode end)
  </div>

  <div class="section">Include in Subtitles</div>
  <label class="chk"><input type="checkbox" id="incInfo" checked /> Info card (Title, Year, IMDb Rating, Runtime)</label>
  <label class="chk"><input type="checkbox" id="incCast" checked /> Cast (Top Actors)</label>
  <label class="chk"><input type="checkbox" id="incStatus" checked /> Show Status (Cancelled / Ended / Running)</label>
  <label class="chk"><input type="checkbox" id="incRecap" checked /> Previous Episode Recap</label>
  <label class="chk"><input type="checkbox" id="incRemaining" checked /> Remaining Seasons & Episodes (at end of episode)</label>
  <label class="chk"><input type="checkbox" id="incSongs" checked /> Identify Song Name & Singer (only when song plays)</label>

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
      subdlKey: document.getElementById("subdlKey").value.trim(),
      lang: document.getElementById("lang").value,
      sdh: document.getElementById("sdh").value,
      limit: Number(document.getElementById("limit").value),
      incInfo: document.getElementById("incInfo").checked,
      incCast: document.getElementById("incCast").checked,
      incStatus: document.getElementById("incStatus").checked,
      incRecap: document.getElementById("incRecap").checked,
      incRemaining: document.getElementById("incRemaining").checked,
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
