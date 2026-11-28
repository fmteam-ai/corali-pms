"use client";
import { useState } from "react";

/** v186: rooms that housekeeping has not approved are not sold for today and nobody is checked into them. */
export function ReadinessSettings({ initial }: { initial: { blockSameDay: boolean; blockCheckin: boolean; tvPrivacyCheckin: "off" | "warn" | "block" } }) {
  const [s, setS] = useState(initial);
  const [msg, setMsg] = useState("");
  async function save(next: typeof s) {
    setS(next); setMsg("");
    const r = await fetch("/api/pms/housekeeping/readiness", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) }).catch(() => null);
    setMsg(r?.ok ? "Αποθηκεύτηκε." : "Η αποθήκευση απέτυχε.");
  }
  return (
    <section className="card hkInspectors">
      <h2>Δωμάτια που δεν είναι έτοιμα</h2>
      <p className="muted">«Έτοιμο» είναι ένα δωμάτιο χωρίς ανοιχτή εργασία housekeeping (για καθάρισμα, σε καθαρισμό, σε αναμονή έγκρισης, βλάβη). Για αφίξεις <b>επόμενων</b> ημερών το δωμάτιο πωλείται κανονικά, αφού θα έχει καθαριστεί ως τότε.</p>
      <label className="check"><input type="checkbox" checked={s.blockSameDay} onChange={(e) => void save({ ...s, blockSameDay: e.target.checked })} /> Να μην πωλείται για άφιξη <b>σήμερα</b> (σελίδα κρατήσεων και Booking.com / Airbnb / Expedia μέσω channel manager) μέχρι να εγκριθεί. Μόλις εγκριθεί, γίνεται ξανά διαθέσιμο αυτόματα.</label>
      <label className="check"><input type="checkbox" checked={s.blockCheckin} onChange={(e) => void save({ ...s, blockCheckin: e.target.checked })} /> Να μη γίνεται check-in σε δωμάτιο που δεν έχει εγκριθεί.</label>
      <label style={{ display: "grid", gap: 6, marginTop: 12 }}>
        <span><b>Τηλεόραση χωρίς επιβεβαιωμένη εκκαθάριση του προηγούμενου επισκέπτη</b> (Corali TV — λογαριασμοί YouTube / Netflix κ.λπ.):</span>
        <select value={s.tvPrivacyCheckin} onChange={(e) => void save({ ...s, tvPrivacyCheckin: e.target.value as typeof s.tvPrivacyCheckin })}>
          <option value="warn">Προειδοποίηση — το check-in γίνεται, με ειδοποίηση στη ρεσεψιόν (προεπιλογή)</option>
          <option value="block">Φραγή — να μη γίνεται check-in μέχρι να επιβεβαιωθεί (ή να ελεγχθεί η TV από το προσωπικό)</option>
          <option value="off">Ανενεργό — το check-in όπως πριν από τη v205</option>
        </select>
        <small className="muted">Ο κανόνας αφορά μόνο το check-in. Σε κάθε περίπτωση η Παράδοση δωματίων δεν δείχνει ποτέ έτοιμη μια TV χωρίς επιβεβαιωμένη εκκαθάριση, και όταν υπάρχει επισκέπτης πριν από την επιβεβαίωση στέλνεται ειδοποίηση υψηλής προτεραιότητας. Μια TV <b>χωρίς</b> εκκαθάριση στο check-out δεν μπλοκάρει ποτέ το check-in — εμφανίζεται μόνο σημείωση.</small>
      </label>
      <p className="notice" role="status">{msg}</p>
    </section>
  );
}
