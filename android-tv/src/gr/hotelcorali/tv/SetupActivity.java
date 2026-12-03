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

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = new Prefs(this);

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(96, 56, 96, 56);
        box.setBackgroundColor(Color.rgb(15, 52, 62));

        box.addView(text("Corali TV", 40, true));
        box.addView(text(prefs.configured()
                ? Prefs.t("Συνδεδεμένη με το δωμάτιο ", "Connected to room ") + prefs.room()
                : Prefs.t("Η τηλεόραση δεν έχει συνδεθεί ακόμα με δωμάτιο.", "This TV is not connected to a room yet."), 22, false));
        // 1.21: the current link (server and a fingerprint — never the token) and, after a switch, a one-press
        // restore of the previous link exactly as it was (same room, server and token; no new code needed).
        if (prefs.configured()) {
            box.addView(text(Prefs.t("Σύνδεσμος: ", "Link: ") + prefs.server() + Prefs.t(" · αποτύπωμα ", " · fingerprint ") + LinkHistory.fingerprint(prefs.screenUrl()), 16, false));
        }
        if (prefs.hasPreviousScreen()) {
            final Button restore = button(Prefs.t("Επαναφορά προηγούμενης σύνδεσης: δωμάτιο ", "Restore previous link: room ") + prefs.previousRoom()
                    + " · " + prefs.previousServer() + Prefs.t(" · αποτύπωμα ", " · fingerprint ") + LinkHistory.fingerprint(prefs.previousScreenUrl()));
            restore.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    new android.app.AlertDialog.Builder(SetupActivity.this)
                            .setMessage(Prefs.t("Η TV θα συνδεθεί ξανά με τον προηγούμενο σύνδεσμο (ίδιο δωμάτιο, server και σύνδεσμο), χωρίς νέο κωδικό. Συνέχεια;",
                                    "The TV will connect again with its previous link (same room, server and link), without a new code. Continue?"))
                            .setPositiveButton(Prefs.t("Επαναφορά", "Restore"), new android.content.DialogInterface.OnClickListener() {
                                @Override
                                public void onClick(android.content.DialogInterface d, int w) {
                                    if (!prefs.restorePreviousScreen()) return;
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
        box.addView(allow);

        // Screen off from the PMS (check-out / «Σβήσιμο οθόνης»): device admin with the force-lock policy only.
        screenOff = text("", 20, false);
        box.addView(screenOff);
        Button admin = button(Prefs.t("Άδεια σβησίματος οθόνης", "Allow turning the screen off"));
        admin.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                Intent i = new Intent(android.app.admin.DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                        .putExtra(android.app.admin.DevicePolicyManager.EXTRA_DEVICE_ADMIN, ScreenAdmin.name(SetupActivity.this))
                        .putExtra(android.app.admin.DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                                Prefs.t("Το Corali TV σβήνει μόνο την οθόνη στο check-out ή από το PMS.", "Corali TV only turns the screen off at check-out or from the PMS."));
                try { startActivity(i); } catch (RuntimeException e) { screenOff.setText(Prefs.t("Η τηλεόραση δεν δείχνει αυτή την άδεια.", "This TV does not offer this permission.")); }
            }
        });
        box.addView(admin);
        Button battery = button(Prefs.t("Χωρίς περιορισμό ενέργειας", "No battery / power limits"));
        battery.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                try {
                    startActivity(new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, android.net.Uri.parse("package:" + getPackageName())));
                } catch (RuntimeException e) {
                    try { startActivity(new Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); } catch (RuntimeException ignored) { }
                }
            }
        });
        box.addView(battery);

        // 1.11 pilot: can this app reach the TV's own ADB? Read-only (pm list packages -3); changes nothing.
        final TextView adbResult = text("", 18, false);
        final Button adb = button(Prefs.t("Έλεγχος τοπικού ADB (μόνο ανάγνωση)", "Local ADB check (read-only)"));
        adb.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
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
                                adb.setEnabled(true);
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
        box.addView(adb);
        box.addView(adbResult);

        // 1.13: the guest-free reference state used by the check-out clearing (apps, accounts, profiles, Bluetooth).
        final TextView baseResult = text(PrivacyAgent.baselineAt(this) > 0
                ? Prefs.t("Αρχική κατάσταση αποθηκευμένη: ", "Baseline saved: ") + new java.text.SimpleDateFormat("dd/MM/yyyy HH:mm", java.util.Locale.US).format(new java.util.Date(PrivacyAgent.baselineAt(this)))
                : Prefs.t("Δεν έχει αποθηκευτεί αρχική κατάσταση — ο καθαρισμός στο check-out δεν μπορεί να ολοκληρωθεί.", "No baseline saved — the check-out clearing cannot complete."), 18, false);
        final Button baseline = button(Prefs.t("Αποθήκευση αρχικής κατάστασης (TV χωρίς επισκέπτη)", "Save baseline (TV without a guest)"));
        baseline.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                new android.app.AlertDialog.Builder(SetupActivity.this)
                        .setMessage(Prefs.t("Μόνο όταν η TV δεν έχει τίποτα από επισκέπτη: μόνο ο λογαριασμός Google του ξενοδοχείου, οι εφαρμογές του ξενοδοχείου και το τηλεχειριστήριο. Ό,τι υπάρχει τώρα θεωρείται «του ξενοδοχείου» και δεν θα καθαρίζεται.",
                                "Only when the TV has nothing from a guest: just the hotel's Google account, the hotel's apps and the remote. Whatever is there now counts as the hotel's and will not be cleared."))
                        .setPositiveButton(Prefs.t("Αποθήκευση", "Save"), new android.content.DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(android.content.DialogInterface d, int w) {
                                baseline.setEnabled(false);
                                baseResult.setText(Prefs.t("Ανάγνωση…", "Reading…"));
                                new Thread(new Runnable() {
                                    @Override
                                    public void run() {
                                        final String r = PrivacyAgent.saveBaseline(SetupActivity.this);
                                        runOnUiThread(new Runnable() { @Override public void run() { baseline.setEnabled(true); baseResult.setText(r); } });
                                    }
                                }, "corali-baseline").start();
                            }
                        })
                        .setNegativeButton(Prefs.t("Άκυρο", "Cancel"), null).show();
            }
        });
        box.addView(baseline);
        box.addView(baseResult);

        // 1.28: Device Owner — lets the check-out clearing REMOVE the guest's Google accounts (only those not in the
        // baseline). Set once by a technician over adb; «release» is the way back, only with the settings unlocked.
        final boolean owner = AccountCleaner.deviceOwner(this);
        final TextView ownerText = text(owner
                ? Prefs.t("✓ Device Owner: ο καθαρισμός στο check-out αφαιρεί τους λογαριασμούς Google του επισκέπτη (όσους δεν είναι στην αρχική κατάσταση). Αν αλλάξει ο λογαριασμός του ξενοδοχείου, αποθηκεύστε νέα αρχική κατάσταση πρώτα.",
                          "✓ Device Owner: the check-out clearing removes the guest's Google accounts (those not in the baseline). If the hotel's account changes, save a new baseline first.")
                : Prefs.t("Device Owner: όχι — οι λογαριασμοί Google του επισκέπτη μόνο μετριούνται στο check-out (αφαιρεί το προσωπικό).",
                          "Device Owner: no — the guest's Google accounts are only counted at check-out (staff remove them)."), 16, false);
        box.addView(ownerText);
        if (owner) {
            final Button release = button(Prefs.t("Κατάργηση Device Owner", "Release Device Owner"));
            release.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    String lock = MenuLock.readFull(SetupActivity.this);
                    // only with Settings readably ENABLED (unlocked from the PMS): never from a locked or unreadable state
                    if (lock.length() < 2 || lock.charAt(0) != 's' || "x234".indexOf(lock.charAt(1)) >= 0 || MenuLock.locked(lock)) {
                        ownerText.setText(Prefs.t("✗ Ξεκλειδώστε πρώτα τις ρυθμίσεις από το PMS (Corali TV → Ξεκλείδωμα) και δοκιμάστε ξανά.", "✗ Unlock the settings from the PMS first (Corali TV → Unlock) and try again."));
                        return;
                    }
                    new android.app.AlertDialog.Builder(SetupActivity.this)
                            .setMessage(Prefs.t("Η Corali TV δεν θα είναι πλέον Device Owner: οι λογαριασμοί του επισκέπτη δεν θα αφαιρούνται αυτόματα και η άδεια σβησίματος οθόνης θα πρέπει να δοθεί ξανά. Για να ξαναγίνει Device Owner χρειάζεται τεχνικός (adb, TV χωρίς λογαριασμούς). Συνέχεια;",
                                    "Corali TV will no longer be Device Owner: guest accounts will not be removed automatically and the screen-off permission must be given again. Making it Device Owner again needs a technician (adb, TV without accounts). Continue?"))
                            .setPositiveButton(Prefs.t("Κατάργηση", "Release"), new android.content.DialogInterface.OnClickListener() {
                                @Override
                                public void onClick(android.content.DialogInterface d, int w) {
                                    boolean ok = AccountCleaner.release(SetupActivity.this);
                                    BootLog.add(SetupActivity.this, "device owner release: " + (ok ? "done" : "failed"));
                                    ownerText.setText(ok ? Prefs.t("✓ Η Corali TV δεν είναι πλέον Device Owner.", "✓ Corali TV is no longer Device Owner.")
                                            : Prefs.t("✗ Η κατάργηση απέτυχε.", "✗ The release failed."));
                                    if (ok) release.setEnabled(false);
                                }
                            })
                            .setNegativeButton(Prefs.t("Άκυρο", "Cancel"), null).show();
                }
            });
            box.addView(release);
        }

        // 1.12 pilot: what happened at the last start-ups (receiver, service, attempts, visible or not).
        // 1.21 (v206): this installation as the PMS sees it (staff compare the first 8 characters before «Approve»).
        String st = prefs.identityState();
        box.addView(text(Prefs.t("Εγκατάσταση: ", "Installation: ") + prefs.installId().substring(0, 8) + "… · "
                + (st.isEmpty() ? Prefs.t("δεν έχει επικοινωνήσει ακόμα", "not reported yet") : st)
                + (prefs.bindingVersion() > 0 ? Prefs.t(" · σύνδεση ", " · binding ") + prefs.bindingVersion() : ""), 16, false));
        box.addView(text(Prefs.t("Καταγραφή εκκίνησης (τελευταίες εγγραφές)", "Start-up log (latest entries)"), 20, true));
        final TextView bootLog = text("", 14, false);
        bootLog.setTypeface(Typeface.MONOSPACE);
        String log = BootLog.tail(this, 40);
        bootLog.setText(log.isEmpty() ? Prefs.t("— καμία εγγραφή ακόμα —", "— no entries yet —") : log);
        box.addView(bootLog);

        CheckBox wake = new CheckBox(this);
        wake.setText(Prefs.t("Άνοιγμα της οθόνης όταν ανάβει η τηλεόραση από αναμονή", "Open the screen when the TV wakes from standby"));
        wake.setTextColor(Color.WHITE);
        wake.setTextSize(20);
        wake.setChecked(prefs.openOnWake());
        wake.setOnCheckedChangeListener(new CompoundButton.OnCheckedChangeListener() {
            @Override
            public void onCheckedChanged(CompoundButton b, boolean on) {
                prefs.setOpenOnWake(on);
                WakeService.start(SetupActivity.this);
            }
        });
        box.addView(wake);

        box.addView(text(Prefs.t("Διεύθυνση server (δεν χρειάζεται αλλαγή)", "Server address (no need to change)"), 16, false));
        server = new EditText(this);
        server.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        server.setText(prefs.server());
        server.setTextSize(18);
        server.setTextColor(Color.WHITE);
        server.setSingleLine(true);
        box.addView(server, new LinearLayout.LayoutParams(720, -2));

        if (prefs.configured()) {
            Button back = button(Prefs.t("Επιστροφή στην οθόνη", "Back to the screen"));
            back.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) { finish(); }
            });
            box.addView(back);
        }

        box.addView(text("v" + versionName(), 14, false));

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.rgb(15, 52, 62));
        scroll.addView(box);
        setContentView(scroll);
        code.requestFocus();
    }

    @Override
    protected void onResume() {
        super.onResume();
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
        // Not set up yet: leave to the TV's home screen instead of returning to an empty welcome screen.
        if (prefs.configured()) super.onBackPressed(); else moveTaskToBack(true);
    }

    private void redeem() {
        final String c = code.getText().toString().trim();
        final String base = server.getText().toString().trim().replaceAll("/+$", "");
        if (!c.matches("\\d{6}")) { status.setText(Prefs.t("Πληκτρολογήστε τους 6 αριθμούς.", "Type the 6 digits.")); return; }
        if (!base.startsWith("https://")) { status.setText(Prefs.t("Ο server πρέπει να ξεκινά με https://", "The server must start with https://")); return; }
        connect.setEnabled(false);
        status.setText(Prefs.t("Σύνδεση…", "Connecting…"));
        new Thread(new Runnable() {
            @Override
            public void run() {
                String error = null, url = null, room = null, idState = "";
                long binding = -1, screenId = 0;
                try {
                    // 1.21 (v206): the setup code (made by staff for this room) also enrolls this installation.
                    signer = prefs;
                    JSONObject r = post(base + "/api/public/tv/setup", new JSONObject().put("code", c)
                            .put("installId", prefs.installId()).put("version", WakeService.VERSION_CODE).toString());
                    if (r.optBoolean("ok") && r.optString("url").startsWith("https://")) {
                        url = r.getString("url");
                        room = r.optString("roomCode");
                        screenId = r.optLong("screenId", 0);
                        JSONObject id = r.optJSONObject("identity");
                        if (id != null) {
                            idState = id.optString("state");
                            binding = id.isNull("bindingVersion") ? -1 : id.optLong("bindingVersion", -1);
                        }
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
                        prefs.saveScreen(fUrl, fRoom, base);
                        // A new room / binding: the verified binding is the one the PMS just gave (none while pending).
                        prefs.setBinding("VERIFIED".equals(fState) ? fBinding : -1, fScreen, fState);
                        prefs.setSessionUntil(0);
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

    /** 1.21: the identity headers for the set-up request (the device key proves the installation id). */
    private static Prefs signer;

    private static JSONObject post(String address, String body) throws Exception {
        HttpURLConnection http = (HttpURLConnection) new URL(address).openConnection();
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
            InputStream in = http.getResponseCode() < 400 ? http.getInputStream() : http.getErrorStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            for (int n; in != null && (n = in.read(chunk)) > 0; ) buf.write(chunk, 0, n);
            return new JSONObject(buf.size() > 0 ? buf.toString("UTF-8") : "{}");
        } finally {
            http.disconnect();
        }
    }

    private void openOverlaySettings() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
        try {
            startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName())));
        } catch (ActivityNotFoundException e) {
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION));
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
