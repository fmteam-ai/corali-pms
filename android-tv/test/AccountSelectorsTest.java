package gr.hotelcorali.tv.accountcleanup;

import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * v207 account cleanup component — pure parts on the JVM: selector packs (firmware + SDK + language + Settings kind),
 * the deny lists, the UI-mismatch codes, and the strict inventory / removal verification.
 */
public class AccountSelectorsTest {
  static int n = 0;
  static void check(boolean ok, String what) { n++; if (!ok) { System.out.println("FAIL " + what); System.exit(1); } System.out.println("ok   " + what); }

  public static void main(String[] a) {
    String ATV = "google/sdk_google_atv_x86/emulator_x86_arm:14/UTT1.240131.001.F1/11825476:user/dev-keys";
    String GTV = "google/sdk_google_atv_amati_x86/emulator_x86_arm:14/UTT1.240131.001.F1/11825476:user/dev-keys";
    String XIAOMI = "Xiaomi/mitv_garnet/garnet:12/STT1.211025.001.Z5/1234:user/release-keys";
    check(Selectors.select(ATV, 34, "en", false, false).id.equals("atv-api34-en"), "Android TV API 34, English → its pack");
    check(Selectors.select(GTV, 34, "en", true, true).id.equals("gtv-api34-en"), "Google TV API 34, English → its pack");
    check(Selectors.select(GTV, 34, "el", true, true) == null, "Google TV in GREEK → no pack (words pinned in English only) → UNSUPPORTED_UI");
    check(Selectors.select(XIAOMI, 31, "en", true, true) == null && Selectors.select(XIAOMI, 31, "el", true, true) == null, "another Xiaomi firmware (not the 113 build) → no pack");
    String X113 = "Xiaomi/river/river:14/UKN1.240806.017/V816.0.26.6.4.7.URTMIXM:user/release-keys";
    Selectors.Pack x = Selectors.select(X113, 34, "el", true, true);
    check(x != null && x.id.startsWith("xiaomi-river-34-") && x.devicePinsComplete(), "Xiaomi 113 exact build, Greek, Google TV → its pack, with every positive pin");
    check(Arrays.asList(x.gRemove).equals(Arrays.asList("Κατάργηση προφίλ")) && Arrays.asList(x.lOk).equals(Arrays.asList("Κατάργηση")), "Xiaomi 113: remove row «Κατάργηση προφίλ», dialog button «Κατάργηση»");
    Selectors.Pack xe = Selectors.select(X113, 34, "en", true, true);
    check(xe != null && xe.id.equals("xiaomi-river-34-4.7.URTMIXM-en") && xe.gRemove[0].equals("Remove profile") && xe.lOk[0].equals("Remove") && xe.devicePinsComplete(), "Xiaomi 113 in English → its pack (same firmware resources as the Greek one)");
    check(Selectors.select(X113, 34, "fr", true, true) == null && Selectors.hasPackForFirmware(X113, 34, true, true), "Xiaomi 113 in French → no pack → LANGUAGE_NOT_PACKED, not revoked");
    check(Selectors.select(X113.replace("V816.0.26.6.4.7", "V816.0.26.6.4.8"), 34, "el", true, true) == null, "Xiaomi 113 after a firmware update → no pack (exact build only)");
    check(Selectors.select(X113, 34, "el", false, true) == null && Selectors.select(X113, 34, "el", true, false) == null, "Xiaomi 113 fingerprint without Google TV screens → no pack");
    String H112 = "HORIZON/HORIZON_4K_RATV3/cottongreen:14/UKRC.260302.020/15128738:user/release-keys";
    Selectors.Pack he = Selectors.select(H112, 34, "el", true, true), hn = Selectors.select(H112, 34, "en", true, true);
    check(he != null && he.id.equals("horizon-HORIZON4KRATV3-34-15128738-el") && he.devicePinsComplete(), "HORIZON 112 in Greek → its observed pack, device pins complete");
    check(hn != null && hn.id.equals("horizon-HORIZON4KRATV3-34-15128738-en") && hn.devicePinsComplete(), "HORIZON 112 in English → its pack (same firmware resources), device pins complete");
    check(he.gRemove[0].equals("Κατάργηση προφίλ") && hn.gRemove[0].equals("Remove profile") && hn.lOk[0].equals("Remove") && hn.gSwitch[0].equals("Switch account") && hn.lTitle[0].equals("Remove account?"), "HORIZON 112 words: Κατάργηση προφίλ / Remove profile · Remove · Switch account · Remove account?");
    check(Selectors.select(H112, 34, "de", true, true) == null && Selectors.hasPackForFirmware(H112, 34, true, true), "HORIZON 112 in German → no pack, but the firmware IS known → LANGUAGE_NOT_PACKED (no revoke)");
    check(!Selectors.uiMismatch("ABORT LANGUAGE_NOT_PACKED de"), "LANGUAGE_NOT_PACKED is not a UI mismatch → the capability is not revoked");
    check(!Selectors.hasPackForFirmware(H112.replace("15128738", "15128739"), 34, true, true) && !Selectors.hasPackForFirmware(H112, 34, false, true) && !Selectors.hasPackForFirmware(null, 34, true, true), "another HORIZON build / not Google TV / null → firmware unknown → UNSUPPORTED_UI as before");
    check(Selectors.select(H112.replace("15128738", "15128739"), 34, "el", true, true) == null, "HORIZON after a firmware update → no pack (exact build only)");
    String H112B = "HORIZON/HORIZON_4K_RATV3/cottongreen:14/UKRE.260524.089/16573712:user/release-keys";
    Selectors.Pack hb = Selectors.select(H112B, 34, "en", true, true);
    check(hb != null && hb.id.equals("horizon-HORIZON4KRATV3-34-16573712-en") && hb.devicePinsComplete() && hb.gRemove[0].equals("Remove profile") && hb.gSwitch[0].equals("Switch account") && hb.lTitle[0].equals("Remove account?") && hb.lOk[0].equals("Remove"), "HORIZON 112 after the 16/12 update (UKRE.260524.089) in English → its pack, same words");
    check(Selectors.select(H112B, 34, "el", true, true) == null && Selectors.hasPackForFirmware(H112B, 34, true, true), "HORIZON 112 new build in Greek → no pack yet, firmware known → LANGUAGE_NOT_PACKED (no revoke)");
    check(Selectors.select(H112B.replace("16573712", "16573713"), 34, "en", true, true) == null && Selectors.select(H112B, 34, "en", false, true) == null, "a later build / no Google TV screens → still no pack");
    check(Selectors.denied("Delete and format as device storage") && Selectors.deniedLauncher("Delete and format") && !Selectors.denied("Payment information"), "English «… and format …» is whole-device wording; «information» is not");
    String PREV = "Removing this account will delete all the related data from your device including associated kids accounts.";
    check(!Selectors.denied(PREV) && !Selectors.deniedLauncher(PREV) && !Selectors.denied("Remove profile, Remove account?, " + PREV), "HORIZON 112 en pilot: the account's own removal preview («delete all the related data») is not whole-device wording");
    check(Selectors.denied("Removing this account will require you to reset your device to default settings.") && Selectors.denied("Removing this account will switch this device to signed-out offline mode.") && Selectors.denied(PREV + " Delete all device data"), "the reset / offline previews and any other «delete all» stay refused");
    check(Selectors.denied(PREV.replace("related", "device")), "only the exact sentence is taken out (a changed sentence is refused)");
    check(Selectors.select(GTV, 33, "en", true, true) == null, "another SDK → no pack");
    check(Selectors.select(GTV, 34, "en", false, true) == null && Selectors.select(GTV, 34, "en", true, false) == null, "Google TV fingerprint but not the two-panel Settings / no launcher → no pack");
    check(Selectors.select(ATV, 34, "en", true, true) == null, "Android TV fingerprint with Google TV screens → no pack");
    check(Selectors.select("x" + GTV, 34, "en", true, true) == null && Selectors.select(null, 34, "en", true, true) == null, "prefix only at the start; null → no pack");

    for (String s : new String[]{"Remove and reset device", "Remove and go offline", "Remove account & switch to Basic Mode", "This will erase all data", "Factory data reset", "WIPE"})
      check(Selectors.denied(s) && Selectors.deniedLauncher(s), "whole-device wording refused: " + s);
    check(!Selectors.deniedLauncher("This will remove your account and delete this account's related data from this device") && !Selectors.deniedLauncher("Remove account?"), "a second account's plain «Remove account?» is not refused");
    check(Selectors.denied("Delete all data"), "Settings screens: «delete all» refused");
    for (String s : new String[]{"Κατάργηση και επαναφορά συσκευής", "Κατάργηση και εκτός σύνδεσης", "Μετάβαση σε βασική λειτουργία", "Επαναφορά εργοστασιακών ρυθμίσεων", "ΕΠΑΝΑΦΟΡΑ"})
      check(Selectors.denied(s) && Selectors.deniedLauncher(s), "Greek whole-device wording refused: " + s);
    check(Selectors.denied("Διαγραφή όλων των δεδομένων") && !Selectors.deniedLauncher("Κατάργηση λογαριασμού;"), "Greek: «delete all» refused in Settings; a plain «Κατάργηση λογαριασμού;» is not");

    for (String c : new String[]{"ABORT UNSUPPORTED_UI no selector pack", "ABORT G_REMOVE_NOT_UNIQUE 2", "ABORT TARGET_NOT_LISTED", "ABORT LABEL_UNRESOLVED accounts", "ABORT FOREIGN_WINDOW x", "ABORT L_CONFIRM_IDENTITY_NOT_SHOWN", "ABORT CONFIRM_TITLE_MISMATCH"})
      check(Selectors.uiMismatch(c), "UI mismatch (capability revoked): " + c);
    for (Selectors.Pack p : Selectors.PACKS) check(p.gSwitch != null, "pack " + p.id + ": gSwitch set (empty = no active-account guard)");
    for (Selectors.Pack p : Selectors.PACKS) check(p.devicePinsComplete(), "pack " + p.id + ": a real device's Google TV pack carries every positive pin (switch row, dialog title, activity)");
    Selectors.Pack full = new Selectors.Pack("t", true, "Xiaomi/x/", 34, "el", new String[0], new String[0], new String[0], new String[0], new String[]{"Κατάργηση προφίλ"}, new String[]{"Κατάργηση"},
        new String[]{"Εναλλαγή λογαριασμού"}, new String[]{"Να καταργηθεί ο λογαριασμός;"}, ".accounts.sliceprovider.removal.AccountRemovalActivity");
    check(full.gSwitch.length == 1 && full.devicePinsComplete(), "14-argument pack keeps the guard + dialog pins");
    check(!new Selectors.Pack("t", true, "Xiaomi/x/", 34, "el", new String[0], new String[0], new String[0], new String[0], new String[]{"Κατάργηση προφίλ"}, new String[]{"Κατάργηση"}).devicePinsComplete(),
        "a real device's Google TV pack WITHOUT the pins is refused by the test (the guard is not opt-in on devices)");
    for (String c : new String[]{"ABORT G_TARGET_IS_ACTIVE_ACCOUNT", "ABORT NOT_AUTHORIZED_AT_CONFIRM", "ABORT BLOCKED_LAST_ACCOUNT (x)", "ABORT DEADLINE", "ABORT CLICK_FAILED ok", "ABORT PROTECTED_MISSING", "REMOVED_VERIFIED", "ABORT INVENTORY_CHANGED_BEFORE_CONFIRM",
        // the switch to the hotel account (active guest target): no UI-mismatch revoke for a state or config refusal
        "ABORT G_TARGET_STILL_ACTIVE_AFTER_SWITCH", "ABORT G_SWITCH_NO_SINGLE_HOTEL_ACCOUNT 2", "ABORT NOT_AUTHORIZED_AT_SWITCH",
        "ABORT INVENTORY_CHANGED_BEFORE_SWITCH", "ABORT INVENTORY_CHANGED_AFTER_SWITCH", "ABORT G_SWITCH_UNEXPECTED_SCREEN", "ABORT CLICK_FAILED switch",
        "ABORT G_SWITCH_HOTEL_ROW_ABSENT", "ABORT G_SWITCH_ROW_ABSENT", "ABORT G_SWITCH_ROW_ABSENT (late)", "ABORT G_SETTLE_AFTER_SWITCH"})
      check(!Selectors.uiMismatch(c), "not a UI mismatch: " + c);
    for (String c : new String[]{"ABORT G_SWITCH_PANE_IDENTITY 2", "ABORT G_SWITCH_PANE_DENYLIST", "ABORT G_SWITCH_ROW_NOT_UNIQUE 2 (late)"})
      check(Selectors.uiMismatch(c), "switch screens not as the pack expects → UI mismatch: " + c);

    String d = "User UserInfo{0:Owner:c13} running:\n  Accounts: 3\n    Account {name=h@corali.example, type=com.google}\n    Account {name=g1@x.example, type=com.google}\n    Account {name=g2@x.example, type=com.google}\n\nUser UserInfo{10:p:1010} running:\n  Accounts: 1\n    Account {name=k@x, type=com.google}\n";
    List<Inventory.Acct> inv = Inventory.parse(d);
    check(inv.size() == 3 && inv.get(0).hash.equals(Inventory.sha("h@corali.example|com.google")), "inventory: user 0 only, hash = sha256(name|type) as the baseline");
    for (String bad : new String[]{"nothing", "User UserInfo{0:Owner:c13} running:\n  Accounts: 2\n    Account {name=a, type=t}\n",
        "User UserInfo{0:Owner:c13} running:\n  Accounts: 1\n    Account {name=a}, type=x, type=t}\n", "User UserInfo{0:Owner:c13} running:\n  Accounts: 2\n    Account {name=a, type=t}\n    Account {name=a, type=t}\n"}) {
      boolean threw = false; try { Inventory.parse(bad); } catch (IllegalStateException e) { threw = true; }
      check(threw, "inventory refused: " + bad.replace("\n", "\\n").substring(0, Math.min(60, bad.length())));
    }
    Set<String> protect = new HashSet<String>(Arrays.asList(inv.get(0).hash));
    List<Inventory.Acct> after = Inventory.parse(d.replace("  Accounts: 3", "  Accounts: 2").replace("    Account {name=g1@x.example, type=com.google}\n", ""));
    check(Inventory.verifyRemoval(inv, after, inv.get(1), protect).isEmpty(), "removal verified: target gone, the rest intact");
    check(Inventory.verifyRemoval(inv, inv, inv.get(1), protect).equals("TARGET_STILL_PRESENT"), "target still there → not verified");
    List<Inventory.Acct> lostHotel = Inventory.parse(d.replace("  Accounts: 3", "  Accounts: 1").replace("    Account {name=g1@x.example, type=com.google}\n", "").replace("    Account {name=h@corali.example, type=com.google}\n", ""));
    check(Inventory.verifyRemoval(inv, lostHotel, inv.get(1), protect).equals("PROTECTED_LOST"), "the hotel account gone too → PROTECTED_LOST");
    // HORIZON 112 English trial 4: «Swipe» is not «wipe»; whole words still are; the Greek verb stem is caught
    check(!Selectors.denied("Rate movies & shows, Swipe left or right on movies and shows to give us a better sense of what you like to watch"), "«Swipe left or right» is not whole-device wording");
    check(Selectors.denied("Wipe the device") && Selectors.denied("wipe all data") && Selectors.denied("Factory-reset") && Selectors.denied("Resetting your device"), "«wipe», «reset» at a word start still denied");
    check(Selectors.deniedLauncher("Rate movies & shows, Swipe left") == false && Selectors.deniedLauncher("Remove and reset device"), "launcher list: Swipe allowed, «Remove and reset device» denied");
    check(Selectors.denied("Αν καταργήσετε αυτόν τον λογαριασμό, θα πρέπει να επαναφέρετε τη συσκευή στις προεπιλεγμένες ρυθμίσεις.") && Selectors.deniedLauncher("θα πρέπει να επαναφέρετε τη συσκευή"), "Greek «επαναφέρετε τη συσκευή» denied (stem gap closed)");
    check(Selectors.denied("Removing this account will require you to reset your device to default settings."), "English «require you to reset your device» still denied");
    System.out.println("AccountSelectorsTest: PASS (" + n + " checks)");
  }
}
