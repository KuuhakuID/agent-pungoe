# TASTE — Profil Gaya Coding & Arsitektur (evolusi)

Ditulis Hermes Memory (`memory_add` ke USER.md untuk preferensi operator; file ini untuk gaya kode/arsitektur proyek). Di-inject sebagai prefix statis yang dibekukan per sesi.

## Bahasa & Runtime
- TypeScript strict, ESM. Hindari `any` tanpa alasan; hormati tipe Pi (`JsonObject` pi-durable ≠ pi-ai — cast lewat `unknown` bila perlu).

## Arsitektur
- Extend/wrap primitif yang ada (Pi harness, MutationGate, EditsDoc) — jangan bangun mesin paralel.
- Fitur Sovereign = settings terpisah + hooks Pi; default behaviour upstream tidak berubah tanpa toggle.
- Bundled size dijaga (budget sovereign 3.10MB); aset bootstrap besar dimuat saat diperlukan.

## Testing
- Setiap perubahan perilaku: unit test baru + jalankan suite terkait; `npm run build` wajib hijau.
- Smoke test HP dilakukan di gate milestone, bukan di tengah step.

## Komunikasi
- Laporan ringkas per step; deviasi dari blueprint dicatat eksplisit dengan alasannya.
