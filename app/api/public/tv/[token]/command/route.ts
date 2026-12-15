import { z } from "zod";
import { agentReport } from "@/lib/tv-commands";
import { screenRoom } from "@/lib/tv-messages";
import { deviceHeaders, tvIdentity } from "@/lib/tv-privacy";
import { mayUseScreen } from "../../../../../../scripts/tv-identity-core.mjs";
import { MENU_LOCK_REPORT_RE } from "../../../../../../scripts/tv-command-core.mjs";

const input = z.object({
  id: z.number().int().positive(),
  status: z.enum(["EXECUTED", "FAILED"]),
  interactive: z.boolean().optional(),
  error: z.string().max(120).optional(),
  volume: z.number().int().min(0).max(100).optional(),
  muted: z.boolean().optional(),
  fixed: z.boolean().optional(),
  // ≥ 1.14: OPEN_FACTORY_MENU — whether the Factory Menu came to the front (the welcome screen left the foreground).
  opened: z.boolean().optional(),
  // ≥ 1.15: the TV's own text — which wake / sleep method was used, or the power & network diagnostics.
  detail: z.string().max(4000).optional(),
  // ≥ 1.16: MENU_LOCK / MENU_UNLOCK — the lock state read after the change ("s<n>a<n>h<n>p<n>g<n>e<n>", 1.26: + "u<L|U|M|?>").
  menuLock: z.string().max(32).regex(MENU_LOCK_REPORT_RE).optional(),
  // ≥ 1.16: SCREEN_OFF in the black-screen mode — the black screen is in front (the TV itself stays on).
  blank: z.boolean().optional(),
  // ≥ 1.20: APP_UPDATE — the versionCode the app runs after the update (reported by the restarted app).
  version: z.number().int().min(1).max(100000).optional(),
  // ≥ 1.29: SET_LANGUAGE — the language Android uses after the change, read back by the app (BCP-47, e.g. «el-GR»).
  // Android 14 can add regional preferences («en-US-u-fw-mon»): accepted here, cleanLocale() keeps only the language part.
  locale: z.string().max(64).regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/).optional(),
  // ≥ 1.21 (v206): the installation id and binding version — a result from a mismatching client is refused.
  installId: z.string().max(64).optional(),
  bindingVersion: z.number().int().min(0).max(1_000_000_000).optional(),
});
const noStore = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

/** Corali TV app ≥ 1.8: result of a command, with the screen / sound state it read back afterwards (applied once). */
export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ ok: false, error: "INVALID" }, { status: 400, headers: noStore });
  try {
    const room = await screenRoom(token);
    if (!room) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404, headers: noStore });
    // v206: another installation / an old client on an enrolled TV / a TV of another room changes no command or screen state.
    const dh = deviceHeaders(request);
    const identity = await tvIdentity(room.ownerId, room.screenId, dh.installId ?? parsed.data.installId ?? null, parsed.data.bindingVersion ?? null, parsed.data.version ?? null, dh.deviceKey);
    if (!mayUseScreen(identity)) return Response.json({ ok: false, error: "DEVICE_IDENTITY_MISMATCH" }, { status: 409, headers: noStore });
    const status = await agentReport(room.ownerId, room.roomId, parsed.data.id, parsed.data);
    if (!status) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404, headers: noStore });
    return Response.json({ ok: true, status }, { headers: noStore });
  } catch (e) {
    console.error("TV command report failed", e);
    return Response.json({ ok: false, error: "UNAVAILABLE" }, { status: 503, headers: noStore });
  }
}
