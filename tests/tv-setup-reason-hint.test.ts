import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// owner 15/12/2026: «Άνοιγμα» stayed grey with «aaa» as reason and nothing said why (minimum 5 letters)
test("TV setup window: the 5-letter reason minimum is told to the user", () => {
  const src = readFileSync("app/pms/tv/room-tv-cards.tsx", "utf8");
  assert.match(src, /placeholder="Αιτία, τουλάχιστον 5 χαρακτήρες/);
  assert.match(src, /Γράψτε την αιτία με τουλάχιστον 5 χαρακτήρες\./);
  assert.match(src, /Γράψτε τον κωδικό σύνδεσης\./);
  // the hint and the button use the same rule
  assert.match(src, /\(setupReason\[s\.room_id\] \?\? ""\)\.trim\(\)\.length < 5 \? "Γράψτε την αιτία/);
  assert.match(readFileSync("app/styles.css", "utf8"), /\.rtvHint\{/);
});
