// Video & Reels — chunked upload of a video (mp4 / mov / webm) or a music track into the S2 asset library.
// marketing.draft, trusted origin, owner-scoped. POST {action:"start"} → token + chunk size; PUT (raw bytes, headers
// x-upload-token / x-upload-offset, ≤ 8 MB per chunk — resumable) ; POST {action:"finish"} → probe, metadata strip
// (location removed and verified), poster, asset PENDING_RIGHTS. start / finish are audited (no file bytes logged).
import { z } from "zod";
import { audited } from "@/lib/audit";
import { currentUser, forbidden } from "@/lib/auth";
import { AssetError } from "@/lib/marketing/assets";
import type { Actor } from "@/lib/marketing/assets-core";
import { finishUpload, putChunk, startUpload, UPLOAD_CHUNK_BYTES } from "@/lib/marketing/video-store";
import { storeOpts, videoQ } from "@/lib/marketing/video-app";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";

const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("start"), kind: z.enum(["video", "audio"]), title: z.string().trim().max(200).default(""), size: z.number().int().positive() }),
  z.strictObject({ action: z.literal("finish"), token: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/) }),
]);

function uploadFail(e: unknown) {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  if (e instanceof AssetError) {
    const status = e.code === "NOT_FOUND" ? 404 : /^(ALREADY_REGISTERED|OFFSET_MISMATCH|UPLOAD_CLOSED)$/.test(e.code) ? 409 : e.code === "FILE_TOO_LARGE" ? 413 : e.code === "DISK_FULL" ? 507 : 400;
    return Response.json({ ok: false, error: e.code, errors: e.details }, { status });
  }
  if (e instanceof Error && /^(UNTRUSTED_ORIGIN|NON_CANONICAL_ORIGIN)$/.test(e.message)) return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
  console.error("video upload", e);
  return Response.json({ ok: false, error: "UPLOAD_FAILED" }, { status: 500 });
}

async function staff() {
  const u = await currentUser();
  if (!u) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
  if (!can(u.role, "marketing.draft", u.permissions)) return forbidden(u, "marketing.draft", "marketing.video.upload");
  return u;
}

async function handlePOST(request: Request) {
  const u = await staff();
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const x = input.parse(await request.json());
    const actor: Actor = { kind: "staff", id: u.id };
    if (x.action === "start") return Response.json({ ok: true, ...(await startUpload(videoQ, u.ownerId, actor, { kind: x.kind, title: x.title, size: x.size }, await storeOpts())) });
    const a = await finishUpload(videoQ, u.ownerId, actor, x.token, await storeOpts());
    return Response.json({ ok: true, id: a.id, asset: a });
  } catch (e) { return uploadFail(e); }
}

export async function PUT(request: Request) {
  const u = await staff();
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const token = request.headers.get("x-upload-token") ?? "", offset = Number(request.headers.get("x-upload-offset"));
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token) || !Number.isSafeInteger(offset) || offset < 0) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    const len = Number(request.headers.get("content-length") ?? 0);
    if (len > UPLOAD_CHUNK_BYTES) return Response.json({ ok: false, error: "INVALID_CHUNK" }, { status: 413 });
    const bytes = new Uint8Array(await request.arrayBuffer());
    return Response.json({ ok: true, ...(await putChunk(videoQ, u.ownerId, { kind: "staff", id: u.id }, token, offset, bytes, await storeOpts())) });
  } catch (e) { return uploadFail(e); }
}

export const POST = audited("marketing_video_upload", handlePOST);
