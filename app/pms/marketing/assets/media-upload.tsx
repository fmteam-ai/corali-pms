"use client";
// Video & Reels — chunked upload of a video or a music track (phones over hotel Wi-Fi: 8 MB parts, each retried, and a
// lost answer resumes from what the server already has). The server checks the type, removes location metadata and
// makes a poster; the file then waits for a person to confirm its rights (music: also its licence link).
import { useRef, useState, type CSSProperties } from "react";
import { videoErrorText } from "@/lib/marketing/video-labels";

const field: CSSProperties = { display: "flex", flexDirection: "column", gap: 4 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Answer = { ok?: boolean; error?: string; errors?: string[]; received?: number; token?: string; chunkBytes?: number; id?: number };

// Resume after a reload / phone sleep: the token and the bytes the server confirmed are remembered per file (name,
// size, last change) in this browser for up to 23 h (the server keeps an open upload 24 h). Storage may be unavailable
// (private mode): then the upload simply starts over.
type Saved = { token: string; offset: number; chunkBytes: number; at: number };
const resumeKey = (kind: string, f: File) => `corali-upload:${kind}:${f.name}:${f.size}:${f.lastModified}`;
function loadResume(key: string): Saved | null {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null") as Saved | null;
    return v && typeof v.token === "string" && Number(v.offset) >= 0 && Date.now() - Number(v.at) < 23 * 3_600_000 ? v : null;
  } catch { return null; }
}
function saveResume(key: string, v: Saved | null) {
  try { if (v) localStorage.setItem(key, JSON.stringify(v)); else localStorage.removeItem(key); } catch { /* storage unavailable */ }
}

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
    const key = resumeKey(kind, file);
    try {
      let saved = loadResume(key);
      if (saved) setMsg(el ? "Συνέχεια της προηγούμενης μεταφοράς…" : "Resuming the earlier upload…");
      if (!saved) {
        const s = await call("POST", JSON.stringify({ action: "start", kind, title: String(f.get("title") ?? ""), size: file.size }), { "Content-Type": "application/json" });
        if (!s.d.ok || !s.d.token) throw Error(s.d.error ?? "UPLOAD_FAILED");
        saved = { token: s.d.token, offset: 0, chunkBytes: Math.max(1, Number(s.d.chunkBytes) || 8 * 1_048_576), at: Date.now() };
        saveResume(key, saved);
      }
      const token = saved.token, size = saved.chunkBytes;
      // The remembered offset is a hint: the server answers OFFSET_MISMATCH with what it really has.
      let offset = Math.min(saved.offset, file.size - 1), tries = 0;
      while (offset < file.size) {
        if (stop.current) throw Error("CANCELLED");
        const part = file.slice(offset, Math.min(file.size, offset + size));
        let r: { status: number; d: Answer };
        try { r = await call("PUT", part, { "Content-Type": "application/octet-stream", "x-upload-token": token, "x-upload-offset": String(offset) }); }
        catch { r = { status: 0, d: { error: "NETWORK" } }; }
        if (r.d.ok) { offset = Number(r.d.received); tries = 0; saveResume(key, { token, offset, chunkBytes: size, at: saved.at }); setPct(Math.round((offset / file.size) * 100)); continue; }
        // The remembered upload expired or was closed on the server: forget it and start again from zero.
        if (r.d.error === "UPLOAD_CLOSED" || r.d.error === "NOT_FOUND") { saveResume(key, null); throw Error("RESUME_EXPIRED"); }
        if (r.d.error === "OFFSET_MISMATCH" && r.d.errors?.[0]) { offset = Number(r.d.errors[0]); continue; }
        // Network / server hiccup: retry the same part (up to 6 times, waiting longer each time).
        if ((r.status === 0 || r.status >= 500) && r.d.error !== "DISK_FULL" && tries < 6) { tries += 1; setMsg(videoErrorText("NETWORK", L)); await wait(1500 * tries); continue; }
        throw Error(r.d.error ?? "UPLOAD_FAILED");
      }
      setMsg(el ? "Έλεγχος και αφαίρεση τοποθεσίας στον server…" : "Checking and removing location on the server…");
      const done = await call("POST", JSON.stringify({ action: "finish", token }), { "Content-Type": "application/json" });
      saveResume(key, null); // finished or refused: the session is closed either way
      if (!done.d.ok) throw Error(done.d.error ?? "UPLOAD_FAILED");
      setMsg(el ? `Καταχωρήθηκε (#${done.d.id}). Επιβεβαιώστε τα δικαιώματα${kind === "audio" ? " και την άδεια της μουσικής" : ""} για να χρησιμοποιηθεί.` : `Registered (#${done.d.id}). Confirm the rights${kind === "audio" ? " and the music licence" : ""} before use.`);
      form.reset();
      onDone();
    } catch (e) {
      const code = e instanceof Error ? e.message : "UPLOAD_FAILED";
      if (code === "CANCELLED") saveResume(key, null);
      if (code === "RESUME_EXPIRED") { setMsg(el ? "Η προηγούμενη μεταφορά έληξε — πατήστε ξανά «Ανέβασμα» για νέα." : "The earlier upload expired — press Upload again to start over."); return; }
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
