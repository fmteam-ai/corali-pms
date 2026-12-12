// Social Manager S5 — Content calendar (Greek first, phone-friendly): week / month in Europe/Athens time, the content
// items of the period with their status, suggestions from the S3 revenue opportunities («create drafts»), the owner's
// batch approval of the whole week / month (each item by its own hash), and the kill switches per channel / campaign.
import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { getPmsLang } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { calendarData } from "@/lib/marketing/calendar-app";
import { addDays, monthOf, validDate, weekOf } from "@/lib/marketing/calendar-core";
import { hotelToday } from "@/lib/tape-chart";
import { CalendarClient } from "./calendar-client";

export default async function ContentCalendarPage({ searchParams }: { searchParams: Promise<{ view?: string; date?: string }> }) {
  const u = await requireUser("marketing.draft");
  const el = (await getPmsLang()) !== "en";
  const sp = await searchParams;
  const view = sp.view === "month" ? "month" : "week";
  const date = sp.date && validDate(sp.date) ? sp.date : hotelToday();
  const data = await calendarData(u.ownerId, view, date);
  const r = view === "week" ? weekOf(date) : monthOf(date);
  const prev = view === "week" ? addDays(r.start, -7) : addDays(r.start, -1);
  const next = view === "week" ? addDays(r.end, 1) : addDays(r.end, 1);
  const days = view === "week" ? weekOf(date).days : monthOf(date).grid;
  return (
    <section style={{ maxWidth: 1200 }}>
      <div className="pageTitle"><div>
        <h1>{el ? "Ημερολόγιο περιεχομένου" : "Content calendar"}</h1>
        <p>{el ? "Ώρες Ελλάδας (Europe/Athens). Οι προτάσεις προκύπτουν από τις ευκαιρίες εσόδων· τίποτα δεν δημοσιεύεται χωρίς έγκριση του ιδιοκτήτη." : "Greek time (Europe/Athens). Suggestions come from the revenue opportunities; nothing is published without the owner's approval."}</p>
        <p style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Link href={`/pms/marketing/calendar?view=${view}&date=${prev}`}>← {el ? "Προηγούμενο" : "Previous"}</Link>
          <Link href={`/pms/marketing/calendar?view=${view}&date=${hotelToday()}`}>{el ? "Σήμερα" : "Today"}</Link>
          <Link href={`/pms/marketing/calendar?view=${view}&date=${next}`}>{el ? "Επόμενο" : "Next"} →</Link>
          <Link href={`/pms/marketing/calendar?view=${view === "week" ? "month" : "week"}&date=${date}`}>{view === "week" ? (el ? "Μήνας" : "Month") : (el ? "Εβδομάδα" : "Week")}</Link>
          <Link href="/pms/marketing/studio">Content Studio</Link>
        </p>
      </div></div>
      <CalendarClient
        el={el} view={view} date={date} days={days} month={date.slice(0, 7)} data={data}
        mayDraft={can(u.role, "marketing.draft", u.permissions)} mayApprove={can(u.role, "marketing.approve", u.permissions)} mayKill={can(u.role, "marketing.killswitch", u.permissions)}
      />
    </section>
  );
}
