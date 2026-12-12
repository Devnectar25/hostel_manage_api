# Working on this project

Guidelines for anyone (people or AI assistants) changing the Hostel Management System. Read tech.md for the
architecture and progress.md for what is done and what is open.

## Repositories

- `hostel_manage_api` (this repo): `backend/` (Node + Express API), `shared/` (code used by both sides).
- `hostel_manage`: `frontend/` (React + Vite website, Capacitor Android and iOS apps), `shared/` (a copy).
- `shared/` exists in both repos. When you change a file in it, copy it to the other repo in the same change.

## Rules

- Keep the existing stack: React, Capacitor, Node + Express, Postgres (Supabase in production, PGlite locally). No new
  frameworks, no Python, no paid or cloud AI services.
- Reuse what exists: the resource registry (`backend/src/core/registry.js`), `engine.find` / `need` for access
  checks, `getSettings` for configurable rules, `audit` / `activity` for history, `rateLimit`, `tellStaff`.
- Every request is checked on the server. Never trust a result computed by the app.
- Biometric data: face templates only (never photos), encrypted, never returned by any API, never logged.
- Plain language in the interface. Messages tell people what happened and what to do next.
- Commits: no AI attribution lines.

## Before you finish a change

- Backend: `cd backend && npm test` must pass (it runs on an in-memory database; face tests use the real models).
- Frontend: `cd frontend && npm run build` must succeed.
- Update tech.md (architecture, schema, settings) and progress.md (status, known issues) when they change.

## Face check-in specifics

- Matching, quality and liveness decisions live in `backend/src/face/decide.js`; measurements in
  `backend/src/face/engine.js`; the maths shared with the app in `shared/face.js`.
- Thresholds that hostels may tune are settings (attendance group), not constants.
- Deployment bundling: the engine names every model and WebAssembly file with a fixed `new URL(...)` path so Vercel
  packs them. Keep it that way when adding models.
