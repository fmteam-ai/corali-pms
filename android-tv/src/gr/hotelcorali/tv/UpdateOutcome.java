package gr.hotelcorali.tv;

/**
 * 1.24: what the app reports after streaming its update (pure, JVM-tested). null = Android answered «Success» and is
 * replacing the app: NOTHING is reported now — only the restarted app reports, with its real versionCode, and the
 * PMS shows EXECUTED only if that is the target. Anything else is a FAILED report with a short code; never EXECUTED.
 */
final class UpdateOutcome {
    private UpdateOutcome() {}

    static String code(String status, String output) {
        String out = output == null ? "" : output.trim();
        if ("PASS".equals(status)) {
            if (PrivacyParse.success(out)) return null;
            // Android's own reason, e.g. INSTALL_FAILED_UPDATE_INCOMPATIBLE / INSTALL_FAILED_VERSION_DOWNGRADE
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("(INSTALL_(?:FAILED|PARSE_FAILED)_[A-Z_]{2,60})").matcher(out);
            return m.find() ? m.group(1) : "INSTALL_FAILED";
        }
        return "SELF_ADB_" + (status == null || !status.matches("[A-Z_]{2,30}") ? "ERROR" : status);
    }
}
