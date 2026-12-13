// Small helper Keiken calls for YouTube Music search and ad-free audio.
// Run in the cloud (Render) so it stays on when your computer is off.
import http from "node:http";
import { Innertube } from "youtubei.js";

let session;
function youtube() {
  session ??= Innertube.create({ generate_session_locally: true });
  return session;
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET, OPTIONS",
    "cache-control": "no-store"
  });
  res.end(body);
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
  const shelves = found.contents || [];
  const fromSongs = found.songs?.contents || [];
  const items = [];
  const push = item => {
    if (!item || !["song", "video"].includes(item.item_type)) return;
    const song = asSong(item);
    if (song && !items.some(x => x.id === song.id)) items.push(song);
  };
  for (const item of fromSongs) push(item);
  for (const shelf of shelves) for (const item of shelf.contents || []) push(item);
  if (!items.length && q) {
    const again = await yt.music.search(q);
    for (const shelf of again.contents || []) for (const item of shelf.contents || []) push(item);
  }
  return items.slice(0, 25);
}

async function pipeAudio(res, id) {
  const yt = await youtube();
  const stream = await yt.download(id, { type: "audio", quality: "best", format: "any" });
  res.writeHead(200, {
    "content-type": "audio/webm",
    "access-control-allow-origin": "*",
    "cache-control": "no-store"
  });
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) await new Promise(r => res.once("drain", r));
    }
  } finally {
    reader.releaseLock?.();
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET, OPTIONS"
    });
    res.end();
    return;
  }
  const url = new URL(req.url || "/", "http://localhost");
  try {
    if (url.pathname === "/" || url.pathname === "/health") return json(res, 200, { ok: true, name: "keiken-yt" });
    if (url.pathname === "/search") return json(res, 200, { items: await search(url.searchParams.get("q") || "") });
    const audio = /^\/audio\/([\w-]{6,})$/.exec(url.pathname);
    if (audio && req.method === "GET") return await pipeAudio(res, audio[1]);
    json(res, 404, { error: "Not found" });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 502, { error: "YouTube blocked this just now. Try again in a moment." });
    else res.destroy();
  }
});

const port = Number(process.env.PORT) || 8787;
server.listen(port, "0.0.0.0", () => console.log("Keiken YouTube helper listening on " + port));
