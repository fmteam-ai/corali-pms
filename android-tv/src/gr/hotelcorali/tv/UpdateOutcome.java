package gr.hotelcorali.tv;

/**
 * 1.24: what the app reports after streaming its update (pure, JVM-tested). null = Android answered «Success» and is
 * replacing the app: NOTHING is reported now — only the restarted app reports, with its real versionCode, and the
 * PMS shows EXECUTED only if that is the target. Anything else is a FAILED report with a short code; never EXECUTED.
 */
final class UpdateOutcome {
    private UpdateOutcome() {}

    /** All bytes went through but Android's answer was lost: wait — a replaced app reports for itself; else this. */
    static final String WAIT_FOR_RESTART = "WAIT_FOR_RESTART";

    /**
     * Android's install answer: a line that is exactly «Success» (a warning line before it is allowed — exec: has no
     * separate stderr), and no «Failure» / «Error» / exception anywhere.
     */
    static boolean success(String out) {
        if (out == null || out.contains("Failure") || out.contains("Exception") || out.contains("Error")) return false;
        for (String line : out.split("\\r?\\n|\\s{2,}")) if (line.trim().equals("Success")) return true;
        return out.trim().equals("Success") || out.trim().endsWith(" Success");
    }

    static String code(String status, String output) {
        String out = output == null ? "" : output.trim();
        if (!"PASS".equals(status) && out.startsWith(SelfAdbProbe.NO_ANSWER_AFTER_STREAM.trim())) return WAIT_FOR_RESTART;
        if ("PASS".equals(status)) {
            if (success(out)) return null;
            // Android's own reason, e.g. INSTALL_FAILED_UPDATE_INCOMPATIBLE / INSTALL_FAILED_VERSION_DOWNGRADE
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("(INSTALL_(?:FAILED|PARSE_FAILED)_[A-Z_]{2,60})").matcher(out);
            return m.find() ? m.group(1) : "INSTALL_FAILED";
        }
        return "SELF_ADB_" + (status == null || !status.matches("[A-Z_]{2,30}") ? "ERROR" : status);
    }

    /**
     * At the app's start: the update saved before installing (id, target) against the version Android reports for the
     * installed app now. null = no update pending; "" = reached (the PMS shows EXECUTED only if the version reaches
     * the target); otherwise the failure code.
     */
    static String onStart(long updateId, int target, int installed) {
        if (updateId <= 0) return null;
        return installed >= target ? "" : "VERSION_NOT_CHANGED";
    }
}
