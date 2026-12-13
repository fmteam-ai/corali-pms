// Social Manager S5 — public media for the Meta publisher: an approved S2 asset, served only with a valid signed,
// expiring token (made when the owner approved the post) and only while the asset is usable right now (S2 gate:
// rights confirmed by a person, licence not ended, location removed; a rendered video: every source too). Anything
// else → 404 (fail closed). Video & Reels: a video asset is streamed from the media folder (HTTP Range, video_url /
// file_url fetches); audio is never served here.
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { publicAssetFile, publicMediaFile, type Q } from "@/lib/marketing/assets";
import { mediaRoot, streamFile } from "@/lib/marketing/video-app";
import { validAssetMediaToken } from "../../../../../scripts/social-publish-core.mjs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const u = new URL(request.url);
  const exp = Number(u.searchParams.get("e"));
  const owner = env().PMS_OWNER_ID;
  if (!Number.isSafeInteger(id) || id < 1 || !validAssetMediaToken(env().PMS_DOCUMENT_KEY ?? "", owner, id, exp, u.searchParams.get("t") ?? "")) return new Response("Not found", { status: 404 });
  const q: Q = (sql, p) => db().query(sql, p) as Promise<{ rows: Record<string, unknown>[] }>;
  const video = await publicMediaFile(q, owner, id, mediaRoot());
  if (video) return streamFile(request, video.path, video.mime);
  const file = await publicAssetFile(q, owner, id);
  if (!file) return new Response("Not found", { status: 404 });
  return new Response(Buffer.from(file.bytes), { headers: { "Content-Type": file.mime, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}
