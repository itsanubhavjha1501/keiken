// Small helper Keiken calls for YouTube Music search and ad-free audio.
// Run in the cloud (Render) so it stays on when your computer is off.
// Engineered by Anubhav Jha
import http from "node:http";
import { Innertube, Platform, Constants } from "youtubei.js";

const VERSION = 2;
// youtubei.js ships without a JavaScript runner; without this, YouTube's stream addresses cannot be unlocked
Platform.shim.eval = data => new Function(data.output)();

const CLIENTS = ["ANDROID_VR", "IOS", "TV", "MWEB", "WEB", "YTMUSIC"]; // tried in this order
const CHUNK = 1024 * 1024;
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-expose-headers": "content-length, content-range, accept-ranges"
};

let session;
function youtube() {
  session ??= Innertube.create().catch(e => { session = undefined; throw e; });
  return session;
}

function json(res, code, obj) {
  res.writeHead(code, { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}

function asSong(item) {
  const id = item?.id || item?.video_id;
  if (!id || !/^[\w-]{6,}$/.test(id)) return null;
  const artist = (item.artists || []).map(a => a.name).filter(Boolean).join(", ")
    || (item.subtitle?.text || item.subtitle || "").toString().split("•")[0].trim()
    || item.author?.name
    || "Unknown artist";
  const thumbs = item.thumbnail?.contents || item.thumbnails || [];
  const art = thumbs.length ? (thumbs[thumbs.length - 1].url || thumbs[0].url || "") : "";
  return { id, title: String(item.title || "Untitled"), artist, art };
}

async function search(q) {
  const yt = await youtube();
  const found = await yt.music.search(q || "top songs", q ? { type: "song" } : undefined);
  const items = [];
  const push = item => {
    if (!item || !["song", "video"].includes(item.item_type)) return;
    const song = asSong(item);
    if (song && !items.some(x => x.id === song.id)) items.push(song);
  };
  for (const item of found.songs?.contents || []) push(item);
  for (const shelf of found.contents || []) for (const item of shelf.contents || []) push(item);
  if (!items.length && q) {
    const again = await yt.music.search(q);
    for (const shelf of again.contents || []) for (const item of shelf.contents || []) push(item);
  }
  return items.slice(0, 25);
}

const upstream = (url, start, end, signal) =>
  fetch(`${url}&range=${start}-${end}`, { headers: Constants.STREAM_HEADERS, signal });

// Finds a working audio address, trying several YouTube clients, and remembers it for a while
async function resolve(id, tried = []) {
  const yt = await youtube();
  for (const client of CLIENTS) {
    try {
      const info = await yt.getBasicInfo(id, { client });
      const status = info.playability_status;
      if (status?.status && status.status !== "OK") throw new Error(`${status.status}: ${status.reason || ""}`);
      let format; // mp4 audio plays on every phone, including iPhone; webm is the fallback
      try { format = info.chooseFormat({ type: "audio", quality: "best", format: "mp4" }); }
      catch { format = info.chooseFormat({ type: "audio", quality: "best", format: "any" }); }
      const url = await format.decipher(yt.session.player);
      const size = Number(format.content_length || new URL(url).searchParams.get("clen"));
      if (!size) throw new Error("No file size given");
      const probe = await upstream(url, 0, 1, AbortSignal.timeout(10000));
      await probe.body?.cancel();
      if (!probe.ok) throw new Error(`Audio server answered ${probe.status}`);
      tried.push({ client, ok: true });
      return { url, size, type: String(format.mime_type).split(";")[0] };
    } catch (e) {
      tried.push({ client, ok: false, why: String(e?.message || e).slice(0, 200) });
    }
  }
  throw new Error(tried.map(t => `${t.client}: ${t.why}`).join(" | "));
}

const cache = new Map();
function audioFor(id) {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.job;
  if (cache.size > 200) cache.clear();
  const job = resolve(id);
  cache.set(id, { at: Date.now(), job });
  job.catch(() => cache.delete(id));
  return job;
}

// Passes the audio on with byte ranges, so the player can seek and iPhones can play it
async function pipeAudio(req, res, id) {
  const { url, size, type } = await audioFor(id);
  let start = 0, end = size - 1, code = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  if (m && (m[1] || m[2])) {
    code = 206;
    if (!m[1]) start = Math.max(0, size - Number(m[2]));
    else { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
    if (start > end || start >= size) {
      res.writeHead(416, { ...CORS, "content-range": `bytes */${size}` });
      return res.end();
    }
  }
  const headers = { ...CORS, "content-type": type, "content-length": end - start + 1, "accept-ranges": "bytes", "cache-control": "no-store" };
  if (code === 206) headers["content-range"] = `bytes ${start}-${end}/${size}`;
  if (req.method === "HEAD") { res.writeHead(code, headers); return res.end(); }

  const abort = new AbortController();
  res.on("close", () => abort.abort());
  try {
    for (let from = start; from <= end; from += CHUNK) {
      const part = await upstream(url, from, Math.min(end, from + CHUNK - 1), abort.signal);
      if (!part.ok) throw new Error(`Audio server answered ${part.status}`);
      const bytes = Buffer.from(await part.arrayBuffer());
      if (!res.headersSent) res.writeHead(code, headers);
      if (!res.write(bytes)) await new Promise(done => {
        const go = () => { res.off("drain", go); res.off("close", go); done(); };
        res.on("drain", go); res.on("close", go);
      });
      if (abort.signal.aborted) return;
    }
    res.end();
  } catch (e) {
    if (abort.signal.aborted) return; // the listener skipped or closed the page
    cache.delete(id);
    throw e;
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS);
    return res.end();
  }
  try {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === "/" || url.pathname === "/health") return json(res, 200, { ok: true, name: "keiken-yt", version: VERSION });
    if (url.pathname === "/search") return json(res, 200, { items: await search(url.searchParams.get("q") || "") });
    // open /check/VIDEO_ID in a browser to see why a song will or will not play
    const check = /^\/check\/([\w-]{6,})$/.exec(url.pathname);
    if (check) {
      const tried = [];
      try { await resolve(check[1], tried); return json(res, 200, { ok: true, tried }); }
      catch (e) { return json(res, 200, { ok: false, tried, error: e.message }); }
    }
    const audio = /^\/audio\/([\w-]{6,})$/.exec(url.pathname);
    if (audio && (req.method === "GET" || req.method === "HEAD")) return await pipeAudio(req, res, audio[1]);
    json(res, 404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 502, { error: "YouTube blocked this just now. Try again in a moment." });
    else res.destroy();
  }
});

const port = Number(process.env.PORT) || 8787;
server.listen(port, "0.0.0.0", () => console.log("Keiken YouTube helper listening on " + port));
