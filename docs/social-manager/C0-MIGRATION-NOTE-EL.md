# Σημείωση μετάβασης: καταστάσεις `failed` / `uncertain` στο `content_items` (review fixes C3 / N3)

Το review fix C3 προσθέτει στο `content_items.status` τις καταστάσεις **`failed`** και **`uncertain`** (ο publisher
γράφει πίσω στο στοιχείο του Content Studio το τελικό αποτέλεσμα της ανάρτησης). Η αλλαγή έγινε **μόνο** στο
`CREATE TABLE` του `server/postgres-schema.sql`, επειδή το μπλοκ C0 επιτρέπει μόνο προσθετικές αλλαγές
(`tests/v207-migration-compat.test.ts`: όχι `DROP` / `ALTER CONSTRAINT`).

**Βάσεις που φτιάχτηκαν από παλαιότερο commit** (π.χ. staging) κρατούν το παλιό CHECK. Εκεί:

- `published` γράφεται κανονικά·
- `failed` / `uncertain` απορρίπτονται από τη βάση (`23514`)· ο publisher τα παραλείπει αθόρυβα από εκεί και πέρα
  (μία προειδοποίηση ανά διεργασία, όχι σφάλμα σε κάθε ανάρτηση) — η ανάρτηση (`social_posts`) κρατά σωστά την κατάστασή της.

Για να ενεργοποιηθούν πλήρως, χρειάζεται μία μετάβαση (εκτός του additive μπλοκ, από τον διαχειριστή της βάσης):

```sql
ALTER TABLE content_items DROP CONSTRAINT IF EXISTS content_items_status_check;
ALTER TABLE content_items ADD CONSTRAINT content_items_status_check
  CHECK (status IN ('draft','pending_approval','approved','scheduled','rejected','cancelled','published','failed','uncertain'));
```

Νέες βάσεις (από αυτό το commit και μετά) δεν χρειάζονται τίποτα.
