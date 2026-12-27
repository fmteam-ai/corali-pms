import {test} from "node:test";
import assert from "node:assert/strict";
import {greekTime,scheduleFor,eligible,interpolate} from "../scripts/automation-core.mjs";
import {balanceCheckoutProblems} from "../lib/balance-payment.ts";
import {bookingLanguages} from "../lib/booking-i18n.ts";
import {defaultTemplates,messageEvents,requiredVariables,renderTemplate} from "../lib/message-templates.ts";
test("Athens schedule respects winter and summer offsets",()=>{
 assert.equal(new Date(greekTime("2026-01-15",-3,10)).toISOString(),"2026-01-12T08:00:00.000Z");
 assert.equal(new Date(greekTime("2026-07-15",-3,10)).toISOString(),"2026-07-12T07:00:00.000Z");
 assert.equal(scheduleFor("review",{check_out:"2026-07-15",check_in:"2026-07-12",created_at:1},{review_days_after_checkout:2,send_hour:10}),greekTime("2026-07-15",2,10));
});
test("only eligible bookings receive balance or review messages",()=>{
 const now=new Date("2026-09-28T14:00:00Z"),booking={status:"confirmed",check_in:"2026-09-29",check_out:"2026-10-01",balance_cents:1500};
 assert.equal(eligible("balance",booking,now),true);assert.equal(eligible("balance",{...booking,balance_cents:0},now),false);assert.equal(eligible("review",booking,now),false);assert.equal(eligible("checkin",{...booking,checkin_submitted:true},now),false);assert.equal(eligible("review",{...booking,status:"checked_out",check_out:"2026-09-26"},now),true);
});
test("templates in six languages retain mandatory amount and links",()=>{
 for(const event of messageEvents)for(const lang of bookingLanguages){const body=defaultTemplates[event][lang].body;for(const variable of requiredVariables(event))assert.ok(body.includes(`{{${variable}}}`));assert.ok(defaultTemplates[event][lang].subject)}
 assert.equal(renderTemplate("{{amount}} · {{link}}",{amount:"10,00 €",link:"https://booking.example/pay"}),"10,00 € · https://booking.example/pay");
 assert.equal(interpolate("{{reference}}",{reference:"CR-123"}),"CR-123");
});
test("Stripe balance payment: a clean payment has no problems; a mismatch is flagged for checking, never refused",()=>{
 const ok={amount:12500,balance:12500,linkStatus:"checkout_pending",linkSessionId:"cs_1",sessionId:"cs_1",bookingStatus:"confirmed"};
 assert.deepEqual(balanceCheckoutProblems(ok),[]);
 assert.deepEqual(balanceCheckoutProblems({...ok,balance:12000}),["amount"]);
 assert.deepEqual(balanceCheckoutProblems({...ok,linkStatus:"paid"}),["already_paid"]);
 assert.deepEqual(balanceCheckoutProblems({...ok,linkSessionId:"cs_2"}),["stale_session"]);
 assert.deepEqual(balanceCheckoutProblems({...ok,linkStatus:"revoked",bookingStatus:"cancelled"}),["cancelled","stale_session"]);
});
test("pre-arrival goes 72 hours ahead, welcome on arrival day, pre-departure the evening before",()=>{
 const b={check_in:"2026-07-15",check_out:"2026-07-19",created_at:1},s={review_days_after_checkout:2,send_hour:10};
 assert.equal(new Date(scheduleFor("pre_arrival",b,s)).toISOString(),"2026-07-12T12:00:00.000Z"); // 15:00 Athens, 3 days before
 assert.equal(new Date(scheduleFor("welcome",b,s)).toISOString(),"2026-07-15T13:00:00.000Z");
 assert.equal(new Date(scheduleFor("pre_departure",b,{...s,pre_departure_hour:19})).toISOString(),"2026-07-18T16:00:00.000Z");
 const now=new Date("2026-07-15T10:00:00Z"),stay={status:"confirmed",check_in:"2026-07-15",check_out:"2026-07-19",balance_cents:0};
 assert.equal(eligible("welcome",stay,now),true);
 assert.equal(eligible("welcome",{...stay,check_in:"2026-07-14"},now),false);
 assert.equal(eligible("pre_departure",stay,now),false); // not checked in yet
 assert.equal(eligible("pre_departure",{...stay,status:"checked_in"},now),true);
 assert.equal(eligible("pre_departure",{...stay,status:"checked_in",check_out:"2026-07-15"},now),false);
 assert.equal(eligible("pre_arrival",{...stay,check_in:"2026-07-18"},now),true);
 assert.equal(eligible("pre_arrival",{...stay,status:"cancelled",check_in:"2026-07-18"},now),false);
 assert.equal(interpolate("{{arrival}}",{arrival:"Parikia port"}),"Parikia port");
});
test("WhatsApp template parameters follow the documented order",async()=>{
 const {whatsappVariables}=await import("../scripts/automation-core.mjs");
 const v={name:"Anna",reference:"CR-1",checkIn:"2026-07-15",checkOut:"2026-07-19",amount:"€10",link:"https://x",arrival:"a"};
 assert.deepEqual(whatsappVariables("pre_arrival",v),["Anna","2026-07-15","https://x"]);
 assert.deepEqual(whatsappVariables("pre_arrival",{...v,link:""}),["Anna","2026-07-15","-"]);
 assert.deepEqual(whatsappVariables("welcome",v),["Anna"]);
 assert.deepEqual(whatsappVariables("pre_departure",v),["Anna","2026-07-19"]);
 assert.deepEqual(whatsappVariables("review",v),["Anna","https://x"]);
});
test("review shield sends 4-5 stars to public sites and 1-3 stars to the private form",async()=>{
 const {reviewRoute}=await import("../lib/review.ts");
 assert.deepEqual([1,2,3,4,5].map(reviewRoute),["private","private","private","public","public"]);
 assert.equal(reviewRoute(0),null);assert.equal(reviewRoute(4.5),null);assert.equal(reviewRoute("5"),"public");
});
test("stored templates are completed with defaults for newly added events",async()=>{
 const {withDefaultTemplates}=await import("../lib/message-templates.ts");
 const custom={confirmation:{el:{subject:"Δικό μου",body:"Κείμενο {{reference}}",whatsappTemplate:"x"}}};
 const merged=withDefaultTemplates(custom);
 assert.equal(merged.confirmation.el.subject,"Δικό μου");
 assert.equal(merged.confirmation.en.subject,defaultTemplates.confirmation.en.subject);
 assert.ok(merged.pre_arrival.fr.body.includes("{{arrival}}"));
});
test("settings read as strings from BIGINT columns still schedule correctly",()=>{
 const b={check_in:"2026-09-24",check_out:"2026-09-27",created_at:1};
 assert.equal(scheduleFor("review",b,{review_days_after_checkout:"2",send_hour:"10"} as never),greekTime("2026-09-27",2,10));
 assert.equal(scheduleFor("checkin",b,{review_days_after_checkout:2,send_hour:"10",checkin_days_before:"3"} as never),greekTime("2026-09-24",-3,10));
});

test("cancellation message: refund under the policy, reasons and WhatsApp parameters", async () => {
  const { cancellationRefund, refundText, reasonText, guestMessaging, whatsappVariables, eligible, triggeredTemplates } = await import("../scripts/automation-core.mjs");
  const base = { paidCents: 11640, ratePolicy: "flexible", cancellationDays: 14, checkIn: "2026-11-20" };
  assert.deepEqual(cancellationRefund({ ...base, cancelledOn: "2026-11-01" }), { outcome: "refund", freeUntil: "2026-11-06", refundCents: 11640, percent: 100, feeCents: 0 });
  assert.equal(cancellationRefund({ ...base, cancelledOn: "2026-11-10" }).outcome, "no_refund");
  assert.deepEqual(cancellationRefund({ ...base, ratePolicy: "partly_refundable", refundPercent: 50, cancellationDays: 30, cancelledOn: "2026-10-01" }), { outcome: "partial_refund", freeUntil: "2026-10-21", refundCents: 5820, percent: 50, feeCents: 0 });
  assert.equal(cancellationRefund({ ...base, ratePolicy: "non_refundable", cancelledOn: "2026-10-01" }).outcome, "no_refund");
  assert.equal(cancellationRefund({ ...base, paidCents: 0, cancelledOn: "2026-10-01" }).outcome, "none_paid");
  assert.match(refundText("partial_refund", "en", { paid: "€116.40", refund: "€58.20", percent: 50 }), /50% of the amount paid will be refunded: €58.20 of €116.40/);
  assert.match(refundText("no_refund", "el", { paid: "116,40 €", nonRefundable: true }), /μη επιστρέψιμη τιμή/);
  assert.equal(reasonText("unpaid_balance", "de"), "Der Restbetrag wurde nicht rechtzeitig bezahlt");
  assert.equal(reasonText("other", "en", "Overbooking — we are very sorry"), "Overbooking — we are very sorry");
  assert.equal(guestMessaging("booking.com"), false);
  assert.equal(guestMessaging("direct"), true);
  assert.deepEqual(whatsappVariables("cancellation", { reference: "CR-1", checkIn: "a", checkOut: "b", reason: "r", refund: "x" }), ["CR-1", "a", "b", "r", "x"]);
  assert.equal(eligible("cancellation", { status: "cancelled", check_in: "2026-11-20", check_out: "2026-11-24", balance_cents: 0 }, new Date()), true);
  assert.equal(eligible("payment_failed", { status: "confirmed", check_in: "2026-11-20", check_out: "2026-11-24", balance_cents: 100 }, new Date()), true);
  for (const lang of ["el", "en", "fr", "de", "it", "es"] as const) {
    assert.match(triggeredTemplates.cancellation[lang].body, /{{reason}}[\s\S]*{{refund}}/);
    assert.match(triggeredTemplates.payment_failed[lang].body, /{{link}}[\s\S]*/);
    assert.match(triggeredTemplates.payment_failed[lang].body, /{{deadline}}/);
  }
});
