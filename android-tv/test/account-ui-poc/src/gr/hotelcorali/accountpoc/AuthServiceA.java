package gr.hotelcorali.accountpoc;

import android.app.Service;
import android.content.Intent;
import android.os.IBinder;

public class AuthServiceA extends Service {
    @Override public IBinder onBind(Intent i) { return new Authenticator(this).getIBinder(); }
}
