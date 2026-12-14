package gr.hotelcorali.tv;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputFilter;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.CompoundButton;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Staff set-up: connect this TV to a room with the 6-digit code from PMS → Corali TV, and allow auto-start. */
public class SetupActivity extends Activity {
    private final Handler main = new Handler(Looper.getMainLooper());
    private Prefs prefs;
    private EditText code;
    private EditText server;
    private TextView status;
    private TextView autoStart;
    private TextView screenOff;
    private Button connect;
    private TextView modeNote;
    /** 3rd independent review (finding 6): filled only while the mode allows them (applyGate), else empty and hidden. */
    private TextView installLine, bootLogTitle, bootLog;
    /**
     * 3rd independent review (finding 1a): true while a screen this activity opened itself (Android Settings: overlay,
     * device admin, battery) is in front — leaving for it does not end the PMS window (staff come back); reset in onResume.
     */
    private boolean ownScreenInFront;

    /**
     * 1.30 (security review 14/12, findings 1, 2, 5): every button / field of this screen is gated on what the current
     * mode allows (TvGuard.allowed) — re-checked on onResume, at the end of the PMS window and every 15 s (the outage
     * ends with the next successful check); the screen closes as soon as the gate is closed.
     */
    private final java.util.EnumMap<TvGuard.Action, java.util.List<View>> gated = new java.util.EnumMap<TvGuard.Action, java.util.List<View>>(TvGuard.Action.class);
    /** Buttons whose work is running (kept disabled whatever the mode). */
    private final java.util.Set<View> busy = new java.util.HashSet<View>();
    private static final long RECHECK_MS = 15_000;
    private final Runnable recheck = new Runnable() {
        @Override
        public void run() { applyGate(); }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = new Prefs(this);
        // 1.30 (security review): on a TV with a room the set-up screen opens only inside a set-up window the PMS opened
        // for this TV, or during an outage of its server observed by the running service (recovery: a new code only) —
        // checked here too, not only on the long Back press (e.g. a restored task).
        if (!prefs.setupAllowed()) {
            closeGate();
            return;
        }

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(96, 56, 96, 56);
        box.setBackgroundColor(Color.rgb(15, 52, 62));

        box.addView(text("Corali TV", 40, true));
        box.addView(text(prefs.configured()
                ? Prefs.t("Συνδεδεμένη με το δωμάτιο ", "Connected to room ") + prefs.room()
                : Prefs.t("Η τηλεόραση δεν έχει συνδεθεί ακόμα με δωμάτιο.", "This TV is not connected to a room yet."), 22, false));
        modeNote = text("", 18, false);
        modeNote.setTextColor(Color.rgb(242, 196, 109));
        box.addView(modeNote);
        // 1.21: the current link (server and a fingerprint — never the token) and, after a switch, a one-press
        // restore of the previous link exactly as it was (same room, server and token; no new code needed).
        if (prefs.configured()) {
            box.addView(text(Prefs.t("Σύνδεσμος: ", "Link: ") + prefs.server() + Prefs.t(" · αποτύπωμα ", " · fingerprint ") + LinkHistory.fingerprint(prefs.screenUrl()), 16, false));
        }
        // 1.30: only a previous link on one of the hotel's servers (Prefs.hasPreviousScreen / restorePreviousScreen)
        if (prefs.hasPreviousScreen()) {
            final Button restore = button(Prefs.t("Επαναφορά προηγούμενης σύνδεσης: δωμάτιο ", "Restore previous link: room ") + prefs.previousRoom()
                    + " · " + prefs.previousServer() + Prefs.t(" · αποτύπωμα ", " · fingerprint ") + LinkHistory.fingerprint(prefs.previousScreenUrl()));
            gate(TvGuard.Action.RESTORE, restore);
            restore.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    if (!allowed(TvGuard.Action.RESTORE)) return;
                    new android.app.AlertDialog.Builder(SetupActivity.this)
                            .setMessage(Prefs.t("Η TV θα συνδεθεί ξανά με τον προηγούμενο σύνδεσμο (ίδιο δωμάτιο, server και σύνδεσμο), χωρίς νέο κωδικό. Συνέχεια;",
                                    "The TV will connect again with its previous link (same room, server and link), without a new code. Continue?"))
                            .setPositiveButton(Prefs.t("Επαναφορά", "Restore"), new android.content.DialogInterface.OnClickListener() {
                                @Override
                                public void onClick(android.content.DialogInterface d, int w) {
                                    // only inside the PMS window (Prefs.restorePreviousScreen checks the mode again)
                                    if (!prefs.restorePreviousScreen()) { applyGate(); return; }
                                    BootLog.add(SetupActivity.this, "link restored: room " + prefs.room() + " · " + prefs.server() + " · " + LinkHistory.fingerprint(prefs.screenUrl()));
                                    WakeService.start(SetupActivity.this);
                                    startActivity(new Intent(SetupActivity.this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
                                    finish();
                                }
                            })
                            .setNegativeButton(Prefs.t("Άκυρο", "Cancel"), null).show();
                }
            });
            box.addView(restore);
        }

        box.addView(text(Prefs.t("Κωδικός από το PMS → Corali TV → «Κωδικός εφαρμογής»", "Code from PMS → Corali TV → “App code”"), 20, false));
        code = new EditText(this);
        code.setInputType(InputType.TYPE_CLASS_NUMBER);
        code.setFilters(new InputFilter[]{new InputFilter.LengthFilter(6)});
        code.setTextSize(34);
        code.setTextColor(Color.WHITE);
        code.setHint("000000");
        code.setHintTextColor(Color.GRAY);
        code.setSingleLine(true);
        box.addView(code, new LinearLayout.LayoutParams(420, -2));

        connect = button(Prefs.t("Σύνδεση", "Connect"));
        connect.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) { redeem(); }
        });
        gate(TvGuard.Action.CONNECT_CODE, code, connect);
        box.addView(connect);

        status = text("", 20, false);
        status.setTextColor(Color.rgb(242, 196, 109));
        box.addView(status);

        autoStart = text("", 20, false);
        box.addView(autoStart);
        Button allow = button(Prefs.t("Άδεια αυτόματης εκκίνησης", "Allow auto-start"));
        allow.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) { openOverlaySettings(); }
        });
        gate(TvGuard.Action.SETTINGS_INTENTS, allow);
        box.addView(allow);

        // Screen off from the PMS (check-out / «Σβήσιμο οθόνης»): device admin with the force-lock policy only.
        screenOff = text("", 20, false);
        box.addView(screenOff);
        Button admin = button(Prefs.t("Άδεια σβησίματος οθόνης", "Allow turning the screen off"));
        admin.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (!allowed(TvGuard.Action.SETTINGS_INTENTS)) return;
                Intent i = new Intent(android.app.admin.DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                        .putExtra(android.app.admin.DevicePolicyManager.EXTRA_DEVICE_ADMIN, ScreenAdmin.name(SetupActivity.this))
                        .putExtra(android.app.admin.DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                                Prefs.t("Το Corali TV σβήνει μόνο την οθόνη στο check-out ή από το PMS.", "Corali TV only turns the screen off at check-out or from the PMS."));
                try { startOwn(i); } catch (RuntimeException e) { screenOff.setText(Prefs.t("Η τηλεόραση δεν δείχνει αυτή την άδεια.", "This TV does not offer this permission.")); }
            }
        });
        gate(TvGuard.Action.SETTINGS_INTENTS, admin);
        box.addView(admin);
        Button battery = button(Prefs.t("Χωρίς περιορισμό ενέργειας", "No battery / power limits"));
        battery.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (!allowed(TvGuard.Action.SETTINGS_INTENTS)) return;
                try {
                    startOwn(new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, android.net.Uri.parse("package:" + getPackageName())));
                } catch (RuntimeException e) {
                    try { startOwn(new Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); } catch (RuntimeException ignored) { }
                }
            }
        });
        gate(TvGuard.Action.SETTINGS_INTENTS, battery);
        box.addView(battery);

        // 1.11 pilot: can this app reach the TV's own ADB? Read-only (pm list packages -3); changes nothing.
        final TextView adbResult = text("", 18, false);
        final Button adb = button(Prefs.t("Έλεγχος τοπικού ADB (μόνο ανάγνωση)", "Local ADB check (read-only)"));
        adb.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (!allowed(TvGuard.Action.ADB_CHECK)) return;
                busy.add(adb);
                adb.setEnabled(false);
                adbResult.setText(Prefs.t("Έλεγχος… Αν εμφανιστεί «Να επιτρέπεται ο εντοπισμός σφαλμάτων;», τσεκάρετε «Να επιτρέπεται πάντα» και πατήστε OK (έως 60″).",
                        "Checking… If “Allow USB debugging?” appears, tick “Always allow” and press OK (up to 60 s)."));
                new Thread(new Runnable() {
                    @Override
                    public void run() {
                        final SelfAdbProbe.Result r = SelfAdbProbe.run(getFilesDir(), 60000);
                        runOnUiThread(new Runnable() {
                            @Override
                            public void run() {
                                busy.remove(adb);
                                adb.setEnabled(prefs.setupAction(TvGuard.Action.ADB_CHECK));
                                StringBuilder sb = new StringBuilder();
                                sb.append(r.status == SelfAdbProbe.Status.PASS ? "✓ PASS" : "✗ " + r.status.name()).append(" — ").append(r.detail);
                                if (r.status == SelfAdbProbe.Status.PASS) {
                                    sb.append("\n").append(r.keyAlreadyTrusted
                                            ? Prefs.t("Χωρίς νέα έγκριση (το κλειδί ήταν ήδη εγκεκριμένο)", "No new approval needed (key already trusted)")
                                            : Prefs.t("Χρειάστηκε έγκριση στην TV αυτή τη φορά", "Approval on the TV was needed this time"));
                                    sb.append("\n").append(r.packages.size()).append(Prefs.t(" εφαρμογές τρίτων:", " third-party apps:"));
                                    for (String p : r.packages) sb.append("\n  ").append(p);
                                }
                                adbResult.setText(sb.toString());
                            }
                        });
                    }
                }, "corali-self-adb-probe").start();
            }
        });
        gate(TvGuard.Action.ADB_CHECK, adb);
        box.addView(adb);
        box.addView(adbResult);

        // 1.13: the guest-free reference state used by the check-out clearing (apps, accounts, profiles, Bluetooth).
        final TextView baseResult = text(PrivacyAgent.baselineAt(this) > 0
                ? Prefs.t("Αρχική κατάσταση αποθηκευμένη: ", "Baseline saved: ") + new java.text.SimpleDateFormat("dd/MM/yyyy HH:mm", java.util.Locale.US).format(new java.util.Date(PrivacyAgent.baselineAt(this)))
                : Prefs.t("Δεν έχει αποθηκευτεί αρχική κατάσταση — ο καθαρισμός στο check-out δεν μπορεί να ολοκληρωθεί.", "No baseline saved — the check-out clearing cannot complete."), 18, false);
        final Button baseline = button(Prefs.t("Αποθήκευση αρχικής κατάστασης (TV χωρίς επισκέπτη)", "Save baseline (TV without a guest)"));
        // 1.30: the baseline decides what the check-out clearing keeps — only inside the PMS's set-up window (staff in
        // the room), never in the offline recovery (anyone could be in front of the TV then) nor on a TV without a room
        gate(TvGuard.Action.SAVE_BASELINE, baseline);
        baseline.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (!allowed(TvGuard.Action.SAVE_BASELINE)) return;
                new android.app.AlertDialog.Builder(SetupActivity.this)
                        .setMessage(Prefs.t("Μόνο όταν η TV δεν έχει τίποτα από επισκέπτη: μόνο ο λογαριασμός Google του ξενοδοχείου, οι εφαρμογές του ξενοδοχείου και το τηλεχειριστήριο. Ό,τι υπάρχει τώρα θεωρείται «του ξενοδοχείου» και δεν θα καθαρίζεται.",
                                "Only when the TV has nothing from a guest: just the hotel's Google account, the hotel's apps and the remote. Whatever is there now counts as the hotel's and will not be cleared."))
                        .setPositiveButton(Prefs.t("Αποθήκευση", "Save"), new android.content.DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(android.content.DialogInterface d, int w) {
                                if (!allowed(TvGuard.Action.SAVE_BASELINE)) return; // the window may have ended meanwhile
                                busy.add(baseline);
                                baseline.setEnabled(false);
                                baseResult.setText(Prefs.t("Ανάγνωση…", "Reading…"));
                                new Thread(new Runnable() {
                                    @Override
                                    public void run() {
                                        final String r = PrivacyAgent.saveBaseline(SetupActivity.this);
                                        runOnUiThread(new Runnable() { @Override public void run() {
                                            busy.remove(baseline);
                                            baseline.setEnabled(prefs.setupAction(TvGuard.Action.SAVE_BASELINE));
                                            baseResult.setText(r);
                                        } });
                                    }
                                }, "corali-baseline").start();
                            }
                        })
                        .setNegativeButton(Prefs.t("Άκυρο", "Cancel"), null).show();
            }
        });
        box.addView(baseline);
        box.addView(baseResult);

        // 1.21 (v206): this installation as the PMS sees it (staff compare the first 8 characters before «Approve»).
        // 1.12 pilot: what happened at the last start-ups (receiver, service, attempts, visible or not).
        // 3rd independent review (finding 6): the installation id only on a fresh install (pairing) / in a PMS window, the
        // start-up log only in a PMS window — filled by applyGate while allowed, never on a revoked / offline TV.
        installLine = text("", 16, false);
        gate(TvGuard.Action.INFO_INSTALL, installLine);
        box.addView(installLine);
        bootLogTitle = text(Prefs.t("Καταγραφή εκκίνησης (τελευταίες εγγραφές)", "Start-up log (latest entries)"), 20, true);
        bootLog = text("", 14, false);
        bootLog.setTypeface(Typeface.MONOSPACE);
        gate(TvGuard.Action.INFO_DIAG, bootLogTitle, bootLog);
        box.addView(bootLogTitle);
        box.addView(bootLog);

        CheckBox wake = new CheckBox(this);
        wake.setText(Prefs.t("Άνοιγμα της οθόνης όταν ανάβει η τηλεόραση από αναμονή", "Open the screen when the TV wakes from standby"));
        wake.setTextColor(Color.WHITE);
        wake.setTextSize(20);
        wake.setChecked(prefs.openOnWake());
        wake.setOnCheckedChangeListener(new CompoundButton.OnCheckedChangeListener() {
            @Override
            public void onCheckedChanged(CompoundButton b, boolean on) {
                if (!allowed(TvGuard.Action.OPEN_ON_WAKE)) {
                    if (on != prefs.openOnWake()) b.setChecked(prefs.openOnWake()); // back to the saved value
                    return;
                }
                prefs.setOpenOnWake(on);
                WakeService.start(SetupActivity.this);
            }
        });
        gate(TvGuard.Action.OPEN_ON_WAKE, wake);
        box.addView(wake);

        box.addView(text(Prefs.t("Διεύθυνση server (δεν χρειάζεται αλλαγή)", "Server address (no need to change)"), 16, false));
        server = new EditText(this);
        server.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        server.setText(prefs.server());
        server.setTextSize(18);
        server.setTextColor(Color.WHITE);
        server.setSingleLine(true);
        gate(TvGuard.Action.CONNECT_CODE, server);
        box.addView(server, new LinearLayout.LayoutParams(720, -2));

        if (prefs.configured()) {
            Button back = button(Prefs.t("Επιστροφή στην οθόνη", "Back to the screen"));
            back.setOnClickListener(new View.OnClickListener() {
                // 3rd independent review (finding 1a): staff leaving the set-up screen end the PMS window
                @Override
                public void onClick(View v) { leaveWindow("back button"); finish(); }
            });
            gate(TvGuard.Action.INFO_BASIC, back);
            box.addView(back);
        }

        box.addView(text("v" + versionName(), 14, false));

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.rgb(15, 52, 62));
        scroll.addView(box);
        setContentView(scroll);
        code.requestFocus();
        applyGate();
    }

    /** Registers views that only the given action may use. */
    private void gate(TvGuard.Action a, View... views) {
        java.util.List<View> l = gated.get(a);
        if (l == null) gated.put(a, l = new java.util.ArrayList<View>());
        java.util.Collections.addAll(l, views);
    }

    /** At the moment of use: may this action run now? (A closed gate closes the screen.) */
    private boolean allowed(TvGuard.Action a) {
        TvGuard.Mode m = prefs.setupMode();
        if (m == TvGuard.Mode.CLOSED) { closeGate(); return false; }
        return TvGuard.allowed(m, a);
    }

    /**
     * 1.30 (finding 5): re-checks the gate — closes the screen when it is closed, enables only what the mode allows
     * and schedules the next check (at the end of the PMS window, else in 15 s).
     */
    private void applyGate() {
        main.removeCallbacks(recheck);
        if (isFinishing()) return;
        TvGuard.Mode m = prefs.setupMode();
        if (m == TvGuard.Mode.CLOSED) { closeGate(); return; }
        for (java.util.Map.Entry<TvGuard.Action, java.util.List<View>> e : gated.entrySet()) {
            boolean ok = TvGuard.allowed(m, e.getKey());
            boolean info = e.getKey() == TvGuard.Action.INFO_INSTALL || e.getKey() == TvGuard.Action.INFO_DIAG;
            for (View v : e.getValue()) {
                v.setEnabled(ok && !busy.contains(v));
                v.setFocusable(ok && !info);
                if (info) v.setVisibility(ok ? View.VISIBLE : View.GONE);
            }
        }
        // 3rd independent review (finding 6): the installation id / start-up log text exists only while allowed
        boolean inst = TvGuard.allowed(m, TvGuard.Action.INFO_INSTALL), diag = TvGuard.allowed(m, TvGuard.Action.INFO_DIAG);
        String st = inst ? prefs.identityState() : "";
        installLine.setText(inst ? Prefs.t("Εγκατάσταση: ", "Installation: ") + prefs.installId().substring(0, 8) + "… · "
                + (st.isEmpty() ? Prefs.t("δεν έχει επικοινωνήσει ακόμα", "not reported yet") : st)
                + (prefs.bindingVersion() > 0 ? Prefs.t(" · σύνδεση ", " · binding ") + prefs.bindingVersion() : "") : "");
        String log = diag ? BootLog.tail(this, 40) : "";
        bootLog.setText(diag ? (log.isEmpty() ? Prefs.t("— καμία εγγραφή ακόμα —", "— no entries yet —") : log) : "");
        // 2nd independent review (finding 4): in the offline recovery / on a revoked TV the server field is locked to the
        // host of the TV's last binding (switching host needs a PMS window — TvGuard.connectAllowed)
        String locked = TvGuard.lockedServer(m, prefs.boundHost());
        if (locked != null) {
            if (!locked.equals(server.getText().toString().trim().replaceAll("/+$", ""))) server.setText(locked);
            server.setEnabled(false);
            server.setFocusable(false);
        }
        // 4th independent review (MED 1b): the set-up screen is in use during this PMS window (MainActivity ends it later)
        if (TvGuard.pmsWindow(m)) prefs.markSetupEntered();
        if (m == TvGuard.Mode.OFFLINE_RECOVERY) {
            // 4th independent review (LOW 1): a run of refused checks is not «the server does not answer»
            String[] n = TvGuard.offlineRecoveryNote(Outage.SERVICE.rejected());
            modeNote.setText(Prefs.t(n[0], n[1]));
        } else if (m == TvGuard.Mode.REVOKED) {
            // 5th independent review (NIT 5): a link to a server that is not the hotel's (older app) is not «revoked by the PMS»
            String[] n = TvGuard.revokedNote(prefs.boundElsewhere());
            modeNote.setText(Prefs.t(n[0], n[1]));
        } else if (m == TvGuard.Mode.UNCONFIGURED) {
            modeNote.setText(Prefs.t("Η αποθήκευση αρχικής κατάστασης γίνεται μετά τη σύνδεση, όταν ανοίξει η ρύθμιση από το PMS.",
                    "The baseline is saved after connecting, when setup is opened from the PMS."));
        } else {
            // PMS_WINDOW / PMS_MAINTENANCE — 5th independent review (NIT 7): leaving this screen closes the window
            String[] n = TvGuard.pmsWindowNote(m == TvGuard.Mode.PMS_MAINTENANCE);
            modeNote.setText(Prefs.t(n[0], n[1]));
        }
        long next = RECHECK_MS, left = prefs.setupWindowLeftMs();
        if (TvGuard.pmsWindow(m) && left > 0) next = Math.min(next, left + 100);
        main.postDelayed(recheck, Math.max(250, next));
    }

    private void closeGate() {
        main.removeCallbacks(recheck);
        if (isFinishing()) return;
        android.widget.Toast.makeText(this, Prefs.t("Η ρύθμιση ανοίγει από το PMS", "Setup opens from the PMS"), android.widget.Toast.LENGTH_SHORT).show();
        finish();
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacks(recheck);
        // 4th independent review (MED 1a): destroyed while finishing — e.g. MainActivity (singleTask) came to the front
        // while staff were in an Android Settings screen this screen opened (onStop kept the window then)
        // (leaveWindow does nothing before onCreate set prefs up)
        if (TvGuard.destroyEndsWindow(isFinishing(), isChangingConfigurations())) leaveWindow("set-up screen closed");
        super.onDestroy();
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyGate(); // 1.30 (finding 5): the window may have ended while another screen was in front
        ownScreenInFront = false; // back from a Settings screen this activity opened (3rd review finding 1a)
        if (prefs != null) prefs.endSetupDetour(); // 4th review (MED 1c): back in time (applyGate above ended an expired detour); 5th review (LOW 3): the detour's cap stays (window ends ≤ detour start + 5′)
        autoStart.setText(Prefs.canAutoStart(this)
                ? Prefs.t("✓ Αυτόματη εκκίνηση: επιτρέπεται", "✓ Auto-start: allowed")
                : Prefs.t("✗ Αυτόματη εκκίνηση: δεν επιτρέπεται ακόμα — ενεργοποιήστε «Εμφάνιση πάνω από άλλες εφαρμογές».",
                          "✗ Auto-start: not allowed yet — turn on “Display over other apps”."));
        screenOff.setText(ScreenAdmin.active(this)
                ? Prefs.t("✓ Σβήσιμο οθόνης από το PMS: επιτρέπεται", "✓ Screen off from the PMS: allowed")
                : Prefs.t("✗ Σβήσιμο οθόνης από το PMS: δεν επιτρέπεται ακόμα", "✗ Screen off from the PMS: not allowed yet"));
    }

    @Override
    public void onBackPressed() {
        // 3rd independent review (finding 1a): leaving with Back ends the PMS window (a guest holding Back 3 s later must
        // not find the rest of it)
        leaveWindow("back");
        // Not set up yet: leave to the TV's home screen instead of returning to an empty welcome screen.
        if (prefs.configured()) super.onBackPressed(); else moveTaskToBack(true);
    }

    /**
     * 3rd independent review (finding 1a): the set-up screen stops — Back / finish, Home, another app in front — and is
     * not just being recreated (a configuration change) nor showing a Settings screen it opened itself: the PMS window
     * ends (TvGuard.leaveEndsWindow).
     */
    @Override
    protected void onStop() {
        super.onStop();
        if (prefs == null) return;
        if (TvGuard.leaveEndsWindow(isFinishing(), isChangingConfigurations(), ownScreenInFront)) leaveWindow("left the set-up screen");
    }

    /** Ends a PMS set-up window (plain or maintenance) when staff leave the set-up screen; nothing else changes. */
    private void leaveWindow(String why) {
        if (prefs == null) return;
        boolean open = prefs.setupWindowOpen();
        prefs.endSetupWindow();
        if (open) BootLog.add(this, "set-up window ended: " + why);
    }

    /** Opens a screen of Android (Settings) for staff — leaving for it keeps the PMS window (see onStop). */
    private void startOwn(Intent i) {
        ownScreenInFront = true;
        try {
            startActivity(i);
        } catch (RuntimeException e) {
            ownScreenInFront = false;
            throw e;
        }
        // 4th review (MED 1c): not back within 5 minutes → the window ends (Prefs.setupWindowOpen). 6th review: written only
        // once the Settings screen really opened — a TV without that screen (ActivityNotFoundException) never caps the window.
        // Still before onStop: both run on the main thread, so the lifecycle callback cannot come in between.
        prefs.markSetupDetour();
    }

    private void redeem() {
        if (!allowed(TvGuard.Action.CONNECT_CODE)) return;
        final String c = code.getText().toString().trim();
        final String base = server.getText().toString().trim().replaceAll("/+$", "");
        if (!c.matches("\\d{6}")) { status.setText(Prefs.t("Πληκτρολογήστε τους 6 αριθμούς.", "Type the 6 digits.")); return; }
        // 1.30 (security review): only one of the hotel's servers (fixed list in the app) — never any typed address
        final String origin = TvGuard.origin(base);
        if (origin == null) { status.setText(Prefs.t("Μη αποδεκτός server. Επιτρέπεται μόνο ο server του ξενοδοχείου (π.χ. https://booking.hotelcorali.gr).", "Server not accepted. Only the hotel's server is allowed (e.g. https://booking.hotelcorali.gr).")); return; }
        // 2nd independent review (finding 4): a TV bound before switches host only inside a PMS window — checked here,
        // at the moment of use (before the request), and again before the answer is saved
        if (!prefs.connectAllowed(origin)) { status.setText(hostLocked()); applyGate(); return; }
        // 2nd independent review (finding 3): the device session / key go only to the TV's own server — a code redeemed
        // against the other hotel host is sent unsigned (a production session never reaches the test server)
        final Prefs sign = origin.equals(prefs.tv2Server()) ? prefs : null;
        connect.setEnabled(false);
        status.setText(Prefs.t("Σύνδεση…", "Connecting…"));
        new Thread(new Runnable() {
            @Override
            public void run() {
                String error = null, url = null, room = null, idState = "";
                long binding = -1, screenId = 0;
                try {
                    // 1.21 (v206): the setup code (made by staff for this room) also enrolls this installation.
                    JSONObject r = post(origin + "/api/public/tv/setup", sign, new JSONObject().put("code", c)
                            .put("installId", prefs.installId()).put("version", WakeService.VERSION_CODE).toString());
                    // 1.30: the room link the server returns must be on the hotel's list too (else it is not saved);
                    // 3rd independent review (finding 5): and on the very host the code was redeemed at
                    if (r.optBoolean("ok") && TvGuard.redeemLinkAllowed(r.optString("url"), origin)) {
                        url = r.getString("url");
                        room = r.optString("roomCode");
                        screenId = r.optLong("screenId", 0);
                        JSONObject id = r.optJSONObject("identity");
                        if (id != null) {
                            idState = id.optString("state");
                            binding = id.isNull("bindingVersion") ? -1 : id.optLong("bindingVersion", -1);
                        }
                    } else if (r.optBoolean("ok")) {
                        error = Prefs.t("Μη αποδεκτός σύνδεσμος από τον server.", "The server returned a link that is not accepted.");
                    } else if ("TOO_MANY_ATTEMPTS".equals(r.optString("error"))) {
                        error = Prefs.t("Πολλές προσπάθειες. Δοκιμάστε ξανά σε 30 λεπτά.", "Too many attempts. Try again in 30 minutes.");
                    } else {
                        error = Prefs.t("Λάθος ή ληγμένος κωδικός. Φτιάξτε νέο στο PMS.", "Wrong or expired code. Create a new one in PMS.");
                    }
                } catch (Exception e) {
                    error = Prefs.t("Δεν υπάρχει σύνδεση με τον server. Ελέγξτε το Wi-Fi.", "Cannot reach the server. Check the Wi-Fi.");
                }
                final String fError = error, fUrl = url, fRoom = room, fState = idState;
                final long fBinding = binding, fScreen = screenId;
                main.post(new Runnable() {
                    @Override
                    public void run() {
                        connect.setEnabled(true);
                        if (fError != null) { status.setText(fError); return; }
                        // the mode may have changed while the request ran (window ended, outage over): checked again
                        if (!allowed(TvGuard.Action.CONNECT_CODE)) return;
                        if (!prefs.connectAllowed(origin)) { status.setText(hostLocked()); applyGate(); return; }
                        if (!prefs.saveScreen(fUrl, fRoom, origin)) { status.setText(Prefs.t("Μη αποδεκτός σύνδεσμος από τον server.", "The server returned a link that is not accepted.")); return; }
                        // A new room / binding: the verified binding is the one the PMS just gave (none while pending).
                        prefs.setBinding("VERIFIED".equals(fState) ? fBinding : -1, fScreen, fState);
                        prefs.setSessionUntil(0);
                        prefs.endSetupWindow(); // 1.30 (finding 5): connected — the set-up window does not linger
                        WakeService.start(SetupActivity.this);
                        status.setText(Prefs.t("Συνδέθηκε με το δωμάτιο ", "Connected to room ") + fRoom
                                + ("PENDING".equals(fState) ? Prefs.t(" — αναμένει έγκριση στο PMS (Corali TV → Ταυτότητα TV)", " — waiting for approval in PMS (Corali TV → TV identity)") : ""));
                        startActivity(new Intent(SetupActivity.this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
                        finish();
                    }
                });
            }
        }).start();
    }

    private static String hostLocked() {
        return Prefs.t("Αλλαγή server μόνο όταν ανοίξει η ρύθμιση από το PMS. Χρησιμοποιήστε κωδικό από τον server αυτής της TV.",
                "Changing the server needs setup opened from the PMS. Use a code from this TV's own server.");
    }

    /**
     * POST to a hotel server. signer: the identity headers (1.21 device key / 1.22 device session) — only for the TV's
     * own server (2nd review finding 3), null = unsigned.
     */
    private static JSONObject post(String address, Prefs signer, String body) throws Exception {
        if (!Prefs.allowedUrl(address)) throw new java.io.IOException("HOST_NOT_ALLOWED"); // 1.30: hotel servers only
        HttpURLConnection http = (HttpURLConnection) new URL(address).openConnection();
        http.setInstanceFollowRedirects(false); // 1.30: never follow a redirect away from the hotel server (3xx = failure)
        if (signer != null) signer.sign(http);
        try {
            http.setConnectTimeout(15_000);
            http.setReadTimeout(15_000);
            http.setRequestMethod("POST");
            http.setDoOutput(true);
            http.setRequestProperty("Content-Type", "application/json");
            OutputStream out = http.getOutputStream();
            out.write(body.getBytes(StandardCharsets.UTF_8));
            out.close();
            int code = http.getResponseCode();
            if (code >= 300 && code < 400) throw new java.io.IOException("HTTP_" + code); // a redirect: not the hotel server's answer
            InputStream in = code < 400 ? http.getInputStream() : http.getErrorStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            for (int n; in != null && (n = in.read(chunk)) > 0; ) buf.write(chunk, 0, n);
            return new JSONObject(buf.size() > 0 ? buf.toString("UTF-8") : "{}");
        } finally {
            http.disconnect();
        }
    }

    private void openOverlaySettings() {
        if (!allowed(TvGuard.Action.SETTINGS_INTENTS)) return;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
        try {
            startOwn(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName())));
        } catch (ActivityNotFoundException e) {
            try {
                startOwn(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION));
            } catch (ActivityNotFoundException e2) {
                status.setText(Prefs.t("Αυτή η τηλεόραση δεν έχει τη ρύθμιση. Χρησιμοποιήστε το Projectivy Launcher (άνοιγμα εφαρμογής στην εκκίνηση = Corali TV).",
                        "This TV does not offer the setting. Use Projectivy Launcher (launch app on start-up = Corali TV)."));
            }
        }
    }

    private String versionName() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "";
        }
    }

    private TextView text(String s, int size, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(size);
        t.setTextColor(Color.WHITE);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setPadding(0, 18, 0, 6);
        return t;
    }

    private Button button(String s) {
        Button b = new Button(this);
        b.setText(s);
        b.setTextSize(20);
        b.setAllCaps(false);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
        lp.gravity = Gravity.START;
        lp.topMargin = 8;
        b.setLayoutParams(lp);
        return b;
    }
}
