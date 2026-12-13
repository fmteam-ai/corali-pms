// Video & Reels — staff-only file access (marketing.draft): an uploaded / rendered video or a music track (any rights
// status: staff need to see / hear it before confirming), its poster (?poster=1), a preview render (id «job-<n>»),
// and the download of a file for the TikTok manual package (?download=1, approved renders only). HTTP Range supported.
// Never public: the public route for Meta is /api/public/marketing-asset/<id> (signed, usable assets only).
import { requireApiUser } from "@/lib/auth";
import { getAsset } from "@/lib/marketing/assets";
import { staffMediaFile } from "@/lib/marketing/video-store";
import { mediaRoot, streamFile, videoQ } from "@/lib/marketing/video-app";
import { mediaPath } from "../../../../../../scripts/video-core.mjs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireApiUser("marketing.draft");
  if (u instanceof Response) return u;
  const raw = (await params).id, url = new URL(request.url);
  const job = /^job-(\d{1,12})$/.exec(raw);
  if (job) {
    const r = (await videoQ(`SELECT output_path FROM video_render_jobs WHERE owner_id=$1 AND id=$2 AND kind='preview' AND status='done'`, [u.ownerId, Number(job[1])])).rows[0];
    if (!r?.output_path) return new Response("Not found", { status: 404 });
    try { return streamFile(request, mediaPath(mediaRoot(), String(r.output_path)), "video/mp4"); } catch { return new Response("Not found", { status: 404 }); }
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) return new Response("Not found", { status: 404 });
  const f = await staffMediaFile(videoQ, u.ownerId, id, mediaRoot());
  if (!f) return new Response("Not found", { status: 404 });
  if (url.searchParams.get("poster") === "1") {
    if (!f.poster) return new Response("Not found", { status: 404 });
    return new Response(Buffer.from(f.poster, "base64"), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  }
  if (url.searchParams.get("download") === "1") {
    const a = await getAsset(videoQ, u.ownerId, id);
    if (!a || !a.usable || !a.media?.isRender) return new Response("Not found", { status: 404 });
    return streamFile(request, f.path, f.mime, { "Content-Disposition": `attachment; filename="corali-video-${id}.mp4"` });
  }
  return streamFile(request, f.path, f.mime);
}
