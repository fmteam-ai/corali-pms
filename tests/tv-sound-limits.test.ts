// Owner 13/12/2026 («Δεν βλέπω να υπάρχει ρύθμιση για ελάχιστη και μέγιστη ένταση»): a minimum volume per room next to
// the start and maximum volume; every PMS volume command stays inside [min, max] when the room's policy enforces them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { limitVolumeCommand, normalizeSoundPolicy, selfCheckVolumes, soundPolicyFromRow, VOLUME_STEP_GUESS } from "../scripts/tv-command-core.mjs";
import { soundPolicyInput, soundPresetInput, volumeOrderOk } from "../lib/tv-sound-input.ts";
import { orderVolumes, volumeDraft, volumeLine, plainError } from "../app/pms/tv/room-status.ts";

test("normalize: min ≤ default ≤ max, 0–100, rounded; a minimum above the maximum is lowered to it", () => {
  assert.deepEqual(normalizeSoundPolicy({ defaultVolume: 8, minVolume: 5, maxVolume: 30, enforceMax: true }), { defaultVolume: 8, minVolume: 5, maxVolume: 30, enforceMax: true });
  assert.deepEqual(normalizeSoundPolicy({ defaultVolume: 3, minVolume: 5, maxVolume: 30, enforceMax: true }), { defaultVolume: 5, minVolume: 5, maxVolume: 30, enforceMax: true }, "default raised to the minimum");
  assert.deepEqual(normalizeSoundPolicy({ defaultVolume: 50, minVolume: 5, maxVolume: 30, enforceMax: true }), { defaultVolume: 30, minVolume: 5, maxVolume: 30, enforceMax: true }, "default lowered to the maximum");
  assert.deepEqual(normalizeSoundPolicy({ defaultVolume: 20, minVolume: 40, maxVolume: 30, enforceMax: true }), { defaultVolume: 30, minVolume: 30, maxVolume: 30, enforceMax: true }, "min > max → min = max");
  assert.deepEqual(normalizeSoundPolicy({ defaultVolume: 20.6, minVolume: -4, maxVolume: 180, enforceMax: 1 }), { defaultVolume: 21, minVolume: 0, maxVolume: 100, enforceMax: true });
  assert.deepEqual(normalizeSoundPolicy({ minVolume: "abc", maxVolume: 30 }), { defaultVolume: null, minVolume: null, maxVolume: 30, enforceMax: false });
  assert.deepEqual(normalizeSoundPolicy({ defaultVolume: 2, minVolume: 10 }), { defaultVolume: 10, minVolume: 10, maxVolume: null, enforceMax: false });
  // a row from a database before the min_volume column (rollback) still reads
  assert.deepEqual(soundPolicyFromRow({ default_volume: 8, max_volume: 30, enforce_max: 1 }), { defaultVolume: 8, minVolume: null, maxVolume: 30, enforceMax: true });
  assert.deepEqual(soundPolicyFromRow({ default_volume: 8, min_volume: 5, max_volume: 30, enforce_max: "1" }), { defaultVolume: 8, minVolume: 5, maxVolume: 30, enforceMax: true });
});

test("server clamping: SET_VOLUME / VOLUME_DOWN / VOLUME_UP stay inside [min, max] only when the policy enforces limits", () => {
  const p = { defaultVolume: 8, minVolume: 5, maxVolume: 30, enforceMax: true };
  assert.deepEqual(limitVolumeCommand(p, "SET_VOLUME", 2, 20), { command: "SET_VOLUME", value: 5 });
  assert.deepEqual(limitVolumeCommand(p, "SET_VOLUME", 80, 20), { command: "SET_VOLUME", value: 30 });
  assert.deepEqual(limitVolumeCommand(p, "SET_VOLUME", 12, null), { command: "SET_VOLUME", value: 12 });
  // VOLUME_DOWN: never below the minimum
  assert.deepEqual(limitVolumeCommand(p, "VOLUME_DOWN", null, 5), { skip: "AT_MIN" });
  assert.deepEqual(limitVolumeCommand(p, "VOLUME_DOWN", null, 3), { skip: "AT_MIN" }, "already below (remote) → not lower");
  assert.deepEqual(limitVolumeCommand(p, "VOLUME_DOWN", null, 5 + VOLUME_STEP_GUESS - 1), { command: "SET_VOLUME", value: 5 }, "one step would cross it → exactly the minimum");
  assert.deepEqual(limitVolumeCommand(p, "VOLUME_DOWN", null, 20), { command: "SET_VOLUME", value: 20 - VOLUME_STEP_GUESS }, "review 13/12: with a minimum every known step down is exact");
  assert.deepEqual(limitVolumeCommand(p, "VOLUME_DOWN", null, null), { command: "VOLUME_DOWN", value: null }, "unknown volume: the TV's own step");
  // VOLUME_UP: not at / above the maximum (the TV's cap does the rest)
  assert.deepEqual(limitVolumeCommand(p, "VOLUME_UP", null, 30), { skip: "AT_MAX" });
  assert.deepEqual(limitVolumeCommand(p, "VOLUME_UP", null, 20), { command: "VOLUME_UP", value: null });
  assert.deepEqual(limitVolumeCommand(p, "VOLUME_UP", null, 30 - VOLUME_STEP_GUESS + 1), { command: "SET_VOLUME", value: 30 }, "less than a step below → exactly the maximum");
  assert.deepEqual(limitVolumeCommand(p, "MUTE", null, 5), { command: "MUTE", value: null });
  // not enforced / no policy: unchanged
  assert.deepEqual(limitVolumeCommand({ ...p, enforceMax: false }, "SET_VOLUME", 2, 20), { command: "SET_VOLUME", value: 2 });
  assert.deepEqual(limitVolumeCommand({ ...p, enforceMax: false }, "VOLUME_DOWN", null, 5), { command: "VOLUME_DOWN", value: null });
  assert.deepEqual(limitVolumeCommand(null, "VOLUME_DOWN", null, 0), { command: "VOLUME_DOWN", value: null });
  assert.deepEqual(limitVolumeCommand({ maxVolume: 30, enforceMax: true }, "VOLUME_DOWN", null, 1), { command: "VOLUME_DOWN", value: null }, "no minimum set → no floor");
  // the check-in (power-on) volume the TV applies is the policy's default, always inside the limits
  assert.equal(normalizeSoundPolicy({ ...p, defaultVolume: 1 }).defaultVolume, 5);
});

test("server clamping: the queue path and the sound route apply it; minVolume goes to the TV in the policy JSON", () => {
  const lib = readFileSync("lib/tv-commands.ts", "utf8");
  assert.match(lib, /return limitVolumeCommand\(policy, command, value, await expectedVolume\(ownerId, roomId\), await volumeStep\(ownerId, roomId\)\);/);
  assert.match(lib, /const lim = await volumeLimit\(ownerId, roomId, command, value\);/);
  assert.match(lib, /SELECT room_id,default_volume,min_volume,max_volume,enforce_max,updated_at FROM tv_sound_policies/);
  assert.match(lib, /min_volume=\$8/);
  const route = readFileSync("app/api/pms/tv/sound/route.ts", "utf8");
  assert.match(route, /const lim = await volumeLimit\(u\.ownerId, roomId, x\.command,/);
  assert.match(route, /if \(lim\.skip\) \{ results\[roomId\] = \{ queued: false, error: lim\.skip \}; continue; \}/);
  assert.match(route, /policy: soundPolicyInput/);
  assert.match(readFileSync("scripts/tv2.mjs", "utf8"), /selfCheckVolumes\(v0, policy\)/);
  // the Android app (≤ 1.29) is not changed: it enforces the maximum only
  assert.doesNotMatch(readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8"), /minVolume/);
});

test("self-check steps: the old ones without limits; inside narrow limits the larger possible change; none if no room", () => {
  assert.deepEqual(selfCheckVolumes(40, null), [30, 40]);
  assert.deepEqual(selfCheckVolumes(10, null), [20, 10]);
  assert.deepEqual(selfCheckVolumes(40, { minVolume: 35, maxVolume: 60, enforceMax: true }), [50, 40]);
  assert.deepEqual(selfCheckVolumes(40, { minVolume: 35, maxVolume: 45, enforceMax: true }), [35, 40]);
  assert.deepEqual(selfCheckVolumes(3, { minVolume: 5, maxVolume: 30, enforceMax: true }), [15, 5], "back = inside the limits; the change from there");
  assert.equal(selfCheckVolumes(20, { minVolume: 20, maxVolume: 20, enforceMax: true }), null);
  assert.deepEqual(selfCheckVolumes(40, { minVolume: 35, maxVolume: 45, enforceMax: false }), [30, 40], "not enforced → unchanged");
});

test("API validation: minVolume optional 0–100; min ≤ default ≤ max required (refused, never reordered)", () => {
  const ok = (p: unknown) => soundPolicyInput.safeParse(p).success;
  assert.equal(ok({ defaultVolume: 8, minVolume: 5, maxVolume: 30, enforceMax: true }), true);
  assert.equal(ok({ defaultVolume: 8, maxVolume: 30, enforceMax: true }), true, "minVolume may be left out (older clients)");
  assert.equal(ok({ defaultVolume: null, minVolume: null, maxVolume: null, enforceMax: false }), true);
  assert.equal(ok({ defaultVolume: 8, minVolume: 10, maxVolume: 30, enforceMax: true }), false, "default below the minimum");
  assert.equal(ok({ defaultVolume: 40, minVolume: 5, maxVolume: 30, enforceMax: true }), false, "default above the maximum");
  assert.equal(ok({ defaultVolume: null, minVolume: 40, maxVolume: 30, enforceMax: true }), false, "minimum above the maximum");
  assert.equal(ok({ defaultVolume: 8, minVolume: -1, maxVolume: 30, enforceMax: true }), false);
  assert.equal(ok({ defaultVolume: 8, minVolume: 101, maxVolume: 30, enforceMax: true }), false);
  assert.equal(ok({ defaultVolume: 8, minVolume: 5.5, maxVolume: 30, enforceMax: true }), false);
  assert.equal(ok({ defaultVolume: 8, minVolume: "5", maxVolume: 30, enforceMax: true }), false);
  assert.equal(soundPresetInput.safeParse({ defaultVolume: 8, minVolume: 5, maxVolume: 30, enforceMax: true }).success, true);
  assert.equal(soundPresetInput.safeParse({ defaultVolume: 8, minVolume: 9, maxVolume: 30, enforceMax: true }).success, false);
  assert.equal(volumeOrderOk({ defaultVolume: 5, minVolume: 5, maxVolume: 5 }), true);
});

test("simple page: the card line, the panel's start values and its ordering in plain Greek", () => {
  assert.equal(volumeLine({ defaultVolume: 8, minVolume: 5, maxVolume: 30, enforceMax: true }), "Ένταση: 8% στην άφιξη · όρια 5–30%");
  assert.equal(volumeLine({ defaultVolume: 8, minVolume: null, maxVolume: 30, enforceMax: true }), "Ένταση: 8% στην άφιξη · έως 30%");
  assert.equal(volumeLine({ defaultVolume: 8, minVolume: 5, maxVolume: 30, enforceMax: false }), "Ένταση: 8% στην άφιξη · χωρίς όρια");
  assert.equal(volumeLine(null), "Ένταση: δεν έχει ρυθμιστεί");
  assert.deepEqual(orderVolumes({ defaultVolume: 8, minVolume: 12, maxVolume: 30 }, "minVolume"), { defaultVolume: 12, minVolume: 12, maxVolume: 30 });
  assert.deepEqual(orderVolumes({ defaultVolume: 8, minVolume: 5, maxVolume: 4 }, "maxVolume"), { defaultVolume: 4, minVolume: 4, maxVolume: 4 });
  assert.deepEqual(orderVolumes({ defaultVolume: 50, minVolume: 5, maxVolume: 30 }, "defaultVolume"), { defaultVolume: 50, minVolume: 5, maxVolume: 50 });
  // no policy yet: the hotel's preset inside the TV model's range (HORIZON 5–60 %)
  assert.deepEqual(volumeDraft(null, { defaultVolume: 8, maxVolume: 30, enforceMax: true }, { min: 5, max: 60, defaultOn: 20 }), { defaultVolume: 8, minVolume: 5, maxVolume: 30, enforceMax: true });
  assert.deepEqual(volumeDraft({ defaultVolume: 10, minVolume: null, maxVolume: 40, enforceMax: false }, null, null), { defaultVolume: 10, minVolume: 0, maxVolume: 40, enforceMax: false });
  assert.equal(plainError("AT_MIN"), "είναι ήδη στην ελάχιστη ένταση");
  assert.equal(plainError("AT_MAX"), "είναι ήδη στη μέγιστη ένταση");
});

test("simple page: an «Ένταση» button (sound-policy permission) with the three plain settings and «apply to all» with a confirm", () => {
  const src = readFileSync("app/pms/tv/room-tv-simple.tsx", "utf8");
  for (const label of ["⚙ Ένταση", "Αρχική ένταση", "όταν μπαίνει ο επισκέπτης", "Ελάχιστη", "Μέγιστη", "Να ισχύουν τα όρια (ελάχιστη / μέγιστη)", "Εφαρμογή σε όλα τα δωμάτια", "Αποθήκευση"]) assert.ok(src.includes(label), label);
  assert.match(src, /canPolicy && [^\n]*>⚙ Ένταση<\/button>/);
  assert.match(src, /window\.confirm\(`Να μπουν αυτές οι ρυθμίσεις έντασης σε όλα τα δωμάτια/);
  assert.match(src, /type="range" min=\{0\} max=\{100\}/);
  assert.match(src, /action: "policy", roomIds: all \? allRooms : \[s\.room_id\]/);
  // the page gives the button only to who may save a sound policy (the route's integrations.write)
  assert.match(readFileSync("app/pms/tv/page.tsx", "utf8"), /canPolicy=\{can\(u\.role, "integrations\.write", u\.permissions\)\}/);
  assert.match(readFileSync("app/api/pms/tv/sound/route.ts", "utf8"), /x\.action === "language" \? "reservations\.write" : "integrations\.write"/);
});
