// v207 T30: no secret of a Corali TV 1.22 request leaks into logs, URLs or referrers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const routes = readdirSync("app/api/public/tv2").map((d) => path.join("app/api/public/tv2", d, "route.ts"));

test("T30: tv2 routes never log a request, a body, a key, a signature, a nonce or a session; no secret travels in a URL", () => {
  for (const f of routes) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /console\./, `${f}: no logging in the route`);
    // only the challenge takes query parameters, and they are public (device id, purpose)
    if (!f.includes("challenge")) assert.doesNotMatch(src, /searchParams/, `${f}: secrets only in the body`);
    assert.match(src, /tv2Run\(/, `${f}: errors go through tv2Run (name only)`);
  }
  const http = readFileSync("lib/tv2-http.ts", "utf8");
  assert.match(http, /console\.error\(`TV2 \$\{name\} failed:`, e instanceof Error \? e\.name : "error"\)/, "errors log the exception NAME only");
  assert.match(http, /"Referrer-Policy": "no-referrer"/);
  assert.match(http, /"Cache-Control": "no-store"/);
  // the TV sends its session only in a header / HttpOnly cookie, never in a URL
  const client = readFileSync("android-tv/src/gr/hotelcorali/tv/Tv2Client.java", "utf8");
  assert.doesNotMatch(client, /\?(session|sig|nonce)=/);
  assert.match(readFileSync("android-tv/src/gr/hotelcorali/tv/Prefs.java", "utf8"), /"Authorization", "CoraliTV2 " \+ s/);
  // the bootstrap link carries no secret: the app downloads from /tvapp and registers only inside a PMS install window
  assert.doesNotMatch(readFileSync("scripts/tv2.mjs", "utf8"), /bootstrap_secret|secret_hash/);
});
