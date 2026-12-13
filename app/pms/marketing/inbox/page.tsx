// Social Manager S6 — Social inbox & leads (Greek first, phone-friendly). Conversations from Facebook / Instagram /
// WhatsApp (DMs and comments) in SLA order with the reply suggestion, reviews with PII-free drafts, UGC permission
// requests and the 3-step activation of automatic replies (default: suggestions only).
import { requireUser } from "@/lib/auth";
import { getPmsLang } from "@/lib/pms-lang";
import { can } from "@/lib/security/permissions";
import { inboxState } from "@/lib/marketing/inbox-service";
import { InboxClient } from "./inbox-client";

export default async function MarketingInboxPage({ searchParams }: { searchParams: Promise<{ lead?: string }> }) {
  const u = await requireUser("marketing.inbox");
  const el = (await getPmsLang()) !== "en";
  const [initial, sp] = await Promise.all([inboxState(u.ownerId), searchParams]);
  const lead = Number(sp.lead);
  return (
    <section style={{ maxWidth: 1000 }}>
      <div className="pageTitle"><div>
        <h1>{el ? "Εισερχόμενα social & leads" : "Social inbox & leads"}</h1>
        <p>{el ? "Μηνύματα και σχόλια από όσους έγραψαν πρώτοι. Το σύστημα προτείνει απάντηση μόνο για πληροφορίες, παροχές, διαθεσιμότητα και δημοσιευμένες τιμές· όλα τα υπόλοιπα τα απαντά άνθρωπος." : "Messages and comments from people who wrote first. Replies are suggested only for information, amenities, availability and published prices; everything else is answered by a person."}</p>
      </div></div>
      <InboxClient el={el} initial={initial} meId={u.id} openLead={Number.isInteger(lead) && lead > 0 ? lead : null}
        mayApprove={can(u.role, "marketing.approve", u.permissions)} mayStop={can(u.role, "marketing.killswitch", u.permissions)} mayDraft={can(u.role, "marketing.draft", u.permissions)} />
    </section>
  );
}
