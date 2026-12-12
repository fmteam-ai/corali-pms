# Σημειώσεις για το επόμενο πακέτο pms-test

- 12/12/2026 (ιδιοκτήτης): **Νέα κράτηση** (`app/pms/reservations/new/new-reservation-form.tsx`): τα πεδία **Τηλέφωνο**, **Συνολική αξία €** και **Ήδη πληρωμένο €** να δέχονται μόνο αριθμούς (τηλέφωνο: ψηφία· ποσά: αριθμός με έως 2 δεκαδικά, κόμμα ή τελεία), με έλεγχο και στον server.
- Από τις δοκιμές TV 112: πιο σαφές μήνυμα NO_JOB· ώρα εκτέλεσης στη γραμμή χρονοπρογραμματισμένου ανάμματος· ετικέτα «Corali TV 1.13 ή νεότερη».
- Πιθανό: κουμπί «Επανενεργοποίηση αφαίρεσης λογαριασμών» στο PMS (κωδικός + 2FA) αντί για νέα αρχική κατάσταση — μόνο με έγκριση ιδιοκτήτη.
- Corali TV: **refuse «Save baseline»** while the TV holds an account the PMS registry does not list as HOTEL (or warn and require owner 2FA); and on the PMS, warn when a baseline adds an account that was GUEST/UNKNOWN. (HORIZON 112, 13/12 00:16: a baseline taken with the disposable account made it «the hotel's».)
