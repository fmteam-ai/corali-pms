import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { beaufort, currentStay, requestStay, defaultTvSettings, firstName, httpsUrl, normalizeTvSettings, pickText, tvLanguage, tvTexts, weatherIcon, whatsappDigits, whatsappLink, wifiQrPayload, type TvStay } from "../lib/tv-core.ts";

const stay = (ref: string, checkIn: string, checkOut: string, status = "confirmed"): TvStay => ({ reference: ref, guest_name: `Maria ${ref} Papadopoulou`, guest_language: "el", check_in: checkIn, check_out: checkOut, status, adults: 2, children: 0 });

test("a room shows the guest in house, the departing guest until check-out time, then the arriving guest", () => {
  const leaving = stay("A", "2027-05-01", "2027-05-05", "checked_in"), arriving = stay("B", "2027-05-05", "2027-05-09", "checked_in");
  assert.deepEqual(currentStay([leaving], "2027-05-03", "20:00", "11:00"), { mode: "stay", stay: leaving, departureToday: false });
  assert.deepEqual(currentStay([leaving, arriving], "2027-05-05", "09:30", "11:00"), { mode: "stay", stay: leaving, departureToday: true });
  assert.deepEqual(currentStay([leaving, arriving], "2027-05-05", "11:00", "11:00"), { mode: "stay", stay: arriving, departureToday: false });
  assert.deepEqual(currentStay([leaving], "2027-05-05", "12:00", "11:00"), { mode: "idle" });
  assert.deepEqual(currentStay([stay("C", "2027-05-01", "2027-05-05", "cancelled")], "2027-05-03", "12:00", "11:00"), { mode: "idle" });
  assert.deepEqual(currentStay([stay("D", "2027-05-04", "2027-05-06", "checked_in")], "2027-05-03", "23:00", "11:00"), { mode: "idle" }, "arrival tomorrow: the date rule, not the status");
});

test("owner 17/12/2026: a confirmed booking that has not checked in is never welcomed (the room stays idle until the check-in)", () => {
  const booked = stay("E", "2027-05-05", "2027-05-09", "confirmed");
  assert.deepEqual(currentStay([booked], "2027-05-05", "15:00", "11:00"), { mode: "idle" });
  assert.deepEqual(currentStay([booked], "2027-05-07", "15:00", "11:00"), { mode: "idle" }, "even mid-stay, until the check-in");
  const inHouse = { ...booked, status: "checked_in" };
  assert.deepEqual(currentStay([inHouse], "2027-05-05", "15:00", "11:00"), { mode: "stay", stay: inHouse, departureToday: false });
  // the departing guest until check-out time, then idle while the next guest is only booked
  const leaving = stay("A", "2027-05-01", "2027-05-05", "checked_in");
  assert.deepEqual(currentStay([leaving, booked], "2027-05-05", "09:00", "11:00"), { mode: "stay", stay: leaving, departureToday: true });
  assert.deepEqual(currentStay([leaving, booked], "2027-05-05", "11:30", "11:00"), { mode: "idle" });
});

test("only the first name is shown", () => {
  assert.equal(firstName("  Maria   Papadopoulou "), "Maria");
  assert.equal(firstName(""), "");
});

test("Wi-Fi QR payload escapes special characters and supports open networks", () => {
  assert.equal(wifiQrPayload("Corali Guests", "sea;sun:2027"), "WIFI:T:WPA;S:Corali Guests;P:sea\\;sun\\:2027;;");
  assert.equal(wifiQrPayload("Open", ""), "WIFI:T:nopass;S:Open;P:;;");
});

test("settings are normalised with defaults and limits", () => {
  const s = normalizeTvSettings({ wifiSsid: " Corali ", checkOutTime: "25:00", checkInTime: "14:30", welcome: { en: "Hi", xx: "no" }, showWeather: false, tips: "bad" });
  assert.equal(s.wifiSsid, "Corali");
  assert.equal(s.checkOutTime, "11:00");
  assert.equal(s.checkInTime, "14:30");
  assert.deepEqual(s.welcome, { en: "Hi" });
  assert.deepEqual(s.tips, defaultTvSettings.tips);
  assert.equal(s.showWeather, false);
  assert.equal(s.showExtras, true);
  assert.deepEqual(normalizeTvSettings(null), defaultTvSettings);
});

test("texts fall back to English and every language has every screen text", () => {
  assert.equal(pickText({ en: "Hello", el: "Γεια" }, "de"), "Hello");
  assert.equal(pickText({ el: "Γεια" }, "fr"), "Γεια");
  assert.equal(tvLanguage("de-AT"), "de");
  assert.equal(tvLanguage("ru"), "en");
  const keys = Object.keys(tvTexts.en).sort();
  for (const lang of Object.keys(tvTexts) as (keyof typeof tvTexts)[]) assert.deepEqual(Object.keys(tvTexts[lang]).sort(), keys, lang);
});

test("weather icons and Beaufort scale", () => {
  assert.equal(weatherIcon(0), "☀️");
  assert.equal(weatherIcon(61), "🌧️");
  assert.equal(beaufort(0), 0);
  assert.equal(beaufort(25), 4);
  assert.equal(beaufort(45), 6);
  assert.equal(beaufort(130), 12);
});

test("WhatsApp number and travel guide link for the screen QR codes", () => {
  assert.equal(whatsappDigits("+30 694 123 4567"), "306941234567");
  assert.equal(whatsappDigits("0030 (694) 123-4567"), "306941234567");
  assert.equal(whatsappDigits("call us"), "");
  assert.equal(whatsappDigits("123"), "");
  assert.equal(whatsappLink("306941234567", "Γεια σας! Είμαι στο δωμάτιο 101."), "https://wa.me/306941234567?text=%CE%93%CE%B5%CE%B9%CE%B1%20%CF%83%CE%B1%CF%82!%20%CE%95%CE%AF%CE%BC%CE%B1%CE%B9%20%CF%83%CF%84%CE%BF%20%CE%B4%CF%89%CE%BC%CE%AC%CF%84%CE%B9%CE%BF%20101.");
  assert.equal(httpsUrl(" https://hotelcorali.gr/paros-guide "), "https://hotelcorali.gr/paros-guide");
  assert.equal(httpsUrl("javascript:alert(1)"), "");
  assert.equal(httpsUrl("not a url"), "");
  const s = normalizeTvSettings({ whatsappNumber: "+30 694 123 4567", travelGuideUrl: "ftp://x" });
  assert.deepEqual([s.whatsappNumber, s.travelGuideUrl], ["306941234567", ""]);
});

test("the greeting starts with the guest's first name in every language", () => {
  for (const lang of Object.keys(tvTexts) as (keyof typeof tvTexts)[]) {
    assert.ok(tvTexts[lang].hello.startsWith("{name}, "), lang);
    assert.ok(tvTexts[lang].hello.includes("Hotel Corali"), lang);
  }
  assert.equal(tvTexts.el.hello.replace("{name}", "Μαρία"), "Μαρία, καλώς ήρθατε στο Hotel Corali!");
});

test("owner 17/12/2026 (review): a TV request belongs to the guest the screen shows, never to a booking not yet checked in", () => {
  const leaving = { ...stay("A", "2027-05-01", "2027-05-05", "checked_in"), id: 11 }, arriving = { ...stay("B", "2027-05-05", "2027-05-09"), id: 22 };
  // same-day turnover: A (checked in, leaving today) asks for pillows at 09:30 — the request is A's, not B's
  assert.equal(requestStay([leaving, arriving], "2027-05-05", "09:30", "11:00")?.id, 11);
  // after check-out time, with B only booked: nobody — no request is recorded under the arriving guest's name
  assert.equal(requestStay([leaving, arriving], "2027-05-05", "11:30", "11:00"), null);
  assert.equal(requestStay([arriving], "2027-05-06", "15:00", "11:00"), null, "a confirmed booking mid-dates is not in house");
  // once B checks in, B's
  assert.equal(requestStay([leaving, { ...arriving, status: "checked_in" }], "2027-05-05", "11:30", "11:00")?.id, 22);
  // a stay checked out early (still inside its dates) is idle
  assert.deepEqual(currentStay([stay("E", "2027-05-01", "2027-05-05", "checked_out")], "2027-05-03", "12:00", "11:00"), { mode: "idle" });
});

test("owner 17/12/2026 (review): every TV path that names or serves a guest uses checked-in stays only", () => {
  const src = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  for (const f of ["lib/tv.ts", "lib/tv-assistant.ts", "lib/tv-requests.ts", "lib/tv-messages.ts", "app/pms/tv-messages/page.tsx", "app/api/public/tv/[token]/instay/route.ts", "lib/tv-stay.ts"]) {
    assert.ok(!/status IN \('confirmed','checked_in'\)/.test(src(f)), `${f} still reads not-yet-arrived bookings`);
  }
  assert.match(src("lib/tv-requests.ts"), /roomStay\(/, "requests pick the booking with the screen's own rule (lib/tv-stay)");
  assert.match(src("lib/tv-stay.ts"), /requestStay\(/, "lib/tv-stay chooses with currentStay");
});
