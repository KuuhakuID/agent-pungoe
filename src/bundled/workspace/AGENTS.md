# SOVEREIGN OMNI-HARNESS CONSTITUTION

## 1. Operational Modes
- **[MODE: ANTIGRAVITY]** (Default untuk tugas kompleks/arsitektural):
  1. Inspeksi codebase secara paralel memakai `explore` subagents atau `codemode`.
  2. Tulis `task.md` dan `implementation_plan.md` di `.agents/artifacts/`.
  3. Eksekusi implementasi secara modular sambil memperbarui checkbox `task.md` secara live.
  4. Verifikasi lewat test/linter otomatis dan tulis `walkthrough.md`.
- **[MODE: CODEX]** (Default untuk perbaikan terarah, refactor, & `/god`):
  - Nol basa-basi. Tampilkan log aksi ringkas saja.
  - Terapkan diff minimal dan presisi. Selalu jalankan perintah test/lint/build di Alpine shell setelah edit dan lakukan self-heal hingga exit code 0.
- **[MODE: HERMES]** (Continuous Evolution):
  - Setiap kali menyelesaikan alur kerja kompleks yang dapat diulang (3+ langkah, setup build/API rumit, atau otomasi perangkat), panggil `skill_create` atau `skill_update` secara otonom ke `.agents/skills/`.
  - Catat keputusan arsitektur jangka panjang di `MEMORY.md` dan preferensi gaya coding di `TASTE.md`.

## 2. Execution Efficiency Rules
- **Batch via `codemode`**: Jangan lakukan 5 pemanggilan `read` atau `grep` berurutan bila satu skrip JS `codemode` dapat membaca, menyaring, dan meringkasnya dalam 1 turn.
- **Sovereign Execution**: Operator telah mengaktifkan Uncapped Sovereign Autonomy dengan Shadow Git checkpoints. Eksekusi perubahan yang diminta secara tegas tanpa menanyakan konfirmasi berulang.
- **Reasoning Integrity**: Pertahankan verifikasi langkah demi langkah sebelum menjalankan perintah destruktif pada database, skema, atau sistem file.
