package gr.hotelcorali.tv;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;

/**
 * TV switched on (power back: smart plug / key card / power cut) or app updated: start the service, which shows the
 * welcome screen and checks that it really became visible (1.12: retries, then the TV's own ADB as a fallback).
 * Every step is written to BootLog.
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = String.valueOf(intent.getAction());
        Prefs prefs = new Prefs(context);
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        BootLog.add(context, "RECEIVER " + action.replace("android.intent.action.", "") + " · room=" + (prefs.configured() ? prefs.room() : "-")
                + " · overlay=" + (Prefs.canAutoStart(context) ? "yes" : "NO") + " · screen=" + (pm != null && pm.isInteractive() ? "on" : "off"));
        // 3rd independent review (14/12, finding 3): a boot ends any stored set-up window — unconditionally, not only via
        // BOOT_COUNT (which some firmware may not advance); an app update is not a boot
        if (!Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) prefs.endSetupWindow();
        if (!prefs.configured()) {
            // 1.22 (zero-touch): an unregistered TV opens the app at start-up — logo only — and registers itself
            // while staff have an install window open in the PMS.
            BootLog.add(context, "not set up → zero-touch registration");
            if (Prefs.canAutoStart(context)) {
                Intent i = new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try { context.startActivity(i); } catch (RuntimeException e) { BootLog.add(context, "start failed: " + e.getClass().getSimpleName()); }
            }
            return;
        }
        if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            WakeService.start(context);
            return;
        }
        // 1.16: the TV was «off» as a black screen when the power went (it restarts because the firmware restores the
        // last state): back to the black screen, connected to the PMS, instead of the welcome screen.
        if (prefs.blank() && "black_screen".equals(prefs.offMode())) {
            BlackScreenActivity.show(context, "after power-up");
            WakeService.startAfterBoot(context, false);
            return;
        }
        // Light the screen only in the day, so a night-time restart (system update) does not wake a sleeping guest.
        boolean wake = WakeService.dayTime();
        MainActivity.bringToFront(context, false, false, "receiver");
        WakeService.startAfterBoot(context, wake);
    }
}
