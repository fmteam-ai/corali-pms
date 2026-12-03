package gr.hotelcorali.tv;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * v207 account cleanup — the SHIPPED AccountCleanup step over a fake TV (no device): gates, order, one account at a
 * time, fresh-inventory verification, the lock put back after every outcome, the provider's run closed, the ADB
 * allow-list. The UI itself is exercised on the emulator (HostAccountTest / emulator-account-cleanup.sh).
 *   javac … AccountCleanupTest.java && java -cp … gr.hotelcorali.tv.AccountCleanupTest
 */
public class AccountCleanupTest {
  static int n = 0;
  static void check(boolean ok, String what) { n++; if (!ok) { System.out.println("FAIL " + what); System.exit(1); } System.out.println("ok   " + what); }
  static String h(String name, String type) { return PrivacyParse.sha(name + "|" + type); }

  /** A fake TV: user 0's accounts, the Settings lock, and what «am instrument» does (scripted per call). */
  static class Tv implements LockWatch.Shell {
    final Map<String, String> accounts = new LinkedHashMap<String, String>(); // name → type
    boolean locked = true, relockWorks = true, readable = true;
    String user10 = ""; // review: a second Android user's block (Xiaomi user 10) after user 0's
    String currentUser = "0";
    final List<String> log = new ArrayList<String>();
    final List<String> instrumentScript = new ArrayList<String>(); // per call: REMOVE | REMOVE_ALSO:<name> | <result> | LOST | CLAIM
    int instrumentCalls = 0;
    boolean windowOpenDuringInstrument = true, runLiveDuringInstrument = true;
    public SelfAdbProbe.Result run(String c) {
      log.add(c);
      if (!SelfAdbProbe.allowed(c)) return res(SelfAdbProbe.Status.COMMAND_FAILED, "NOT_ALLOWED");
      if (c.equals("shell:dumpsys account")) {
        if (!readable) return res(SelfAdbProbe.Status.TIMEOUT, "");
        StringBuilder b = new StringBuilder("User UserInfo{0:Owner:c13} running:\n  Accounts: " + accounts.size() + "\n");
        for (Map.Entry<String, String> e : accounts.entrySet()) b.append("    Account {name=").append(e.getKey()).append(", type=").append(e.getValue()).append("}\n");
        b.append("\n  AccountId, Action_Type, timestamp, UID, TableName, Key\n");
        b.append(user10);
        return res(SelfAdbProbe.Status.PASS, b.toString());
      }
      if (c.equals("shell:am get-current-user")) return res(SelfAdbProbe.Status.PASS, currentUser + "\n");
      if (c.equals(SelfAdbProbe.listUser(true, 0))) return res(SelfAdbProbe.Status.PASS, locked ? "package:com.android.tv.settings\npackage:x.y\n" : "package:x.y\n");
      if (c.equals(SelfAdbProbe.SETTINGS_ENABLE)) { locked = false; return res(SelfAdbProbe.Status.PASS, ""); }
      if (c.equals(SelfAdbProbe.SETTINGS_DISABLE)) { if (relockWorks) locked = true; return res(SelfAdbProbe.Status.PASS, ""); }
      if (AccountCleanup.INSTRUMENT.matcher(c).matches()) {
        AccountCleanup.Run r = AccountCleanup.current;
        windowOpenDuringInstrument &= AccountCleanup.windowOpen(0);
        runLiveDuringInstrument &= r != null && r.live(0) && c.contains(r.nonce) && !locked;
        String step = instrumentScript.isEmpty() ? "ABORT NONE_SCRIPTED" : instrumentScript.remove(0);
        instrumentCalls++;
        String target = null;
        for (Map.Entry<String, String> e : accounts.entrySet()) if (h(e.getKey(), e.getValue()).equals(r == null ? "" : r.target)) target = e.getKey();
        if (step.equals("REMOVE") && target != null) { accounts.remove(target); return res(SelfAdbProbe.Status.PASS, "INSTRUMENTATION_STATUS: x\nINSTRUMENTATION_RESULT: result=REMOVED_VERIFIED\nINSTRUMENTATION_CODE: -1\n"); }
        if (step.startsWith("REMOVE_ALSO:") && target != null) { accounts.remove(target); accounts.remove(step.substring(12)); return res(SelfAdbProbe.Status.PASS, "INSTRUMENTATION_RESULT: result=REMOVED_VERIFIED\n"); }
        if (step.startsWith("REMOVE_ADDOTHER:") && target != null) { accounts.remove(target); accounts.put(step.substring(16), "com.other"); return res(SelfAdbProbe.Status.PASS, "INSTRUMENTATION_RESULT: result=REMOVED_VERIFIED\n"); }
        if (step.equals("CLAIM")) return res(SelfAdbProbe.Status.PASS, "INSTRUMENTATION_RESULT: result=REMOVED_VERIFIED\n");
        if (step.equals("LOST")) return res(SelfAdbProbe.Status.PROTOCOL_ERROR, "stream closed");
        if (step.equals("REPORTED_THEN_LOST") && target != null) { accounts.remove(target); r.reported = "REMOVED_VERIFIED"; return res(SelfAdbProbe.Status.TIMEOUT, ""); }
        return res(SelfAdbProbe.Status.PASS, "INSTRUMENTATION_RESULT: result=" + step + "\n");
      }
      return res(SelfAdbProbe.Status.COMMAND_FAILED, "UNEXPECTED " + c);
    }
    static SelfAdbProbe.Result res(SelfAdbProbe.Status s, String d) { return new SelfAdbProbe.Result(s, true, Collections.<String>emptyList(), d); }
    int count(String prefix) { int k = 0; for (String c : log) if (c.startsWith(prefix)) k++; return k; }
  }

  static final class FakeHost implements AccountCleanup.Host {
    AccountCleanup.Auth answer = new AccountCleanup.Auth(true, true, "");
    boolean component = true;
    final List<String> asked = new ArrayList<String>(), revoked = new ArrayList<String>(), windows = new ArrayList<String>();
    int begins = 0, ends = 0;
    public AccountCleanup.Auth authorize(String step) { asked.add(step); return answer; }
    /** v207 final: the registry stub. Default: every seen tag not in {@link #hotel} / {@link #unknown} is GUEST (proven). */
    java.util.Set<String> hotel = new java.util.HashSet<String>(), unknown = new java.util.HashSet<String>();
    boolean noRegistry = false;
    final List<List<String>> seenAsked = new ArrayList<List<String>>();
    public AccountCleanup.Auth authorizeAccounts(List<String> seen) {
      asked.add("accounts"); seenAsked.add(new ArrayList<String>(seen));
      if (answer == null || !answer.allowed || noRegistry) return answer;
      java.util.Set<String> g = new java.util.HashSet<String>();
      for (String t : seen) if (!hotel.contains(t) && !unknown.contains(t)) g.add(t);
      return new AccountCleanup.Auth(answer.allowed, answer.removeAccounts, answer.error, g, hotel);
    }
    public String tag(String plainHash) { return AccountCleanup.tag("test-salt", plainHash); }
    public boolean componentOk() { return component; }
    public void begin(AccountCleanup.Run r) { begins++; }
    public void end(AccountCleanup.Run r) { ends++; check(r.closed && AccountCleanup.current == null, "the run is closed before end()"); }
    public void window(boolean open, long ms) { windows.add(open ? "open" : "close"); AccountCleanup.setWindow(open ? Long.MAX_VALUE / 2 : 0); }
    public void revoke(String why) { revoked.add(why); }
  }

  static final AccountCleanup.Clock CLOCK = new AccountCleanup.Clock() { public long elapsed() { return 0; } };

  static AccountCleanup.Result go(Tv tv, List<String> baseline, boolean enabled, String guard, boolean revoked, FakeHost host) {
    AccountCleanup.Result r = AccountCleanup.run(tv, baseline, enabled, guard, revoked, host, CLOCK, new SecureRandom());
    check(AccountCleanup.current == null && !AccountCleanup.windowOpen(0), "after every run: no live run, maintenance window closed (" + r.status + ")");
    return r;
  }

  public static void main(String[] a) {
    String HOTEL = "hotel@corali.example", G1 = "guest1@x.example", G2 = "guest2@x.example", G3 = "guest3@x.example";
    String G = "com.google";
    List<String> base = Arrays.asList(h(HOTEL, G), h("other-user-acct@x", G)); // the baseline also has an account of another user

    // --- the ADB allow-list: only the exact form, only a 32-hex nonce, only this component
    String nonce = "0123456789abcdef0123456789abcdef";
    check(SelfAdbProbe.allowed(AccountCleanup.instrument(nonce)), "allowed: am instrument of the cleanup component with a 128-bit nonce");
    for (String c : new String[]{
        "shell:am instrument -w gr.hotelcorali.tv.accountcleanup/.AccountUiCleanup",
        "shell:am instrument -w -e nonce 0123 gr.hotelcorali.tv.accountcleanup/.AccountUiCleanup",
        "shell:am instrument -w -e nonce " + nonce + " -e mode seed gr.hotelcorali.tv.accountcleanup/.AccountUiCleanup",
        "shell:am instrument -w -e nonce " + nonce + " gr.hotelcorali.accountpoc/.AccountUiPoc",
        "shell:am instrument -w -e nonce " + nonce.toUpperCase() + " gr.hotelcorali.tv.accountcleanup/.AccountUiCleanup",
        "shell:am instrument -w -e nonce " + nonce + " gr.hotelcorali.tv.accountcleanup/.AccountUiCleanup; reboot",
        "shell:am instrument -w -e nonce " + nonce + " gr.hotelcorali.tv.accountcleanup/.AccountUiCleanup\nreboot",
        "shell:pm clear com.google.android.gms", "shell:pm enable com.android.tv.settings"}) check(!SelfAdbProbe.allowed(c), "refused: " + c.replace("\n", "\\n"));

    // --- the strict user-0 inventory
    check(AccountCleanup.userZeroHashes("User UserInfo{0:Owner:c13} running:\n  Accounts: 1\n    Account {name=a@b.c, type=com.google}\n").equals(Collections.singletonList(h("a@b.c", G))), "inventory: one account");
    check(AccountCleanup.userZeroHashes("User UserInfo{0:Owner:c13} running:\n  Accounts: 2\n    Account {name=a@b.c, type=com.google}\n") == null, "inventory: fewer lines than announced → unreadable");
    check(AccountCleanup.userZeroHashes("User UserInfo{0:Owner:c13} running:\n  Accounts: 1\n    Account {name=a}, type=x, type=com.google}\n") == null, "inventory: a name faking a line → unreadable");
    check(AccountCleanup.userZeroHashes("User UserInfo{0:Owner:c13} running:\n  Accounts: 1\n    Account {name=a, type=com.google}\n    Account {name=b, type=com.google}\n") == null, "inventory: more lines than announced → unreadable");
    check(AccountCleanup.userZeroHashes("nothing") == null && AccountCleanup.userZeroHashes(null) == null, "inventory: no user 0 → unreadable");
    check(AccountCleanup.resultOf("INSTRUMENTATION_STATUS: x\nINSTRUMENTATION_RESULT: result=ABORT NOT_AUTHORIZED_AT_CONFIRM\nINSTRUMENTATION_CODE: -1").equals("ABORT NOT_AUTHORIZED_AT_CONFIRM") && AccountCleanup.resultOf("").isEmpty(), "result line parsed");

    // --- A1 no guest account → NONE, nothing changed, nobody asked
    Tv tv = new Tv(); tv.accounts.put(HOTEL, G);
    FakeHost host = new FakeHost();
    AccountCleanup.Result r = go(tv, base, true, "", false, host);
    check(r.status.equals("NONE") && tv.count("shell:am instrument") == 0 && tv.locked && host.asked.isEmpty(), "A1 no guest account: NONE, nothing touched");

    // --- A2 switch OFF (the default) → UNSUPPORTED (as 1.28), counted only
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    host = new FakeHost();
    r = go(tv, base, false, "", false, host);
    check(r.status.equals("UNSUPPORTED") && r.detected == 1 && r.remaining == 1 && tv.count("shell:am instrument") == 0 && tv.count(SelfAdbProbe.SETTINGS_ENABLE) == 0 && host.asked.isEmpty(), "A2 switch off: UNSUPPORTED, counted, no unlock, no automation, PMS not asked");

    // --- A3 gates: firmware, revoked, component, hotel account absent, foreground user, PMS
    String[][] gates = {{"guard", "UNSUPPORTED_FIRMWARE"}, {"revoked", "CAPABILITY_REVOKED"}, {"component", "COMPONENT_MISSING"}, {"nohotel", "NO_PROTECTED_ACCOUNT"}, {"user", "FOREGROUND_USER_NOT_0"}, {"pmsno", "NOT_AUTHORIZED"}, {"pmsnone", "NOT_AUTHORIZED"}, {"switchnow", "NOT_AUTHORIZED"}, {"unreadable", "UNREADABLE"}};
    for (String[] g : gates) {
      tv = new Tv(); tv.accounts.put(G1, G); if (!g[0].equals("nohotel")) tv.accounts.put(HOTEL, G);
      host = new FakeHost();
      if (g[0].equals("component")) host.component = false;
      if (g[0].equals("user")) tv.currentUser = "10";
      if (g[0].equals("pmsno")) host.answer = new AccountCleanup.Auth(false, false, "LEASE_EXPIRED");
      if (g[0].equals("pmsnone")) host.answer = null;
      if (g[0].equals("switchnow")) host.answer = new AccountCleanup.Auth(true, false, ""); // an admin turned the switch off meanwhile
      if (g[0].equals("unreadable")) tv.readable = false;
      r = go(tv, base, true, g[0].equals("guard") ? "FIRMWARE_CHANGED" : "", g[0].equals("revoked"), host);
      check(r.status.equals(g[1]) && tv.count("shell:am instrument") == 0 && tv.count(SelfAdbProbe.SETTINGS_ENABLE) == 0 && tv.locked && tv.accounts.containsKey(G1),
          "A3 gate " + g[0] + " → " + g[1] + ": no unlock, no automation, the guest account untouched");
      if (g[0].equals("pmsno")) check(r.stop, "A3 the PMS refused with an error → the whole check-out run stops");
      if (g[0].equals("pmsnone")) check(!r.stop, "A3 no PMS answer → this step only (the rest of the check-out continues, reported)");
    }

    // --- A4 three guest accounts: removed ONE AT A TIME, each verified by a fresh read; the hotel's kept; lock restored
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G); tv.accounts.put(G3, G);
    tv.instrumentScript.addAll(Arrays.asList("REMOVE", "REMOVE", "REMOVE"));
    host = new FakeHost();
    r = go(tv, base, true, "", false, host);
    check(r.status.equals("REMOVED_VERIFIED") && r.detected == 3 && r.removed == 3 && r.remaining == 0 && tv.accounts.keySet().equals(Collections.singleton(HOTEL)), "A4 three guest accounts removed and verified; only the hotel account left: " + r);
    check(tv.instrumentCalls == 3 && host.begins == 3 && host.ends == 3, "A4 one run (nonce) per account");
    check(tv.windowOpenDuringInstrument && tv.runLiveDuringInstrument, "A4 every run: live for the provider, Settings unlocked, maintenance window open");
    check(tv.locked && r.relock.equals("RESTORED") && host.windows.equals(Arrays.asList("open", "close")), "A4 Settings locked again (verified), window closed");
    int en = tv.log.indexOf(SelfAdbProbe.SETTINGS_ENABLE), first = -1, lastI = -1, dis = tv.log.lastIndexOf(SelfAdbProbe.SETTINGS_DISABLE);
    for (int i = 0; i < tv.log.size(); i++) if (tv.log.get(i).startsWith("shell:am instrument")) { if (first < 0) first = i; lastI = i; }
    check(en >= 0 && en < first && lastI < dis, "A4 order: unlock → runs → relock");
    check(host.asked.equals(Collections.singletonList("accounts")), "A4 the PMS asked before the step (the per-confirmation questions go through the provider)");
    java.util.Set<String> nonces = new java.util.HashSet<String>();
    for (String c : tv.log) if (c.startsWith("shell:am instrument")) nonces.add(c);
    check(nonces.size() == 3, "A4 a fresh nonce per run");

    // --- A4b red team: a new account of ANOTHER type (not Google) is never a target: the Google ones are removed, it
    //     stays for staff (PARTIAL, OTHER_ACCOUNT_TYPE); no run for it, no revocation
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G); tv.accounts.put(G3, "com.other");
    tv.instrumentScript.addAll(Arrays.asList("REMOVE", "REMOVE"));
    host = new FakeHost();
    r = go(tv, base, true, "", false, host);
    check(r.status.equals("PARTIAL") && r.error.equals("OTHER_ACCOUNT_TYPE") && r.detected == 2 && r.removed == 2 && r.otherTypes == 1 && tv.instrumentCalls == 2
        && tv.accounts.containsKey(G3) && tv.accounts.containsKey(HOTEL) && host.revoked.isEmpty(), "A4b another account type: left for staff, only Google accounts removed: " + r);
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G3, "com.other");
    host = new FakeHost();
    r = go(tv, base, true, "", false, host);
    check(r.status.equals("OTHER_ACCOUNT_TYPE") && tv.instrumentCalls == 0 && tv.locked && host.windows.isEmpty(), "A4b only another type: nothing unlocked, nothing run: " + r);
    check(r.steps.toString().matches("\\[(#\\d+:[A-Z_ ()a-z]+:?[A-Z_]*(, )?)*\\]"), "A4b the steps sent to the PMS carry an index, never an account hash: " + r.steps);

    // --- A5 the PMS withdraws at the first confirmation → stopped, nothing removed, lock restored
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G);
    tv.instrumentScript.add("ABORT NOT_AUTHORIZED_AT_CONFIRM");
    host = new FakeHost();
    r = go(tv, base, true, "", false, host);
    check(r.status.equals("NOT_AUTHORIZED") && r.removed == 0 && r.remaining == 2 && tv.instrumentCalls == 1 && tv.locked && r.relock.equals("RESTORED"), "A5 refused at the confirmation: stops at once, nothing removed, Settings locked again");

    // --- A6 the component says REMOVED but the fresh read disagrees → never counted
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    tv.instrumentScript.add("CLAIM");
    r = go(tv, base, true, "", false, new FakeHost());
    check(r.removed == 0 && r.remaining == 1 && !r.status.equals("REMOVED_VERIFIED") && r.error.equals("COMPONENT_CLAIM_NOT_CONFIRMED") && tv.locked, "A6 a claim without a fresh-read confirmation is not a removal: " + r);

    {
      FakeHost hc = new FakeHost();
      tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
      tv.instrumentScript.add("CLAIM");
      r = go(tv, base, true, "", false, hc);
      check(hc.revoked.contains("COMPONENT_CLAIM_NOT_CONFIRMED"), "review: an unconfirmed claim revokes the capability for this firmware " + hc.revoked);
      check(tv.count(AccountCleanup.STOP_COMPONENT) == tv.instrumentCalls, "review: the component is force-stopped after every run");
    }
    // --- review: the UI removed ANOTHER guest account with the target → never REMOVED_VERIFIED, capability revoked
    {
      FakeHost hl = new FakeHost();
      tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G);
      tv.instrumentScript.add("REMOVE_ALSO:" + G2);
      r = go(tv, base, true, "", false, hl);
      check(r.remaining == 0 && !r.status.equals("REMOVED_VERIFIED") && r.error.equals("OTHER_ACCOUNT_LOST") && hl.revoked.contains("OTHER_ACCOUNT_LOST") && tv.locked,
          "review: a wrong-account loss is never «verified» even with no guest left; capability revoked: " + r);
    }
    // --- review: a second Android user (user 10) with its own accounts — only user 0 is ever a target
    {
      tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
      tv.user10 = "\nUser UserInfo{10:Xiaomi:c10} running:\n  Accounts: 2\n    Account {name=" + HOTEL + ", type=" + G + "}\n    Account {name=u10@x.example, type=" + G + "}\n";
      tv.instrumentScript.add("REMOVE");
      r = go(tv, base, true, "", false, new FakeHost());
      check(r.status.equals("REMOVED_VERIFIED") && r.detected == 1 && r.removed == 1 && tv.instrumentCalls == 1, "review: user 10's accounts (incl. one with the hotel account's name) are never targets: " + r);
    }
    check(AccountCleanup.WINDOW_MS >= AccountCleanup.MAX_TARGETS * (AccountCleanup.RUN_MS + 30_000L), "review: the maintenance window covers every run's worst case");

    // --- A7 something else disappeared too → PROTECTED_LOST, loop stopped
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G);
    tv.instrumentScript.add("REMOVE_ALSO:" + HOTEL);
    r = go(tv, base, true, "", false, new FakeHost());
    check(r.status.equals("PROTECTED_LOST") && tv.instrumentCalls == 1 && tv.locked, "A7 the hotel account lost → PROTECTED_LOST, stopped, lock restored");

    // --- A8 ADB stream lost (crash / disconnect) → INTERRUPTED unless the provider got the result; lock restored
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G);
    tv.instrumentScript.add("LOST");
    r = go(tv, base, true, "", false, new FakeHost());
    check(r.status.equals("INTERRUPTED") && r.remaining == 2 && tv.instrumentCalls == 1 && tv.locked && r.relock.equals("RESTORED"), "A8 stream lost: INTERRUPTED, stopped, nothing claimed, Settings locked again");
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    tv.instrumentScript.add("REPORTED_THEN_LOST");
    r = go(tv, base, true, "", false, new FakeHost());
    check(r.status.equals("REMOVED_VERIFIED") && r.removed == 1 && tv.locked, "A8 stream lost after the component reported through the provider: the fresh read confirms it");

    // --- A9 a screen not as pinned → UNSUPPORTED_UI, capability revoked, stopped
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G);
    tv.instrumentScript.add("ABORT G_REMOVE_NOT_UNIQUE 2");
    host = new FakeHost();
    r = go(tv, base, true, "", false, host);
    check(r.status.equals("UNSUPPORTED_UI") && host.revoked.size() == 1 && tv.instrumentCalls == 1 && tv.locked, "A9 UI mismatch: UNSUPPORTED_UI, capability revoked, stopped, lock restored");
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    tv.instrumentScript.add("ABORT UNSUPPORTED_UI no selector pack for this firmware / language");
    host = new FakeHost();
    r = go(tv, base, true, "", false, host);
    check(r.status.equals("UNSUPPORTED_UI") && host.revoked.size() == 1, "A9 no selector pack (e.g. Xiaomi 113, other language): UNSUPPORTED_UI, revoked");

    // --- A10 the «only account» dialog (reset / offline) → BLOCKED_LAST_ACCOUNT, never pressed, not a UI revocation
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    tv.instrumentScript.add("ABORT BLOCKED_LAST_ACCOUNT (the TV asks for reset / offline / Basic Mode — never pressed)");
    host = new FakeHost();
    r = go(tv, base, true, "", false, host);
    check(r.status.equals("BLOCKED_LAST_ACCOUNT") && host.revoked.isEmpty() && tv.locked, "A10 reset/offline dialog: BLOCKED_LAST_ACCOUNT");

    // --- A11 the relock fails → RELOCK_FAILED (never «clean»)
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    tv.instrumentScript.add("REMOVE"); tv.relockWorks = false;
    r = go(tv, base, true, "", false, new FakeHost());
    check(r.status.equals("RELOCK_FAILED") && r.relock.equals("FAILED") && tv.count(SelfAdbProbe.SETTINGS_DISABLE) == 3, "A11 relock failed (3 tries): RELOCK_FAILED, never REMOVED_VERIFIED");

    // --- A12 Settings was already unlocked by staff (inside their window): not locked by the run, not left locked
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.locked = false;
    tv.instrumentScript.add("REMOVE");
    r = go(tv, base, true, "", false, new FakeHost());
    check(r.status.equals("REMOVED_VERIFIED") && !tv.locked && r.relock.equals("NOT_NEEDED") && tv.count(SelfAdbProbe.SETTINGS_DISABLE) == 0, "A12 staff's own unlock is left as it was");

    // --- A13 a repeated job after success → NONE, nothing touched
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    tv.instrumentScript.add("REMOVE");
    go(tv, base, true, "", false, new FakeHost());
    int before = tv.log.size();
    r = go(tv, base, true, "", false, new FakeHost());
    check(r.status.equals("NONE") && tv.count(SelfAdbProbe.SETTINGS_ENABLE) == 1 && tv.log.size() - before == 1, "A13 a repeated job: NONE (one read, nothing else)");

    // --- A14 more than MAX_TARGETS guest accounts → at most 5 runs, the rest reported (PARTIAL)
    tv = new Tv(); tv.accounts.put(HOTEL, G);
    for (int i = 0; i < 7; i++) { tv.accounts.put("g" + i + "@x.example", G); tv.instrumentScript.add("REMOVE"); }
    r = go(tv, base, true, "", false, new FakeHost());
    check(r.status.equals("PARTIAL") && r.removed == 5 && r.remaining == 2 && tv.instrumentCalls == 5 && tv.locked, "A14 at most 5 accounts per check-out: PARTIAL, the rest stays for staff");

    // --- A15 an exception inside a run still closes the run, the window and restores the lock
    tv = new Tv() {
      @Override public SelfAdbProbe.Result run(String c) { if (AccountCleanup.INSTRUMENT.matcher(c).matches()) throw new IllegalStateException("boom"); return super.run(c); }
    };
    tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    boolean threw = false;
    try { AccountCleanup.run(tv, base, true, "", false, new FakeHost(), CLOCK, new SecureRandom()); } catch (IllegalStateException e) { threw = true; }
    check(threw && AccountCleanup.current == null && !AccountCleanup.windowOpen(0) && tv.locked, "A15 exception mid-run: run closed, window closed, Settings locked again");

    // --- R (v207 final): OWNERSHIP from the hotel-account registry — absent from the baseline is NOT «the guest's»
    FakeHost rh = new FakeHost();
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G); tv.accounts.put(G3, G);
    tv.instrumentScript.addAll(Arrays.asList("REMOVE", "REMOVE", "REMOVE"));
    rh.unknown.add(rh.tag(h(G2, G)));
    r = go(tv, base, true, "", false, rh);
    check(r.status.equals("PARTIAL") && r.error.equals("UNCLASSIFIED") && r.unclassified == 1 && r.removed == 2 && tv.accounts.containsKey(G2) && tv.accounts.containsKey(HOTEL) && tv.instrumentCalls == 2 && tv.locked,
        "R1 an account the registry did not classify GUEST stays (PARTIAL / UNCLASSIFIED, staff decide): " + r);
    java.util.Set<String> sent = new java.util.HashSet<String>(rh.seenAsked.get(0));
    check(sent.size() == 4 && sent.contains(rh.tag(h(HOTEL, G))) && !sent.contains(h(HOTEL, G)), "R1 the PMS gets every user-0 account as a salted tag — never a plain hash");
    for (String t : sent) check(t.matches("[0-9a-f]{16}"), "R1 tag format 16 hex");
    check(!AccountCleanup.tag("salt-a", h(G1, G)).equals(AccountCleanup.tag("salt-b", h(G1, G))), "R1 the tag depends on the installation's secret salt");

    rh = new FakeHost();
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G);
    rh.unknown.add(rh.tag(h(G1, G))); rh.unknown.add(rh.tag(h(G2, G)));
    r = go(tv, base, true, "", false, rh);
    check(r.status.equals("UNCLASSIFIED") && r.unclassified == 2 && r.removed == 0 && tv.instrumentCalls == 0 && tv.count(SelfAdbProbe.SETTINGS_ENABLE) == 0 && tv.accounts.size() == 3,
        "R2 no account classified GUEST → UNCLASSIFIED, Settings never unlocked, nothing touched: " + r);

    rh = new FakeHost();
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G); tv.accounts.put(G2, G);
    tv.instrumentScript.add("REMOVE");
    rh.hotel.add(rh.tag(h(G1, G)));   // a second hotel account added by staff (registry HOTEL, not in the baseline)
    r = go(tv, base, true, "", false, rh);
    check(r.status.equals("REMOVED_VERIFIED") && r.removed == 1 && tv.accounts.containsKey(G1) && !tv.accounts.containsKey(G2) && r.unclassified == 0 && r.hotelTags.contains(rh.tag(h(G1, G))),
        "R3 a registry HOTEL account outside the baseline is protected; only the GUEST one removed: " + r);

    rh = new FakeHost(); rh.noRegistry = true;
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    r = go(tv, base, true, "", false, rh);
    check(r.status.equals("UNCLASSIFIED") && r.error.equals("NO_REGISTRY") && tv.instrumentCalls == 0 && tv.accounts.containsKey(G1) && tv.count(SelfAdbProbe.SETTINGS_ENABLE) == 0,
        "R4 a PMS without the registry (no classification) → nothing removed: " + r);

    // review: an account of ANOTHER type added during the run → never REMOVED_VERIFIED (PARTIAL / OTHER_ACCOUNT_TYPE)
    tv = new Tv(); tv.accounts.put(HOTEL, G); tv.accounts.put(G1, G);
    tv.instrumentScript.add("REMOVE_ADDOTHER:other@x.example");
    r = go(tv, base, true, "", false, new FakeHost());
    check(r.status.equals("PARTIAL") && r.error.equals("OTHER_ACCOUNT_TYPE") && r.removed == 1 && r.otherTypes == 1, "R5 another type appeared meanwhile: PARTIAL / OTHER_ACCOUNT_TYPE: " + r);
    check(AccountCleanup.ASKING.get() == null, "R5 no provider call in flight on this thread");

    // certification gates: the hotel-wide identity — the TV computes exactly what the PMS does (identOf, same vector)
    String pep = "abababababababababababababababababababababababababababababababab";
    check(AccountCleanup.ident(pep, "Hotel.Desk@Gmail.com", G).equals("ed573e8f0ba85691a60d583e7746fe4042b9ca9cd5c506b1155c0403bcb5123a"), "identity: same as the PMS (case-insensitive name)");
    check(AccountCleanup.ident(pep, " hoteldesk+tv@GoogleMail.com", G).equals(AccountCleanup.ident(pep, "Hotel.Desk@Gmail.com", G)), "identity: gmail dots / +tag / googlemail are one mailbox (as Google treats them)");
    check(!AccountCleanup.ident(pep, "a.b@hotel.gr", G).equals(AccountCleanup.ident(pep, "ab@hotel.gr", G)) && !AccountCleanup.ident(pep, "a.b@gmail.com", "other.type").equals(AccountCleanup.ident(pep, "ab@gmail.com", "other.type")), "identity: dots kept for other domains and other account types");
    java.util.Map<String, String> idm = AccountCleanup.userZeroIdents("User UserInfo{0:Owner:c13} running:\n  Accounts: 2\n    Account {name=hotel.desk@gmail.com, type=com.google}\n    Account {name=g@x.y, type=com.google}\n", pep);
    check(idm != null && idm.size() == 2 && "ed573e8f0ba85691a60d583e7746fe4042b9ca9cd5c506b1155c0403bcb5123a".equals(idm.get(h("hotel.desk@gmail.com", G))), "identity: per account of user 0, keyed by its plain hash");
    check(AccountCleanup.userZeroIdents("User UserInfo{0:Owner:c13} running:\n  Accounts: 2\n    Account {name=a@b.c, type=com.google}\n", pep) == null, "identity: unreadable list → null (never a partial list)");
    check(AccountCleanup.userZeroIdents("User UserInfo{0:Owner:c13} running:\n  Accounts: 0\n", "short") == null, "identity: no valid secret → null");
    System.out.println("AccountCleanupTest: PASS (" + n + " checks)");
  }
}
