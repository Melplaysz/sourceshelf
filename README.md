# Source Shelf

A shared register where students and librarians evaluate web sources with the CRAAP criteria, verify them, save a text copy, and share reading lists.

## Run

    npm install
    ADMIN_EMAIL=you@school.ac.ke ADMIN_PASSWORD='a long password' npm start

Open http://localhost:3000. Admin dashboard: http://localhost:3000/admin. If you skip the two variables, a random admin password is printed on first run.
Requires Node 20 or newer. Data lives in `data.db` (delete it to reset).

## Roles

- student: registers openly, adds sources, evaluates, builds lists.
- librarian: also verifies sources. Promote users in the admin dashboard.
- admin: dashboard for users, moderation, link checks, audit log.

## Putting it online for real users

- Serve behind HTTPS (Caddy or nginx). Add `Secure` to the cookie in `startSession` once on HTTPS.
- Set `PORT` and `DB_FILE` (use a persistent disk path). Back up the database file.
- Run with a process manager such as systemd or pm2.
- Registration is open with no email verification. Add it before a public launch if abuse is a concern.

## Checks

`npm test` runs `server/api.test.js`.
