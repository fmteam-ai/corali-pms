"use client";
// Video & Reels — chunked upload of a video or a music track (phones over hotel Wi-Fi: 8 MB parts, each retried, and a
// lost answer resumes from what the server already has). The server checks the type, removes location metadata and
// makes a poster; the file then waits for a person to confirm its rights (music: also its licence link).
import { useRef, useState, type CSSProperties } from "react";
import { videoErrorText } from "@/lib/marketing/video-labels";

const field: CSSProperties = { display: "flex", flexDirection: "column", gap: 4 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Answer = { ok?: boolean; error?: string; errors?: string[]; received?: number; token?: string; chunkBytes?: number; id?: number };

async function call(method: "POST" | "PUT", body: BodyInit, headers: Record<string, string>): Promise<{ status: number; d: Answer }> {
  const r = await fetch("/api/pms/marketing/video-upload", { method, body, headers });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

export function MediaUpload({ el, onDone }: { el: boolean; onDone: () => void }) {
  const [kind, setKind] = useState<"video" | "audio">("video");
  const [pct, setPct] = useState<number | null>(null);
  const [msg, setMsg] = useState("");
  const stop = useRef(false);
  const L = el ? "el" : "en";

  async function upload(form: HTMLFormElement) {
    const f = new FormData(form), file = f.get("file");
    if (!(file instanceof File) || !file.size) { setMsg(videoErrorText("INVALID_FILE", L)); return; }
    stop.current = false; setMsg(""); setPct(0);
    try {
      const s = await call("POST", JSON.stringify({ action: "start", kind, title: String(f.get("title") ?? ""), size: file.size }), { "Content-Type": "application/json" });
      if (!s.d.ok || !s.d.token) throw Error(s.d.error ?? "UPLOAD_FAILED");
      const token = s.d.token, size = Math.max(1, Number(s.d.chunkBytes) || 8 * 1_048_576);
      let offset = 0, tries = 0;
      while (offset < file.size) {
        if (stop.current) throw Error("CANCELLED");
        const part = file.slice(offset, Math.min(file.size, offset + size));
        let r: { status: number; d: Answer };
        try { r = await call("PUT", part, { "Content-Type": "application/octet-stream", "x-upload-token": token, "x-upload-offset": String(offset) }); }
        catch { r = { status: 0, d: { error: "NETWORK" } }; }
        if (r.d.ok) { offset = Number(r.d.received); tries = 0; setPct(Math.round((offset / file.size) * 100)); continue; }
        if (r.d.error === "OFFSET_MISMATCH" && r.d.errors?.[0]) { offset = Number(r.d.errors[0]); continue; }
        // Network / server hiccup: retry the same part (up to 6 times, waiting longer each time).
        if ((r.status === 0 || r.status >= 500) && r.d.error !== "DISK_FULL" && tries < 6) { tries += 1; setMsg(videoErrorText("NETWORK", L)); await wait(1500 * tries); continue; }
        throw Error(r.d.error ?? "UPLOAD_FAILED");
      }
      setMsg(el ? "Έλεγχος και αφαίρεση τοποθεσίας στον server…" : "Checking and removing location on the server…");
      const done = await call("POST", JSON.stringify({ action: "finish", token }), { "Content-Type": "application/json" });
      if (!done.d.ok) throw Error(done.d.error ?? "UPLOAD_FAILED");
      setMsg(el ? `Καταχωρήθηκε (#${done.d.id}). Επιβεβαιώστε τα δικαιώματα${kind === "audio" ? " και την άδεια της μουσικής" : ""} για να χρησιμοποιηθεί.` : `Registered (#${done.d.id}). Confirm the rights${kind === "audio" ? " and the music licence" : ""} before use.`);
      form.reset();
      onDone();
    } catch (e) {
      const code = e instanceof Error ? e.message : "UPLOAD_FAILED";
      setMsg(code === "CANCELLED" ? (el ? "Ακυρώθηκε." : "Cancelled.") : videoErrorText(code, L));
    } finally { setPct(null); }
  }

  return (
    <article>
      <h2>{el ? "Βίντεο & μουσική" : "Video & music"}</h2>
      <p className="muted">{el
        ? "Βίντεο mp4 / mov / webm (έως 200 MB) ή μουσική χωρίς πνευματικά δικαιώματα από δωρεάν βιβλιοθήκη (π.χ. Pixabay Music) με την άδειά της. Η τοποθεσία αφαιρείται αυτόματα."
        : "Video mp4 / mov / webm (up to 200 MB) or royalty-free music from a free library (e.g. Pixabay Music) with its licence. Location data is removed automatically."}</p>
      <form onSubmit={(e) => { e.preventDefault(); void upload(e.currentTarget); }} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <fieldset style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <legend>{el ? "Είδος" : "Kind"}</legend>
          <label><input type="radio" name="kind" checked={kind === "video"} onChange={() => setKind("video")} /> {el ? "Βίντεο" : "Video"}</label>
          <label><input type="radio" name="kind" checked={kind === "audio"} onChange={() => setKind("audio")} /> {el ? "Μουσική" : "Music"}</label>
        </fieldset>
        <label style={field}>{el ? "Τίτλος" : "Title"}<input name="title" maxLength={200} /></label>
        <label style={field}>{el ? "Αρχείο" : "File"}
          <input name="file" type="file" required accept={kind === "video" ? "video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm" : "audio/mpeg,audio/mp4,audio/x-m4a,audio/wav,audio/ogg,.mp3,.m4a,.wav,.ogg"} />
        </label>
        {pct !== null && <progress max={100} value={pct} aria-label={el ? "Πρόοδος μεταφοράς" : "Upload progress"} style={{ width: "100%" }} />}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="submit" className="primaryAction" disabled={pct !== null}>{pct !== null ? `${pct}%` : el ? "Ανέβασμα" : "Upload"}</button>
          {pct !== null && <button type="button" className="secondaryButton" onClick={() => { stop.current = true; }}>{el ? "Ακύρωση" : "Cancel"}</button>}
        </div>
      </form>
      <p className="notice" role="status" aria-live="polite">{msg}</p>
    </article>
  );
}
