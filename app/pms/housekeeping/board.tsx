"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import type { MaintenanceSeverity } from "@/lib/maintenance";
import { DefectForm } from "../maintenance/defect-form";
import { NoticeModal } from "../maintenance/notice-modal";
import { canApproveInspection, checklistFor, checklistLabels, checklistProgress } from "@/lib/housekeeping";
import { housekeepingColors, housekeepingState } from "@/lib/tape-chart";
import { pmsT, type PmsKey, type PmsLang } from "@/lib/pms-i18n";

type Task = { id: number; room_id: number; room_code: string; room_type: string; task_type: string; status: string; assigned_to: string | null; assigned_name: string | null; cleaned_by_staff_id: number | null; notes: string | null; inspection_notes: string | null; checklist_json: string ; inspector_id?: number | null; inspector_name?: string | null; expected_ready_at?: number | null };
type Room = { id: number; code: string; operational_status: string; open_task_status: string | null; dnd_since?: number | string | null; clean_req?: number | string | null; open_notices?: number; top_notice?: { severity: string } | null };
type Filter = "mine" | "all" | "review" | "ooo";
type Pending = { taskId: number; action: "report_issue" | "reject" | "repair_done" } | null;

export function HousekeepingBoard({ lang, initialTasks, rooms, userId, canWrite, canInspect = false, canResolve = false }: { lang: PmsLang; initialTasks: Task[]; rooms: Room[]; userId: number; canWrite: boolean; canInspect?: boolean; canResolve?: boolean }) {
  const t = pmsT(lang);
  const router = useRouter();
  const [noticeRoom, setNoticeRoom] = useState<{ id: number; code: string } | null>(null);
  const labels = checklistLabels[lang];
  const [tasks, setTasks] = useState(initialTasks);
  const [checks, setChecks] = useState<Record<number, Record<string, boolean>>>(() => Object.fromEntries(initialTasks.map((x) => { try { return [x.id, JSON.parse(x.checklist_json || "{}")]; } catch { return [x.id, {}]; } })));
  const [filter, setFilter] = useState<Filter>(initialTasks.some((x) => x.assigned_to === String(userId)) ? "mine" : "all");
  const [pending, setPending] = useState<Pending>(null);
  const [notes, setNotes] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const label = (prefix: string, key: string) => { const k = `${prefix}.${key}` as PmsKey; return t(k) === k ? key : t(k); };

  async function act(task: Task, action: string, extra: { notes?: string; severity?: MaintenanceSeverity; photos?: string[]; expectedReadyAt?: number } = {}): Promise<boolean> {
    setBusy(task.id);
    try {
      const r = await fetch(`/api/pms/housekeeping/${task.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, checklist: checks[task.id] ?? {}, ...extra }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg(label("err", d.error ?? "UPDATE_FAILED") === (d.error ?? "UPDATE_FAILED") ? t("desk.actionFailed") : label("err", d.error)); return false; }
      setTasks((a) => a.map((v) => (v.id === task.id ? { ...v, ...d.task } : v)));
      setMsg(t("hkb.updated"));
      setPending(null);
      setNotes("");
      if (action === "report_issue") router.refresh();
      return true;
    } finally {
      setBusy(null);
    }
  }

  // v207 (owner 12/12/2026): a room marked dirty with no open task (e.g. after a test or an old data state) had no way
  // back to «clean» from the UI, so check-in stayed blocked; the board now opens a cleaning task for it.
  const orphanDirty = rooms.filter((r) => r.operational_status === "dirty" && r.open_task_status == null && !tasks.some((x) => Number(x.room_id) === Number(r.id) && x.status !== "ready"));
  async function openCleaning(room: Room) {
    setBusy(-Number(room.id));
    try {
      const r = await fetch("/api/pms/housekeeping", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ roomId: Number(room.id), taskType: "departure_clean" }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.task) { setMsg(t("desk.actionFailed")); return; }
      setTasks((a) => [{ ...d.task, room_code: room.code, room_type: "", assigned_name: null, inspector_id: null }, ...a]);
      setChecks((c) => ({ ...c, [Number(d.task.id)]: {} }));
      setFilter("all");
      setMsg(`${room.code}: ${lang === "en" ? "cleaning task opened." : "άνοιξε εργασία καθαρισμού."}`);
    } finally {
      setBusy(null);
    }
  }

  // Guests can switch on "Do not disturb" from the room TV (Corali TV → Requests).
  const dndRooms = new Set(rooms.filter((r) => r.dnd_since != null).map((r) => Number(r.id)));
  // v185: the room's second person, or anyone with «Έγκριση» (owner / admin), approves.
  const mayApprove = (x: Task) => (x.status === "cleaned" || x.status === "repaired") && canApproveInspection({ userId, canInspect, cleanerId: x.cleaned_by_staff_id, inspectorId: x.inspector_id ?? null });
  const shown = tasks.filter((x) => filter === "all" ? true : filter === "mine" ? x.assigned_to === String(userId) : filter === "review" ? mayApprove(x) : x.status === "out_of_order");
  const counts: Record<Filter, number> = { mine: tasks.filter((x) => x.assigned_to === String(userId) && x.status !== "ready").length, all: tasks.filter((x) => x.status !== "ready").length, review: tasks.filter(mayApprove).length, ooo: tasks.filter((x) => x.status === "out_of_order").length };

  return (
    <>
      <div className="hkRooms" aria-label={t("hkb.rooms")}>
        {rooms.map((r) => { const state = housekeepingState(r.operational_status, r.open_task_status); return <button type="button" key={r.id} title={t(`hk.${state}` as PmsKey)} onClick={() => setNoticeRoom({ id: r.id, code: r.code })}><i style={{ background: housekeepingColors[state] }} />{r.code}{r.dnd_since != null && <span className="dndBadge" title={t("hk.dnd")}>DND</span>}{r.top_notice && <span className={`defectBadge sev-${r.top_notice.severity}`} aria-label={t("mnt.badge", { n: r.open_notices ?? 1, severity: t(`mnt.sev.${r.top_notice.severity}` as PmsKey) })}>{r.top_notice.severity === "minor" ? "🛠️" : "⚠️"}</span>}</button>; })}
      </div>
      {/* v176: rooms whose guest asked for cleaning (TV or phone); closed when the cleaning is completed. */}
      {rooms.some((r) => r.clean_req != null) && <p className="notice hkCleanReq">🧹 {t("hk.cleanReq")}: {rooms.filter((r) => r.clean_req != null).map((r) => <b key={r.id}>{r.code} ({new Date(Number(r.clean_req)).toLocaleTimeString(lang === "en" ? "en-GB" : "el-GR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" })}) </b>)}</p>}
      {canWrite && orphanDirty.length > 0 && <p className="notice hkCleanReq">{lang === "en" ? "Dirty rooms without a cleaning task:" : "Δωμάτια «προς καθαρισμό» χωρίς εργασία:"} {orphanDirty.map((r) => <button key={r.id} type="button" className="secondary" disabled={busy !== null} onClick={() => void openCleaning(r)}>＋ {lang === "en" ? "Cleaning" : "Καθαρισμός"} {r.code}</button>)}</p>}
      <div className="segmented hkFilters" role="group">
        {(["mine", "all", "review", "ooo"] as const).map((f) => <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>{t(f === "mine" ? "hkb.mine" : f === "all" ? "hkb.all" : f === "review" ? "hkb.review" : "hkb.ooo")} · {counts[f]}</button>)}
      </div>
      <p className="notice" role="status">{msg}</p>
      {shown.length === 0 && <p>{t("hkb.empty")}</p>}
      <div className="hkBoard">
        {shown.map((task) => {
          const steps = checklistFor(task.task_type);
          const done = checklistProgress(checks[task.id], task.task_type);
          const reviewer = mayApprove(task);
          const form = pending?.taskId === task.id ? pending : null;
          return (
            <article key={task.id} className={`hkCard st-${task.status}`}>
              <header>
                <div><h2>{t("hkb.room", { code: task.room_code })}{dndRooms.has(task.room_id) && <span className="dndBadge">🚫 {t("hk.dnd")}</span>}</h2><small>{task.room_type} · {label("hkb.type", task.task_type)}</small></div>
                <span className={`hkStatus st-${task.status}`}>{label("hkb.st", task.status)}</span>
              </header>
              {["todo", "in_progress", "cleaned", "repaired"].includes(task.status) && (
                <p className="hkEta">⏱ {t("hkb.eta")}: <b>{task.expected_ready_at ? new Date(Number(task.expected_ready_at)).toLocaleTimeString(lang === "el" ? "el-GR" : "en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" }) : t("hkb.etaUnknown")}</b>
                  {canWrite && <input type="time" aria-label={t("hkb.eta")} onChange={(e) => { const v = e.target.value; if (!/^\d{2}:\d{2}$/.test(v)) return; const d = new Date(); const local = new Date(d.toLocaleString("en-US", { timeZone: "Europe/Athens" })); const target = new Date(d.getTime() + ((Number(v.slice(0, 2)) * 60 + Number(v.slice(3))) - (local.getHours() * 60 + local.getMinutes())) * 60_000); void act(task, "set_eta", { expectedReadyAt: target.getTime() }); }} />}</p>
              )}
              <p className="hkAssigned">{t("hkb.assigned")}: {task.assigned_name ?? t("hkb.unassigned")} · {task.inspector_name ? t("hkb.approvedBy", { name: task.inspector_name }) : t("hkb.approvedByAdmin")}</p>
              {task.notes && <p className="hkIssue"><b>{t("hkb.notes")}:</b> {task.notes}</p>}
              {task.inspection_notes && task.status !== "ready" && <p className="hkIssue"><b>{t("hkb.inspectionNotes")}:</b> {task.inspection_notes}</p>}
              {task.status === "in_progress" && (
                <fieldset className="hkChecklist">
                  <legend>{t("hkb.checklist")} · {t("hkb.progress", { done, total: steps.length })}</legend>
                  <progress max={steps.length} value={done} />
                  {steps.map((key, i) => (
                    <label key={key} className={checks[task.id]?.[key] ? "done" : undefined}>
                      <input type="checkbox" disabled={!canWrite} checked={checks[task.id]?.[key] ?? false} onChange={(e) => setChecks((a) => ({ ...a, [task.id]: { ...a[task.id], [key]: e.target.checked } }))} />
                      <span>{i + 1}. {labels[key]}</span>
                    </label>
                  ))}
                </fieldset>
              )}
              {form?.action === "report_issue" && <DefectForm lang={lang} onCancel={() => setPending(null)} onSubmit={(x) => act(task, "report_issue", { notes: x.description, severity: x.severity, photos: x.photos })} />}
              {form && form.action !== "report_issue" && (
                <div className="hkForm">
                  <label>{t("hkb.describe")}<textarea value={notes} maxLength={2000} autoFocus onChange={(e) => setNotes(e.target.value)} /></label>
                  <div className="actions">
                    <button type="button" disabled={!notes.trim() || busy === task.id} onClick={() => act(task, form.action, { notes: notes.trim() })}>{t("hkb.submit")}</button>
                    <button type="button" className="secondaryButton" onClick={() => { setPending(null); setNotes(""); }}>{t("hkb.cancel")}</button>
                  </div>
                </div>
              )}
              {(canWrite || reviewer) && !form && (
                <div className="actions hkActions">
                  {canWrite && task.status === "todo" && <button disabled={busy === task.id} onClick={() => act(task, "start")}>{t("hkb.start")}</button>}
                  {canWrite && task.status === "in_progress" && <button disabled={busy === task.id || done < steps.length} onClick={() => act(task, "complete")}>{t("hkb.complete")}</button>}
                  {(task.status === "cleaned" || task.status === "repaired") && (reviewer
                    ? <><button disabled={busy === task.id} onClick={() => act(task, "approve")}>{t("hkb.approve")}</button><button className="danger" onClick={() => setPending({ taskId: task.id, action: "reject" })}>{t("hkb.reject")}</button></>
                    : <small>{task.inspector_id && task.inspector_id === userId ? t("hkb.secondPerson") : task.inspector_name ? t("hkb.waitInspector", { name: task.inspector_name }) : t("hkb.waitAdmin")}</small>)}
                  {canWrite && task.status === "out_of_order" && (canResolve
                    ? <button onClick={() => setNoticeRoom({ id: task.room_id, code: task.room_code })}>{t("hkb.resolveDefect")}</button>
                    : <button onClick={() => setPending({ taskId: task.id, action: "repair_done" })}>{t("hkb.repairDone")}</button>)}
                  {canWrite && (task.status === "todo" || task.status === "in_progress") && <button className="danger" onClick={() => setPending({ taskId: task.id, action: "report_issue" })}>{t("hkb.report")}</button>}
                </div>
              )}
            </article>
          );
        })}
      </div>
      {noticeRoom && <NoticeModal lang={lang} roomId={noticeRoom.id} roomCode={noticeRoom.code} canResolve={canResolve} canReport={canWrite || canResolve} onClose={() => setNoticeRoom(null)} onChanged={() => router.refresh()} />}
    </>
  );
}
