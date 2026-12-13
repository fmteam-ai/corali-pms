import { campaignImage } from "@/lib/campaigns";
import { env } from "@/lib/env";

/** Photo of a bulk e-mail (loaded by the guest's mail app). */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  // The guest's mail app has no session: the photo belongs to the booking site's hotel.
  const img = Number.isSafeInteger(id) && id > 0 ? await campaignImage(env().PMS_OWNER_ID, id) : null;
  if (!img) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(img.data), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable" } });
}
