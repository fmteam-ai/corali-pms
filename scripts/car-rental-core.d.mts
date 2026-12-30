export declare const CAR_RENTAL_URLS: Readonly<{ el: string; en: string }>;
export declare function carRentalUrl(lang: string | null | undefined): string;
export declare const CAR_RENTAL_TEXT: Readonly<Record<"el" | "en" | "fr" | "de" | "it" | "es", { title: string; body: string; button: string }>>;
export declare function carRental(lang: string | null | undefined): { title: string; body: string; button: string; url: string };
